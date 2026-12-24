/**
 * The generate_image tool: checks everything that it can before it spends, makes one picture through the admission
 * walk, and publishes it create-only through the shared file publication path.
 */

import { randomUUID } from "node:crypto"
import { accessSync, constants, existsSync, lstatSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { basename, dirname, extname, join } from "node:path"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { canonicalMutationPath } from "../../../infra/process/locks/file-mutation-queue.js"
import { PersistenceWriteRefused } from "../../../infra/substrate/store/event-store-types.js"
import type { LlmToolOutputPart } from "../../../infra/providers/llm/tool-output-part-schema.js"
import { pngSize, type GeneratedImage, type ImageRequest, type ImageRoute, type ImageSize } from "../../agent-runtime/llm/routing/image-route.js"
import { ImageOutcomeUnknownError, type ImageGeneration } from "./image-requests.js"
import { publishToolFileEdits } from "../../agent-runtime/tools/edit/file-edit-tool-adapter.js"
import { FileEditRefusal } from "../../agent-runtime/tools/file-edits/file-edit-operation.js"
import { RetainedFileEditAuthority } from "../../agent-runtime/tools/file-edits/retained-file-edit-host.js"
import { inputPath, resolveToolPath, sessionPathInput } from "../../agent-runtime/tools/files/tool-paths.js"
import { resolveForwardedImages } from "../../agent-runtime/tools/read/forwarded-images.js"
import { resizeImageWithin } from "../../agent-runtime/tools/read/image-resize.js"
import { MAX_FINALIZED_IMAGE_BYTES } from "../../agent-runtime/tools/results/truncation.js"
import type { AdvertisedTool, RuntimeTool, ToolContext, ToolResult } from "../../agent-runtime/tools/types.js"

const MAX_REFERENCES = 5
const TIME_LIMIT_MS = 5 * 60_000

export const generateImageDefinition: AdvertisedTool = {
  name: "generate_image",
  action: "file_write",
  description: `Make one picture with an image model and save it as a PNG file. You see a smaller copy of the result. Each call spends the person's account, also when you do not keep the picture, and a detailed picture can take two minutes.

Use it when the person asks for a picture or gives a task that includes pictures. When a picture would only help, ask first. Do not use it for icons, diagrams, charts, or anything that SVG or CSS draws better.

The target must not exist: a picture never replaces a file. To change a picture, pass it as a reference and save the result under a new path. The background is always opaque.`,
  inputSchema: {
    type: "object",
    properties: {
      prompt: { type: "string", description: "What the picture shows: subject, composition, light, and style, the role of each reference, and what must not appear" },
      path: { type: "string", description: "Absolute or cwd-relative path of the new .png file. Missing parent directories are created." },
      references: {
        type: "array", items: { type: "string" }, maxItems: MAX_REFERENCES,
        description: `Up to ${MAX_REFERENCES} pictures that the image model works from, in the order that the prompt names them. Each is the \`img-\` id shown next to an image that you see or saw earlier, or an image file path.`,
      },
      size: { type: "string", description: "WIDTHxHEIGHT in pixels, such as 1536x1024. Both edges divide by 16. Without it, the service chooses." },
    },
    required: ["prompt", "path"],
  },
  // Pictures with different targets overlap in time, as writes do.
  isConcurrencySafe: false,
  // The call spends money, so the conversation records it before the request leaves.
  deferUntilAssistantCommitted: true,
  // A picture outlasts the generic watchdog. TIME_LIMIT_MS bounds the call instead.
  unboundedDuration: true,
  directOnly: "It can take as long as a whole script may.",
  prepareAdmission: async (input, context) => sessionPathInput(input, context, "new-file"),
  reservedPaths: (input, executionCwd) => typeof input.path === "string" && input.path.trim() !== ""
    ? [canonicalMutationPath(resolveToolPath(executionCwd, input.path))]
    : [],
}

/** What the tool spends through: the image requests of the agent's request. */
export interface ImageToolDeps {
  readonly images: ImageGeneration
  readonly limits: ImageRoute["limits"]
  /** Overrides the time limit of one call. Tests only. */
  readonly timeLimitMs?: number
}

export function createGenerateImageTool(deps: ImageToolDeps): RuntimeTool {
  return {
    ...generateImageDefinition,
    async execute(input, context) {
      const request = await readRequest(input, context, deps.limits)
      if ("problem" in request) return { content: request.problem, outcome: "error" }
      const { path } = request
      const deadline = AbortSignal.timeout(deps.timeLimitMs ?? TIME_LIMIT_MS)
      let image: GeneratedImage
      try {
        image = await deps.images.generate(request, context.signal ? AbortSignal.any([context.signal, deadline]) : deadline)
      } catch (error) {
        return notGenerated(error, { stopped: context.signal?.aborted === true, late: deadline.aborted })
      }
      if (context.signal?.aborted) return STOPPED
      let published: ToolResult
      try {
        published = await publishToolFileEdits(context, {
          label: "Saving the picture",
          paths: [path],
          admit: (resolvedPath) => admitNewTarget(path, resolvedPath),
          plan: (targets) => targets.map((admitted) => {
            const metadata = admitted.authority.defaultPublicationMetadata()
            return metadata ? { admitted, after: image.png, metadata } : { admitted, after: image.png }
          }),
        })
      } catch (error) {
        // The store refused the write, and its owner stops the turn. The picture is paid for, so it stays on disk.
        if (error instanceof PersistenceWriteRefused) await keepInScratch(image.png, context)
        throw error
      }
      if (published.outcome === "interrupted") return STOPPED
      if (published.outcome !== "ok") {
        return { ...published, content: `${await keepInScratch(image.png, context)}\n${textOf(published)}` }
      }
      return { ...published, content: await shownPicture(image.png, path, context) }
    },
  }
}

// A closed row shows only the first sentence of a failure, and at most 60 characters of it, so each first sentence
// below states the one fact that a person must not miss.
const STOPPED: ToolResult = { content: "The account may have been charged for the stopped picture. Nothing was saved.", outcome: "interrupted" }

function notGenerated(error: unknown, { stopped, late }: { readonly stopped: boolean; readonly late: boolean }): ToolResult {
  if (stopped) return error instanceof ImageOutcomeUnknownError ? STOPPED : { content: "The picture was stopped before any account made it. Nothing was saved or charged.", outcome: "interrupted" }
  if (error instanceof PersistenceWriteRefused) throw error
  if (error instanceof ImageOutcomeUnknownError) {
    const fact = late ? "No picture arrived in 5 minutes; the account may be charged." : `The account may have been charged, but no picture arrived. ${error.message}`
    return { content: `${fact}\nThis call did not try again. Tell the person before you repeat it.`, outcome: "error" }
  }
  return { content: `No picture was made: ${errorMessage(error)}`, outcome: "error" }
}

/** Everything that a call can get wrong, checked before it spends. */
async function readRequest(input: { readonly [field: string]: unknown }, context: ToolContext, limits: ImageRoute["limits"]): Promise<ImageRequest & { readonly path: string } | { readonly problem: string }> {
  const { prompt, path } = input
  if (typeof prompt !== "string" || prompt.trim() === "") return { problem: "generate_image needs a `prompt` that describes the picture." }
  if (typeof path !== "string" || extname(path).toLowerCase() !== ".png") return { problem: "generate_image saves a PNG file, so `path` must end in .png." }
  const size = readSize(input.size, limits)
  if (size !== undefined && "problem" in size) return size
  try {
    const target = resolveToolPath(context.executionCwd, path)
    admitNewTarget(path, target).close()
    requireCreatableIn(existingParent(target))
  } catch (error) {
    return { problem: error instanceof FileEditRefusal ? error.message : `generate_image cannot save to ${path}: ${errorMessage(error)}` }
  }
  if (Array.isArray(input.references) && input.references.length > MAX_REFERENCES) return { problem: `generate_image takes at most ${MAX_REFERENCES} \`references\`.` }
  const references = await resolveForwardedImages(input.references, context, "references")
  if (!references.ok) return { problem: references.error }
  return { path, prompt, references: references.attachments, ...(size === undefined ? {} : { size }) }
}

function readSize(value: unknown, { edgeMultiple }: ImageRoute["limits"]): ImageSize | { readonly problem: string } | undefined {
  if (value === undefined) return undefined
  const [, width, height] = (typeof value === "string" ? /^([1-9]\d{0,4})x([1-9]\d{0,4})$/.exec(value.trim()) : null) ?? []
  const size = { width: Number(width), height: Number(height) }
  if (width === undefined || size.width % edgeMultiple !== 0 || size.height % edgeMultiple !== 0) {
    return { problem: `\`size\` must be WIDTHxHEIGHT in pixels, and both edges must divide by ${edgeMultiple}, such as 1536x1024.` }
  }
  return size
}

/** Admits a target that nothing holds. The publication compares against this state, so a file that appears while the
 *  service draws is refused too. A link holds its path as a file does, also when it leads nowhere. */
function admitNewTarget(path: string, resolvedPath: string): RetainedFileEditAuthority {
  const taken = () => new FileEditRefusal(`${path} already exists, and a picture never replaces a file. Choose a new path.`)
  let authority: RetainedFileEditAuthority
  try {
    authority = RetainedFileEditAuthority.admitWritable(resolvedPath)
  } catch (error) {
    throw lstatSync(resolvedPath, { throwIfNoEntry: false }) === undefined ? error : taken()
  }
  if (authority.admittedFile === undefined) return authority
  authority.close()
  throw taken()
}

/** The nearest directory above an admitted target that exists. Admission proved that there is one. */
function existingParent(target: string): string {
  let directory = dirname(target)
  while (!existsSync(directory)) directory = dirname(directory)
  return directory
}

/** Refuses a directory whose mode or volume lets this process create no file. Windows keeps that right in an access
 *  list that this check does not read; there the scratch copy is what keeps a picture that cannot be saved. */
function requireCreatableIn(directory: string): void {
  try {
    accessSync(directory, constants.W_OK | constants.X_OK)
  } catch (error) {
    throw new FileEditRefusal(`generate_image cannot create a file in ${directory}: ${errorMessage(error)}`)
  }
}

function textOf({ content }: ToolResult): string {
  return typeof content === "string" ? content : content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")
}

/** Keeps a paid picture that its target could not take, and says where it is. */
async function keepInScratch(png: Buffer, { scratchDir }: Pick<ToolContext, "scratchDir">): Promise<string> {
  if (scratchDir === undefined) return "The picture was made but could not be kept. This session has no scratch directory."
  const name = `picture-${randomUUID().slice(0, 8)}.png`
  const kept = join(scratchDir, name)
  try {
    await mkdir(scratchDir, { recursive: true })
    await writeFile(kept, png, { flag: "wx" })
    return `The picture was made and is in ${basename(scratchDir)}/${name}. Copy it from ${kept} instead of making it again.`
  } catch (error) {
    return `The picture was made but could not be kept. Writing ${kept} failed too: ${errorMessage(error)}`
  }
}

/** The bounded copy that the agent sees, with the size of the file as measured from its bytes. */
async function shownPicture(png: Buffer, path: string, { executionCwd }: Pick<ToolContext, "executionCwd">): Promise<LlmToolOutputPart[]> {
  const size = pngSize(png)
  const saved = `Saved ${path}${size ? ` (${size.width}x${size.height} pixels)` : ""}.`
  const shown = await resizeImageWithin(png, MAX_FINALIZED_IMAGE_BYTES)
  if (shown.kind !== "decoded") return [{ type: "text", text: `${saved} It cannot be shown to you here${shown.kind === "unreadable" ? `: ${shown.reason}` : ""}.` }]
  return [
    { type: "image", mediaType: shown.mimeType, data: shown.data, source: inputPath(executionCwd, resolveToolPath(executionCwd, path)) },
    { type: "text", text: shown.wasResized ? `${saved} You see it at ${shown.width}x${shown.height}.` : saved },
  ]
}
