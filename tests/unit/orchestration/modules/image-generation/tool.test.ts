import { describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { captureProviderConnection } from "../../../../../src/infra/providers/auth/auth-context.js"
import { launderToolError } from "../../../../../src/infra/substrate/output/output-formatter.js"
import type { GeneratedImage, ImageRequest } from "../../../../../src/orchestration/agent-runtime/llm/routing/image-route.js"
import { createAccountRequests } from "../../../../../src/orchestration/agent-runtime/llm/routing/account-requests.js"
import { createRoutingDecisions } from "../../../../../src/orchestration/agent-runtime/llm/routing/routing-decisions.js"
import { requestAdmissionFromCaptures } from "../../../../../src/orchestration/agent-runtime/llm/routing/request-admission.js"
import type { ToolResult } from "../../../../../src/orchestration/agent-runtime/tools/types.js"
import { ImageOutcomeUnknownError, type ImageGeneration } from "../../../../../src/orchestration/modules/image-generation/image-requests.js"
import { imageGenerationModule } from "../../../../../src/orchestration/modules/image-generation/module.js"
import { createGenerateImageTool } from "../../../../../src/orchestration/modules/image-generation/tool.js"
import { authProviders } from "../../../../helpers/auth-context.js"
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js"
import { twoColorPng } from "../../../../helpers/image.js"
import { moduleRuntimeServices } from "../../../../helpers/module-runtime-services.js"
import { testProviderRegistry } from "../../../../helpers/provider-authority.js"
import { capabilityAccessHolding, makeContext } from "../../agent-runtime/tools/_fixtures.js"
import { imageRequests } from "./_image-requests-harness.js"
import { plan } from "../../agent-runtime/tools/dispatch/_planner-fixtures.js"

const PNG = Buffer.from(twoColorPng(32, 16), "base64")
/** The one line that a closed row shows of a failure. */
const row = (result: ToolResult) => launderToolError(text(result))
const text = ({ content }: ToolResult) => typeof content === "string" ? content : content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n")

describe("generate_image", () => {
  const temporaryDirectory = temporaryDirectories()

  function tool(generate: ImageGeneration["generate"] = async () => ({ png: PNG }), timeLimitMs?: number) {
    const cwd = temporaryDirectory("generate-image-")
    const scratchDir = join(temporaryDirectory("generate-image-session-"), "scratch")
    const requests: ImageRequest[] = []
    const images: ImageGeneration = {
      standing: () => ({ kind: "connected", limits: { edgeMultiple: 16 } }),
      generate: (request, signal) => { requests.push(request); return generate(request, signal) },
    }
    const built = createGenerateImageTool({ images, limits: { edgeMultiple: 16 }, ...(timeLimitMs === undefined ? {} : { timeLimitMs }) })
    const run = (input: { readonly [field: string]: unknown }, signal?: AbortSignal) =>
      built.execute({ prompt: "a harbor", path: "art/harbor.png", ...input }, makeContext({ executionCwd: cwd, ...projectFolders(cwd), scratchDir, availableTools: new Set(["read"]), ...(signal ? { signal } : {}) }))
    return { cwd, scratchDir, requests, run }
  }

  test("saves the full picture under a new directory and shows a copy with the measured size", async () => {
    const { cwd, requests, run } = tool()
    writeFileSync(join(cwd, "style.png"), PNG)
    const result = await run({ size: "1536x1024", references: ["style.png"] })
    expect(result.outcome).toBe("ok")
    expect(text(result)).toBe("Saved art/harbor.png (32x16 pixels).")
    expect(result.content).toContainEqual(expect.objectContaining({ type: "image", source: "art/harbor.png" }))
    expect(readFileSync(join(cwd, "art/harbor.png"))).toEqual(PNG)
    expect(requests).toMatchObject([{ prompt: "a harbor", size: { width: 1536, height: 1024 }, references: [{ mediaType: "image/png" }] }])
  })

  test("refuses what it can check before any request", async () => {
    const { cwd, requests, run } = tool()
    writeFileSync(join(cwd, "kept.png"), "the person's picture")
    writeFileSync(join(cwd, "ref.png"), PNG)
    symlinkSync(join(cwd, "kept.png"), join(cwd, "linked.png"))
    symlinkSync(join(cwd, "nowhere.png"), join(cwd, "dangling.png"))
    for (const [input, reason] of [
      [{ path: "kept.png" }, "kept.png already exists"],
      [{ path: "linked.png" }, "linked.png already exists"],
      [{ path: "dangling.png" }, "dangling.png already exists"],
      [{ references: "ref.png" }, "`references` must be a list"],
      [{ path: "harbor.jpg" }, "must end in .png"],
      [{ size: "1000x1000" }, "divide by 16"],
      [{ size: "large" }, "WIDTHxHEIGHT"],
      [{ prompt: " " }, "needs a `prompt`"],
      [{ references: ["missing.png"] }, "missing.png"],
      // The count is refused before any of them is opened: none of these exists.
      [{ references: Array.from({ length: 6 }, (_, index) => `missing-${index}.png`) }, "at most 5"],
    ] as const) {
      const result = await run(input)
      expect(result.outcome).toBe("error")
      expect(text(result)).toContain(reason)
    }
    expect(requests).toEqual([])
    expect(readFileSync(join(cwd, "kept.png"), "utf8")).toBe("the person's picture")
  })

  // Windows keeps the right to create files in an access list, which the check of a directory's mode does not read.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("refuses a directory that takes no new file before any request", async () => {
    const { cwd, requests, run } = tool()
    const locked = join(cwd, "locked")
    mkdirSync(locked)
    chmodSync(locked, 0o555)
    try {
      for (const path of ["locked/harbor.png", "locked/new/harbor.png"]) {
        const result = await run({ path })
        expect(result.outcome).toBe("error")
        expect(text(result)).toContain("cannot create a file in")
      }
      expect(requests).toEqual([])
    } finally {
      chmodSync(locked, 0o755)
    }
  })

  test("a stop writes nothing, also when the picture arrives after it, and says that it may be charged", async () => {
    for (const late of [false, true]) {
      const stop = new AbortController()
      const { cwd, scratchDir, run } = tool(async () => {
        stop.abort()
        if (late) return { png: PNG }
        throw new ImageOutcomeUnknownError("stopped")
      })
      const result = await run({}, stop.signal)
      expect(result.outcome).toBe("interrupted")
      expect(row(result)).toContain("may have been charged")
      expect(readdirSync(cwd)).toEqual([])
      expect(existsSync(scratchDir)).toBe(false)
    }
  })

  test("keeps a picture in scratch when its target is taken while the service draws", async () => {
    const taken = tool(async () => {
      writeFileSync(join(taken.cwd, "harbor.png"), "someone else's file")
      return { png: PNG }
    })
    const result = await taken.run({ path: "harbor.png" })
    expect(result.outcome).toBe("error")
    expect(readFileSync(join(taken.cwd, "harbor.png"), "utf8")).toBe("someone else's file")
    const [kept] = readdirSync(taken.scratchDir)
    expect(row(result)).toBe(`The picture was made and is in scratch/${kept}`)
    expect(text(result)).toContain(join(taken.scratchDir, kept ?? "nothing was kept"))
    expect(readFileSync(join(taken.scratchDir, kept ?? ""))).toEqual(PNG)
  })

  test("its time limit sends one request over two accounts and says that no picture arrived", async () => {
    // The image client's own abort error, which the SDK raises without a status or a cause.
    const slow = async (_request: ImageRequest, signal: AbortSignal) => new Promise<GeneratedImage>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("Request was aborted.")))
    })
    const { images, sent, settled } = imageRequests({ chatgpt: slow, openai_api: slow })
    const { cwd, run } = tool(images.generate, 5)
    const result = await run({})
    expect(result.outcome).toBe("error")
    expect(row(result)).toBe("No picture arrived in 5 minutes; the account may be charged")
    expect(text(result)).toContain("did not try again")
    expect(sent).toEqual(["chatgpt"])
    expect(settled).toMatchObject([{ coverage: "unmeasured", model: "gpt-image-2" }])
    expect(readdirSync(cwd)).toEqual([])
  })

  test("states an unknown outcome and the provider's reason of a refusal", async () => {
    const unknown = await tool(async () => { throw new ImageOutcomeUnknownError("Bad gateway") }).run({})
    expect(row(unknown)).toBe("The account may have been charged, but no picture arrived")
    expect(text(unknown)).toContain("Bad gateway")
    const refused = await tool(async () => { throw new Error("rejected by the safety system") }).run({})
    expect(refused).toMatchObject({ outcome: "error", content: "No picture was made: rejected by the safety system" })
  })

  test("is offered only while an account can serve, and gives the reason otherwise", async () => {
    const offered = async (apiKeys: { readonly openai_api?: string }, kernel = {}) => {
      const connection = captureProviderConnection({
        profileId: "default", authDir: "/scratch/auth",
        auth: { providers: authProviders({ apiKeys }), credentialLineages: {}, droppedCredentials: [] },
        subscriptionCredentials: new Map(),
      })
      const accountRequests = () => createAccountRequests({ providers: testProviderRegistry(), connection: () => connection, requestAdmission: () => () => requestAdmissionFromCaptures(undefined, connection), routing: createRoutingDecisions() })
      const runtime = imageGenerationModule.runtime.create(moduleRuntimeServices({ accountRequests }))
      return plan({ capabilities: capabilityAccessHolding(["image-generation"]), ...kernel }, [["image-generation", runtime]])
    }
    const connected = { openai_api: "test-openai-key" }
    expect((await offered(connected)).usable.has("generate_image")).toBe(true)
    const without = await offered({})
    expect(without.tools.has("generate_image")).toBe(false)
    expect(without.omitted).toContainEqual({ name: "generate_image", reason: "no connected account can make pictures; connect OpenAI API Key in /auth" })
    expect((await offered(connected, { readOnly: true })).usable.has("generate_image")).toBe(false)
  })
})
