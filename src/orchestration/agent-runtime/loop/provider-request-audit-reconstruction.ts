import { asAsyncEventReadSurface, type EventStoreReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { readProviderRequestAuditFact } from "../../session/runtime-facts/provider-request-audit-facts.js"
import { hashAgentPrompt, hashSystemPrompt, hashToolSurface } from "../../session/diagnostics/provider-request-audit-hash.js"
import {
  providerRequestIdentityFromPayload,
  providerRequestIdentityKey,
  type HistoricalProviderRequestAuditTool,
  type ProviderRequestAuditEntry,
  type ProviderRequestAuditTool,
  type ProviderRequestIdentity,
} from "../../session/runtime-facts/provider-request-audit-types.js"
import { buildSessionContext, walkBranchFromLeaf } from "../../session/conversation/tree/conversation-tree-context.js"
import { replayHistoricalToolMasks } from "../compaction/historical-tool-masks.js"
import { readConversationSnapshot } from "../../session/conversation/conversation-projection.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js"
import type { ConversationEntry } from "../../session/conversation/conversation-entry-types.js"
import { lowerToolHistoryById } from "../llm/history/tool-history-projection.js"
import { applyContentSubstitutions } from "../llm/history/content-substitution.js"
import { applyHistoryLowering } from "../llm/history/provider-history.js"
import { FUNCTION_TOOL_PRESENTATION, presentToolHistory } from "../llm/types.js"

/** The prompt of a recorded request, refolded from durable facts and checked
 *  against the recorded hash. */
interface ReconstructedProviderRequestPrompt {
  kind: "reconstructed"
  systemPrompt: string
  messages: unknown[]
  tools: readonly (ProviderRequestAuditTool | HistoricalProviderRequestAuditTool)[]
  computedSha256: string
  /** True when the reconstructed prompt's sha256 equals the stored
   *  `promptSha256`. A recorded chat/worker request whose first-of-turn prompt
   *  came straight from `buildSessionContext` verifies here even after the
   *  conversation is later compacted, because the fold walks the immutable
   *  parent chain of the recorded leaf rather than the live branch. */
  verified: boolean
  /** Why the recorded history at the request's position failed the strict
   *  check, when it did; the prompt is then not verified. */
  unverifiedReason?: string
}

/** A recorded request whose messages cannot be recovered from durable facts. The
 *  evidence that IS recorded is still reported, so inspection states exactly
 *  what the substrate holds instead of implying a stronger audit than the
 *  request's save-point boundary provides (ARCH-CONTEXT-005, ARCH-CONTEXT-007). */
interface UnavailableProviderRequestPrompt {
  kind: "unavailable"
  reason: "no-durable-messages"
  detail: string
  /** The recorded identity of the assembled prompt. */
  promptSha256: string
  systemPrompt: string
  tools: readonly (ProviderRequestAuditTool | HistoricalProviderRequestAuditTool)[]
}

export type ProviderRequestPromptReconstruction =
  | ReconstructedProviderRequestPrompt
  | UnavailableProviderRequestPrompt

interface ReconstructDeps {
  entry: ProviderRequestAuditEntry
  store: EventStoreReadSurface
  /** The session aggregate's events, already fetched by the caller to load the
   *  audit entry. The system-prompt body lives in these `prompt.assembled`
   *  facts, so threading them in avoids a second read of the same aggregate. */
  sessionEvents: readonly StoredFact[]
}

/**
 * Reconstructs the full prompt for a recorded provider request by historical-
 * fold: fold the `conversation:<conversationId>` tree up to the recorded leaf
 * entry and assemble it through the same `buildSessionContext` path the runtime
 * used, then combine with the referenced system prompt and tool surface and
 * verify against the stored `promptSha256`. Throws when a referenced body or
 * conversation entry is missing or does not match its hash.
 */
export async function reconstructProviderRequestPrompt(
  deps: ReconstructDeps,
): Promise<ProviderRequestPromptReconstruction> {
  const { entry } = deps
  const prompt = entry.prompt
  if (!prompt) throw new Error(`provider request ${entry.requestId} has no prompt Ref to reconstruct`)
  const systemPrompt = resolveSystemPrompt(deps.sessionEvents, entry.identity, prompt.systemPromptHash)
  if (hashSystemPrompt(systemPrompt) !== prompt.systemPromptHash) throw new Error(`system prompt body does not match hash ${prompt.systemPromptHash}`)
  if (!entry.toolSurface) throw new Error(`no stored tool surface for hash ${prompt.toolSurfaceHash}`)
  const { tools, omittedTools } = entry.toolSurface
  if (hashToolSurface(tools, omittedTools) !== prompt.toolSurfaceHash) throw new Error(`tool surface body does not match hash ${prompt.toolSurfaceHash}`)

  const treePointer = prompt.treePointer
  if (!treePointer) {
    return {
      kind: "unavailable",
      reason: "no-durable-messages",
      detail: `provider request ${entry.requestId} used a non-durable conversation, so its message bytes are not recoverable`,
      promptSha256: prompt.promptSha256,
      systemPrompt,
      tools,
    }
  }

  const branch = await foldBranchToLeaf(deps.store, treePointer.conversationId, treePointer.leafEntryId, requestPosition(deps.sessionEvents, entry.requestId))
  let assembled: ConversationMessage[]
  try {
    assembled = buildSessionContext(branch).messages
  } catch (error) {
    // A history that the strict check refuses at the request's position is
    // reported, never thrown: the audit states what the store holds.
    return { kind: "reconstructed", systemPrompt, messages: [], tools, computedSha256: "", verified: false, unverifiedReason: errorMessage(error) }
  }
  const toolNames = new Map(tools.flatMap((tool) => "executableId" in tool ? [[tool.executableId, tool.name] as const] : []))
  const verify = (history: ConversationMessage[]): ReconstructedProviderRequestPrompt => {
    const canonicalMessages = applyHistoryLowering(lowerToolHistoryById(
      applyContentSubstitutions(history),
      prompt.toolHistoryProjection?.loweredToolUseIds ?? [],
    ), prompt.historyLowering?.edits ?? [])
    const presentedMessages = presentToolHistory(canonicalMessages, {
      ...FUNCTION_TOOL_PRESENTATION,
      wireName: (name) => toolNames.get(name) ?? name,
    })
    const messages: unknown[] = prompt.requestContext === undefined
      ? presentedMessages
      : [...presentedMessages, { kind: "user", content: prompt.requestContext }]
    const computedSha256 = hashAgentPrompt({ systemPrompt, messages, tools })
    return { kind: "reconstructed", systemPrompt, messages, tools, computedSha256, verified: computedSha256 === prompt.promptSha256 }
  }
  const mask = prompt.staleMasking
  if (!mask) return verify(assembled)
  const result = verify(replayHistoricalToolMasks(assembled, mask))
  // The writer gained batch edits without a fact version change. An earlier refused call could
  // carry both shapes, but only its top-level fields changed. The saved hash decides.
  if (!result.verified && mask.maskedToolUseInputIds?.length) {
    const single = verify(replayHistoricalToolMasks(assembled, mask, "single"))
    if (single.verified) return single
  }
  return result
}

// Fold the recorded conversation tree through the request's own fact and up
// to the recorded leaf via its parent chain, reproducing the branch as it
// existed when the request was made, independent of later appends,
// compaction, or a later correction of stored damage (ARCH-SUBSTRATE-048).
async function foldBranchToLeaf(
  store: EventStoreReadSurface,
  conversationId: string,
  leafEntryId: string | null,
  throughPosition: number,
): Promise<ConversationEntry[]> {
  const { entriesById } = await readConversationSnapshot(asAsyncEventReadSurface(store), conversationId, throughPosition)
  return walkBranchFromLeaf(entriesById, leafEntryId, (gap) => {
    if (gap.kind === "leaf") throw new Error(`conversation ${conversationId} has no entry ${gap.leafEntryId} to fold from`)
    throw new Error(`conversation ${conversationId} entry ${gap.childId} references missing parent ${gap.parentId}`)
  })
}

/** The position of the request's `prompt.assembled` fact, which its
 *  conversation's facts at that moment precede. Matched by request id, because
 *  every request of one conversation shares its identity. */
function requestPosition(sessionEvents: readonly StoredFact[], requestId: string): number {
  for (const event of sessionEvents) {
    if (event.type !== "prompt.assembled") continue
    const fact = readProviderRequestAuditFact(event)
    if (fact.type === "prompt.assembled" && fact.payload.requestId === requestId) return event.position
  }
  throw new Error(`provider request ${requestId} has no prompt.assembled fact`)
}

/** The system prompt body is stored once per distinct hash within a
 *  conversation (within-conversation dedup). Finds the first `prompt.assembled`
 *  fact in this conversation that carried the body for `systemPromptHash`,
 *  scanning the session events the caller already loaded. */
function resolveSystemPrompt(
  sessionEvents: readonly StoredFact[],
  identity: ProviderRequestIdentity,
  systemPromptHash: string,
): string {
  for (const event of sessionEvents) {
    if (event.type !== "prompt.assembled") continue
    const fact = readProviderRequestAuditFact(event)
    if (fact.type !== "prompt.assembled") continue
    if (providerRequestIdentityKey(providerRequestIdentityFromPayload(fact.payload)) !== providerRequestIdentityKey(identity)) continue
    if (fact.payload.systemPromptHash !== systemPromptHash) continue
    if (fact.payload.systemPrompt !== undefined) return fact.payload.systemPrompt
  }
  throw new Error(`no stored system prompt body for hash ${systemPromptHash}`)
}
