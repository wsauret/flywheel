import type { GitAiAttributionService } from "../../git-ai-attribution-service.js"
import type { ToolAttributionIdentity } from "../types.js"

interface FileMutationArtifactContext {
  readonly gitAiAttribution?: GitAiAttributionService
  readonly attributionIdentity?: ToolAttributionIdentity
  readonly toolUseId?: string
}

interface FileMutationArtifactInput {
  readonly path: string
  readonly beforeContent: string | Uint8Array
  readonly afterContent: string | Uint8Array
}

interface SettledFileMutationArtifact {
  readonly path: string
  readonly beforeContent: string
  readonly afterContent: string
}

interface FileMutationArtifactAccumulator {
  readonly identity: ToolAttributionIdentity
  readonly settled: Map<string, SettledFileMutationArtifact>
}

const accumulators = new WeakMap<GitAiAttributionService, Map<string, FileMutationArtifactAccumulator>>()

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** Keeps one settled file for attribution, which compares lines of text. A file that is no text on either side has none,
 *  and its bytes decoded with replacement characters could make two versions look the same, so it is left out. */
export function settleFileMutationArtifact(
  context: FileMutationArtifactContext,
  file: FileMutationArtifactInput,
): void {
  const artifact = accumulator(context)
  if (!artifact) return
  const beforeContent = artifactText(file.beforeContent)
  const afterContent = artifactText(file.afterContent)
  if (beforeContent === undefined || afterContent === undefined) {
    artifact.settled.delete(file.path)
    return
  }
  const settledFile = { path: file.path, beforeContent, afterContent }
  const prior = artifact.settled.get(settledFile.path)
  artifact.settled.set(settledFile.path, Object.freeze({
    ...settledFile,
    ...(prior ? { beforeContent: prior.beforeContent } : {}),
  }))
}

/** Takes one immutable exact settled prefix. Each tool call can be taken once. */
function takeFileMutationAttribution(
  context: FileMutationArtifactContext,
): { readonly identity: ToolAttributionIdentity; readonly files: readonly SettledFileMutationArtifact[] } | undefined {
  const service = context.gitAiAttribution
  const toolUseId = context.toolUseId
  if (!service || !toolUseId) return undefined
  const operations = accumulators.get(service)
  const operation = operations?.get(toolUseId)
  if (!operation) return undefined
  operations?.delete(toolUseId)
  if (operations?.size === 0) accumulators.delete(service)
  if (operation.settled.size === 0) return undefined
  return Object.freeze({ identity: operation.identity, files: Object.freeze([...operation.settled.values()]) })
}

/** Offers settled files once. Attribution failures cannot change the tool result. */
export function publishFileMutationAttribution(context: FileMutationArtifactContext): void {
  const job = takeFileMutationAttribution(context)
  if (!job) return
  try {
    context.gitAiAttribution?.direct(job)
  } catch {
    // Attribution observes a completed publication and owns no mutation state.
  }
}

function artifactText(content: string | Uint8Array): string | undefined {
  if (typeof content === "string") return content
  try { return utf8Decoder.decode(content) } catch { return undefined }
}

function accumulator(context: FileMutationArtifactContext): FileMutationArtifactAccumulator | undefined {
  const service = context.gitAiAttribution
  const identity = context.attributionIdentity
  const toolUseId = context.toolUseId
  if (!service || !identity || !toolUseId) return undefined
  let operations = accumulators.get(service)
  if (!operations) {
    operations = new Map()
    accumulators.set(service, operations)
  }
  let operation = operations.get(toolUseId)
  if (!operation) {
    operation = { identity, settled: new Map() }
    operations.set(toolUseId, operation)
  }
  return operation
}
