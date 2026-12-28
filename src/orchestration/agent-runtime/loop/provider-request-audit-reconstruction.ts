import { asAsyncEventReadSurface, type EventStoreReadSurface, type StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { parseProviderRequestAuditFact } from "../../session/runtime-facts/provider-request-audit-facts.js"
import { numberedPromptHash, hashAgentPrompt, hashSystemPrompt, hashToolSurface } from "../../session/diagnostics/provider-request-audit-hash.js"
import { providerRequestBodyScope } from "../../session/runtime-facts/provider-request-audit-types.js"
import type {
  PromptMessagePart,
  ProviderRequestAuditEntry,
  ProviderRequestAuditTool,
} from "../../session/runtime-facts/provider-request-audit-types.js"
import { buildSessionContext, reconstructRawSessionMessages, walkBranchFromLeaf } from "../../session/conversation/tree/conversation-tree-context.js"
import { readStoredMessage } from "../../session/diagnostics/request-history.js"
import { runToCompletion } from "../../../infra/process/task-scheduling.js"
import { replayHistoricalToolMasks } from "../compaction/historical-tool-masks.js"
import { readConversationSnapshot } from "../../session/conversation/conversation-projection.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js"
import type { ConversationEntry } from "../../session/conversation/conversation-entry-types.js"
import { lowerToolHistoryById, projectToolHistoryAsContext } from "../llm/history/tool-history-projection.js"
import { createPersonMessageLabeler, type PersonMessageLabeler } from "../../session/history/person-words.js"
import { applyContentSubstitutions } from "../../../infra/providers/llm/content-substitution.js"
import { applyHistoryLowering } from "../llm/history/provider-history.js"
import { FUNCTION_TOOL_PRESENTATION, presentToolHistory } from "../llm/types.js"

/** The prompt of a recorded request, refolded from durable facts and checked
 *  against the recorded hash. */
interface ReconstructedProviderRequestPrompt {
  kind: "reconstructed"
  systemPrompt: string
  messages: unknown[]
  /** Request inspection needs the original tool names, before presentation. Only a verified numbering rule supplies labels. */
  personMessageLabels?(): PersonMessageLabeler
  tools: readonly ProviderRequestAuditTool[]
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
  tools: readonly ProviderRequestAuditTool[]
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
 * verify against the stored `promptSha256`. A request that no conversation
 * holds is assembled from the parts that it recorded (`readRecordedHistory`).
 * Throws when a referenced body, message, or conversation entry is missing or
 * does not match its hash.
 */
export async function reconstructProviderRequestPrompt(
  deps: ReconstructDeps,
): Promise<ProviderRequestPromptReconstruction> {
  const { entry } = deps
  const prompt = entry.prompt
  if (!prompt) throw new Error(`provider request ${entry.requestId} has no prompt Ref to reconstruct`)
  const { event: prepared } = preparationFact(deps.sessionEvents, entry.requestId)
  const systemPrompt = resolveSystemPrompt(deps.sessionEvents, providerRequestBodyScope(entry.identity, prepared.aggregateId), prompt.systemPromptHash)
  if (hashSystemPrompt(systemPrompt) !== prompt.systemPromptHash) throw new Error(`system prompt body does not match hash ${prompt.systemPromptHash}`)
  if (!entry.toolSurface) throw new Error(`no stored tool surface for hash ${prompt.toolSurfaceHash}`)
  const { tools, omittedTools } = entry.toolSurface
  if (hashToolSurface(tools, omittedTools) !== prompt.toolSurfaceHash) throw new Error(`tool surface body does not match hash ${prompt.toolSurfaceHash}`)

  const { treePointer, messageParts } = prompt
  if (!treePointer && !messageParts) {
    return {
      kind: "unavailable",
      reason: "no-durable-messages",
      detail: `provider request ${entry.requestId} used a non-durable conversation and recorded no messages, so its message bytes are not recoverable`,
      promptSha256: prompt.promptSha256,
      systemPrompt,
      tools,
    }
  }

  let assembled: ConversationMessage[]
  if (treePointer) {
    const branch = await foldBranchToLeaf(deps.store, treePointer.conversationId, treePointer.leafEntryId, prepared.position)
    try {
      assembled = buildSessionContext(branch).messages
    } catch (error) {
      // A history that the strict check refuses at the request's position is
      // reported, never thrown: the audit states what the store holds.
      return { kind: "reconstructed", systemPrompt, messages: [], tools, computedSha256: "", verified: false, unverifiedReason: errorMessage(error) }
    }
  } else {
    assembled = await readRecordedHistory(deps, entry.requestId)
  }
  const toolNames = new Map(tools.map((tool) => [tool.executableId, tool.name] as const))
  const verify = (history: ConversationMessage[]): ReconstructedProviderRequestPrompt => {
    const canonical = applyContentSubstitutions(history)
    const lowered = prompt.toolHistoryProjection?.loweredToolUseIds ?? []
    const canonicalMessages = applyHistoryLowering(lowerToolHistoryById(canonical, lowered), prompt.historyLowering?.edits ?? [])
    const messages = presentToolHistory(canonicalMessages, {
      ...FUNCTION_TOOL_PRESENTATION,
      wireName: (name) => toolNames.get(name) ?? name,
    })
    const digest = hashAgentPrompt({ systemPrompt, messages, tools })
    const numbering = (["ordinary", "standing"] as const).find((mode) => numberedPromptHash(digest, mode) === prompt.promptSha256)
    const computedSha256 = numbering ? numberedPromptHash(digest, numbering) : digest
    return {
      kind: "reconstructed", systemPrompt, messages, tools, computedSha256, verified: computedSha256 === prompt.promptSha256,
      ...(numbering ? { personMessageLabels: () => createPersonMessageLabeler(canonical, numbering === "standing" ? true : undefined, lowered) } : {}),
    }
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

/** The history of a request that no conversation holds, from the parts that it recorded (ARCH-CONTEXT-007). A range of
 *  an earlier request reads that request's parts in turn. A conversation range is read as of the request that names it,
 *  and without the strict check, because an open tool exchange can end it.
 *  @throws {Error} When a part names something that the store does not hold. */
async function readRecordedHistory(deps: ReconstructDeps, requestId: string): Promise<ConversationMessage[]> {
  const { event, payload } = preparationFact(deps.sessionEvents, requestId)
  if (!payload.messageParts) throw new Error(`provider request ${requestId} recorded no messages to continue from`)
  const history: ConversationMessage[] = []
  for (const part of payload.messageParts) {
    if (part.type === "message_reference") {
      history.push(readStoredMessage(deps.store.toolContent, event, part))
      continue
    }
    const { holder, messages } = part.type === "request_messages"
      ? { holder: `provider request ${part.requestId}`, messages: await readRecordedHistory(deps, part.requestId) }
      : { holder: `conversation ${part.conversationId} at entry ${part.leafEntryId}`, messages: await readConversationRange(deps.store, part, event.position) }
    const end = part.start + part.count
    if (messages.length < end) throw new Error(`${holder} holds ${messages.length} messages, but provider request ${requestId} continues from message ${end}`)
    history.push(...messages.slice(part.start, end))
  }
  return history
}

async function readConversationRange(store: EventStoreReadSurface, part: Extract<PromptMessagePart, { type: "conversation_messages" }>, throughPosition: number): Promise<ConversationMessage[]> {
  const messages = runToCompletion(reconstructRawSessionMessages(await foldBranchToLeaf(store, part.conversationId, part.leafEntryId, throughPosition)))
  return part.projection === "context-only" ? projectToolHistoryAsContext(messages) : messages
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

/** The request's `prompt.assembled` fact. Its position follows its conversation's facts at that moment, and its
 *  aggregate owns the request. Matched by request id, because every request of one conversation shares its identity. */
function preparationFact(sessionEvents: readonly StoredFact[], requestId: string) {
  for (const fact of preparationFacts(sessionEvents)) if (fact.payload.requestId === requestId) return fact
  throw new Error(`provider request ${requestId} has no prompt.assembled fact`)
}

/** Requests of one scope that share a system prompt store its body once
 *  (`ConversationDedup`). Finds the first `prompt.assembled` fact of `scope` that carried
 *  the body for `systemPromptHash`, scanning the session events the caller
 *  already loaded. */
function resolveSystemPrompt(
  sessionEvents: readonly StoredFact[],
  scope: string,
  systemPromptHash: string,
): string {
  for (const { event, payload } of preparationFacts(sessionEvents)) {
    if (payload.systemPromptHash !== systemPromptHash || payload.systemPrompt === undefined) continue
    if (providerRequestBodyScope(payload.identity, event.aggregateId) === scope) return payload.systemPrompt
  }
  throw new Error(`no stored system prompt body for hash ${systemPromptHash}`)
}

/** The `prompt.assembled` facts among `sessionEvents`, decoded one at a time.
 *  @yields {{ event: StoredFact, payload: object }} Each fact with its payload, in event order. */
function* preparationFacts(sessionEvents: readonly StoredFact[]) {
  for (const event of sessionEvents) {
    if (event.type !== "prompt.assembled") continue
    const fact = parseProjectionFact(event, parseProviderRequestAuditFact)
    if (fact.type === "prompt.assembled") yield { event, payload: fact.payload }
  }
}
