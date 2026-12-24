import type { GitAiFile } from "../../git-ai-attribution-service.js"
import type { ToolAttributionIdentity } from "../types.js"

interface FileMutationArtifactContext {
  readonly attributionIdentity?: ToolAttributionIdentity
  readonly toolUseId?: string
}

interface FileMutationArtifactInput {
  readonly path: string
  readonly beforeContent: string | Uint8Array
  readonly afterContent: string | Uint8Array
}

/** The settled files of each open tool call, by path, under the identity of the request that made the call. */
const settledCalls = new WeakMap<ToolAttributionIdentity, Map<string, Map<string, GitAiFile>>>()

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** Keeps one settled file for attribution, which compares lines of text. A file that is no text on either side has none,
 *  and its bytes decoded with replacement characters could make two versions look the same, so it is left out. */
export function settleFileMutationArtifact(
  context: FileMutationArtifactContext,
  file: FileMutationArtifactInput,
): void {
  const { attributionIdentity: identity, toolUseId } = context
  if (!identity || !toolUseId) return
  const calls = settledCalls.get(identity) ?? new Map<string, Map<string, GitAiFile>>()
  settledCalls.set(identity, calls)
  const settled = calls.get(toolUseId) ?? new Map<string, GitAiFile>()
  calls.set(toolUseId, settled)
  const beforeContent = artifactText(file.beforeContent)
  const afterContent = artifactText(file.afterContent)
  if (beforeContent === undefined || afterContent === undefined) settled.delete(file.path)
  else settled.set(file.path, Object.freeze({ path: file.path, beforeContent: settled.get(file.path)?.beforeContent ?? beforeContent, afterContent }))
}

/** Offers the settled files of a tool call once. Attribution failures cannot change the tool result. */
export function publishFileMutationAttribution({ attributionIdentity: identity, toolUseId }: FileMutationArtifactContext): void {
  if (!identity || !toolUseId) return
  const calls = settledCalls.get(identity)
  const settled = calls?.get(toolUseId)
  calls?.delete(toolUseId)
  if (!settled?.size) return
  try {
    identity.service.direct({ identity, files: [...settled.values()] })
  } catch {
    // Attribution observes a completed publication and owns no mutation state.
  }
}

function artifactText(content: string | Uint8Array): string | undefined {
  if (typeof content === "string") return content
  try { return utf8Decoder.decode(content) } catch { return undefined }
}
