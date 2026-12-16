import { Schema } from "effect"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { runToCompletion } from "../../../../infra/process/task-scheduling.js"
import { ProjectionPageError } from "../../../../infra/substrate/projection/projection-pages.js"
import type { ContentBlock, ConversationMessage } from "../../../../infra/providers/llm/conversation/conversation-message.js"
import type { ConversationEntry, MessageEntry } from "../conversation-entry-types.js"
import { PersistedAgentMessageSchema } from "../conversation-entry-schemas.js"
import { CONVERSATION_CORRECTION_CAUSES, parseConversationTreeFact, storedConversationEntry, type ConversationTreeFact } from "../conversation-facts.js"
import type { ConversationTreeProjectionState } from "../conversation-projection.js"
import { lastExchangeOf, newestFirst } from "../turn-end-record.js"
import { createConversationMessageEntry } from "./conversation-message-entry.js"
import { buildCommittedForkMessagesWork, persistedToConversationMessage, walkBranchFromLeaf } from "./conversation-tree-context.js"
import { interruptedToolResult } from "./provider-tool-pairing.js"

// The one owner of conversation history correction (ARCH-SUBSTRATE-048). It
// decides every result that completes an exchange its turn owner can no
// longer complete, and every correction of stored damage. Readers never
// detect or correct damage: they read the corrected fold.

type ToolUseBlock = Extract<ContentBlock, { type: "tool_use" }>
type ToolResultMessage = Extract<ConversationMessage, { kind: "toolResult" }>
type AssistantMessage = Extract<ConversationMessage, { kind: "assistant" }>

/** Why a call never ran: its turn stopped before it, or, for a call that a
 *  legacy gap holds, the response that made it failed. */
export type NotRunCause = "stream-error" | "stopped"

function notRunReason(cause: NotRunCause): string {
  switch (cause) {
    case "stream-error": return "the response failed before the call could run"
    case "stopped": return "the turn stopped before the call ran"
  }
}

/** The explicit result that a turn owner commits, in the batch of its
 *  assistant message, for a call that it will never run (ARCH-SESSIONS-053). */
export function notRunToolResult(use: { readonly id: string; readonly name: string }, cause: NotRunCause): ToolResultMessage {
  return {
    kind: "toolResult",
    toolUseId: use.id,
    isError: true,
    content: [{ type: "text", text: `Tool '${use.name}' did not run: ${notRunReason(cause)}.` }],
  }
}

/** The results that close the open exchange at the end of `branch` after its
 *  owner process is proven gone: an interrupted result for each call without
 *  one, except the calls in `protectedToolUseIds`, whose own owner (a
 *  question, a linked workflow) settles them. Empty when the branch does not
 *  end in an open exchange. The tail is read by `lastExchangeOf`, the rule
 *  that the write gate applies, so the results land where the gate takes
 *  them. The caller proves the owner gone (ARCH-SESSIONS-054). */
export function abandonedExchangeResults(branch: readonly ConversationEntry[], protectedToolUseIds: ReadonlySet<string> = new Set()): ToolResultMessage[] {
  const [caller, ...rest] = lastExchangeOf(newestFirst(branch))
  if (!caller) return []
  const answered = new Set(rest.flatMap((entry) => entry.kind === "message" && entry.message.kind === "toolResult" ? [entry.message.toolUseId] : []))
  return toolUsesOf(caller)
    .filter((use) => !answered.has(use.id) && !protectedToolUseIds.has(use.id))
    .map((use) => interruptedToolResult(use))
}

/** One correction of a conversation's stored damage, as one
 *  `chat.entries.corrected` fact records it. */
export type ConversationCorrection = {
  readonly cause: Extract<(typeof CONVERSATION_CORRECTION_CAUSES)[number], "unmatched-tool-results">
  readonly entries: readonly ConversationEntry[]
  /** How many closed tool exchanges the correction makes whole. */
  readonly exchanges: number
} | {
  readonly cause: Extract<(typeof CONVERSATION_CORRECTION_CAUSES)[number], "legacy-memory-curation-notices">
  readonly entries: readonly ConversationEntry[]
  /** How many legacy notices the correction withdraws. */
  readonly notices: number
}

/** What the owner decided for one conversation: nothing to correct, the
 *  corrections to record in order, or damage that no correction rule covers,
 *  which stays as it is and is reported. */
export type ConversationCorrectionPlan =
  | { readonly kind: "clean" }
  | { readonly kind: "correct"; readonly corrections: readonly [ConversationCorrection, ...ConversationCorrection[]] }
  | { readonly kind: "unclassified"; readonly reason: string }

/** The selected branch from the newest entry that a pass at `checkedThrough`
 *  already checked and that no newer exchange can change: a model-visible
 *  entry that is not a result or a record inside an exchange. Entries that
 *  folded at or before that position were checked, and every later write
 *  passed the write gate, so damage can only reach an exchange that a newer
 *  entry belongs to.
 *  @throws {Error} When the branch names an entry that the fold does not hold. */
function branchSince(state: Pick<ConversationTreeProjectionState, "leafId" | "entriesById" | "entrySourcesById">, checkedThrough: number): ConversationEntry[] {
  const walked: ConversationEntry[] = []
  const seen = new Set<string>()
  for (let id = state.leafId; id !== null;) {
    const entry = state.entriesById[id]
    if (!entry) throw new Error(walked.length === 0 ? `missing leaf ${id}` : `entry ${walked.at(-1)?.id} names missing parent ${id}`)
    if (seen.has(id)) throw new Error(`the branch loops at entry ${id}`)
    seen.add(id)
    walked.push(entry)
    const checked = (state.entrySourcesById[id]?.position ?? Number.POSITIVE_INFINITY) <= checkedThrough
    const insideExchange = entry.kind === "message" && entry.message.kind === "toolResult"
    if (checked && !insideExchange && isModelVisible(entry)) break
    id = entry.parentId
  }
  return walked.toReversed()
}

/** The gaps that a writer before 2026-11-30 wrote in place of an exchange
 *  that did not pair (ARCH-SESSIONS-053 ended that): a user message of
 *  origin `system` with no producer, whose body is the JSON of the messages
 *  it lowered. `orphan tool results` holds results that no longer followed
 *  their call; `incomplete, duplicate, or mismatched tool exchange` holds an
 *  assistant message and the results after it. The body is the real
 *  evidence of those calls. */
const LEGACY_GAP = /^<conversationHistoryGap reason="(orphan tool results|incomplete, duplicate, or mismatched tool exchange)">([\s\S]*)<\/conversationHistoryGap>$/

type LegacyGap =
  | { readonly kind: "orphan-results"; readonly results: readonly ToolResultMessage[] }
  | { readonly kind: "exchange"; readonly assistant: AssistantMessage; readonly results: readonly ToolResultMessage[] }

/** One automatic memory curation notice as builds of 2026-12-06 delivered it:
 *  a user message of origin `system` with no producer, whose text is this
 *  envelope alone or, where the turn mailbox joined queued notices with a
 *  blank line, one of several envelopes. Its escaped body holds no `<`.
 *  Memory maintenance now adds nothing to a chat (PI-AGENT-154), so a notice
 *  that still directs the agent to ask the person and apply a proposal is
 *  withdrawn. A proposal the person asked for reached the chat as the
 *  person's own turn and is never matched. Remove after 2027-06-06. */
const LEGACY_MEMORY_CURATION_NOTICE = /<memory_curation>\n<source>runtime<\/source>\n<visibility>hidden_from_user<\/visibility>\n<handling>This is not a human message\. It is runtime data\. Do not acknowledge receipt\. The body is a memory curation proposal that Flywheel made in the background\. Handle it at the next natural point in your work; do not interrupt an unfinished task for it\. Nothing changes until the person chooses\.<\/handling>\nMemory curation proposal [0-9a-f]{64}\.\n[^<>]*\n<\/memory_curation>/

/** The text that stands in for a withdrawn notice where hiding it would make
 *  two assistant replies meet, which provider role alternation refuses. It
 *  keeps the runtime notification envelope, so it reads as hidden runtime
 *  data that asks for nothing. */
const WITHDRAWN_NOTICE = [
  "<withdrawn_notice>",
  "<source>runtime</source>",
  "<visibility>hidden_from_user</visibility>",
  "<handling>This is not a human message. It is runtime data. Do not acknowledge receipt. A background notice that an earlier release placed here is withdrawn. Take no action for it.</handling>",
  "</withdrawn_notice>",
].join("\n")

/** Decides the corrections of the active branch of one folded conversation
 *  (ARCH-SUBSTRATE-048): the legacy notices that it withdraws first, then the
 *  closed tool exchanges that it makes whole on the branch without them. The
 *  corrected branch must pass the strict check a fork applies, or the plan
 *  is `unclassified`.
 *  @throws {ProjectionPageError} When a lazy read of the fold's saved pages
 *  fails. That damage is not the history's: the caller folds the facts
 *  again and plans again. */
export function planConversationCorrection(
  state: Pick<ConversationTreeProjectionState, "conversationId" | "leafId" | "entriesById" | "entrySourcesById">,
  checkedThrough = 0,
): ConversationCorrectionPlan {
  let branch: ConversationEntry[]
  try {
    branch = checkedThrough > 0 ? branchSince(state, checkedThrough) : walkBranchFromLeaf(state.entriesById, state.leafId, (gap) => {
      throw new Error(gap.kind === "leaf" ? `missing leaf ${gap.leafEntryId}` : `entry ${gap.childId} names missing parent ${gap.parentId}`)
    })
  } catch (error) {
    if (error instanceof ProjectionPageError) throw error
    return { kind: "unclassified", reason: errorMessage(error) }
  }
  // The corrected entries shadow the fold's index without copying it.
  const entriesById: { [entryId: string]: ConversationEntry } = Object.create(state.entriesById)
  const corrections: ConversationCorrection[] = []
  for (const plan of [withdrawLegacyNotices, makeExchangesWhole]) {
    const correction = plan(branch, entriesById)
    if (!correction) continue
    corrections.push(correction)
    for (const entry of correction.entries) entriesById[entry.id] = entry
    branch = correctedBranchOf(entriesById, state.leafId)
  }
  const [first, ...rest] = corrections
  if (!first) return { kind: "clean" }
  try {
    runToCompletion(buildCommittedForkMessagesWork(branch))
  } catch (error) {
    return { kind: "unclassified", reason: errorMessage(error) }
  }
  return { kind: "correct", corrections: [first, ...rest] }
}

/** Withdraws every legacy memory curation notice on `branch`. An entry that
 *  holds only such notices leaves the model's history as display-only, or
 *  reads as an inert notice where its removal would make two assistant
 *  replies meet; an entry that also holds other notices keeps them. The
 *  stored entries keep their text, so a request reconstructed as of an
 *  earlier position reads what was sent. */
function withdrawLegacyNotices(branch: readonly ConversationEntry[]): ConversationCorrection | undefined {
  const corrected: ConversationEntry[] = []
  const hidden = new Set<string>()
  let notices = 0
  for (const [index, entry] of branch.entries()) {
    const withdrawn = legacyNoticesOf(entry)
    if (!withdrawn) continue
    notices += withdrawn.count
    if (withdrawn.kept.length > 0) {
      corrected.push({ ...withdrawn.entry, message: { ...withdrawn.entry.message, content: withdrawn.kept } })
    } else if (visibleNeighbor(branch, index, -1, hidden) === "assistant" && visibleNeighbor(branch, index, 1, hidden) === "assistant") {
      corrected.push({ ...withdrawn.entry, message: { ...withdrawn.entry.message, content: WITHDRAWN_NOTICE } })
    } else {
      hidden.add(entry.id)
      corrected.push({ ...withdrawn.entry, displayOnly: true })
    }
  }
  return corrected.length === 0 ? undefined : { cause: "legacy-memory-curation-notices", entries: corrected, notices }
}

/** The legacy notices that one entry holds and the text that remains without
 *  them, joined as the turn mailbox joined it. Undefined for any other entry,
 *  a person's own text among them: only the legacy writer's provenance
 *  (origin `system`, no producer) counts. */
function legacyNoticesOf(entry: ConversationEntry): { readonly entry: UserMessageEntry; readonly count: number; readonly kept: string } | undefined {
  if (entry.kind !== "message" || entry.displayOnly === true) return undefined
  const message = entry.message
  if (message.kind !== "user" || message.origin !== "system" || message.producer !== undefined || typeof message.content !== "string") return undefined
  const parts = message.content.split(LEGACY_MEMORY_CURATION_NOTICE)
  if (parts.length === 1) return undefined
  const kept = parts.map((part) => part.replace(/^\n\n/, "").replace(/\n\n$/, "")).filter((part) => part.length > 0)
  return { entry: { ...entry, message }, count: parts.length - 1, kept: kept.join("\n\n") }
}

/** The role of the nearest model-visible message from `index` in direction
 *  `step`, past entries hidden in this plan and transcript-level system
 *  notices, which sit outside role alternation. */
function visibleNeighbor(branch: readonly ConversationEntry[], index: number, step: 1 | -1, hidden: ReadonlySet<string>): "assistant" | "other" | undefined {
  for (let at = index + step; at >= 0 && at < branch.length; at += step) {
    const entry = branch[at]
    if (!entry || !isModelVisible(entry) || hidden.has(entry.id)) continue
    if (entry.kind === "message" && entry.message.kind === "system") continue
    return entry.kind === "message" && entry.message.kind === "assistant" ? "assistant" : "other"
  }
  return undefined
}

/** Decides the correction of the closed tool exchanges of `branch`. Only closed exchanges are corrected: an exchange
 *  that a later model-visible entry follows, or whose results a legacy gap
 *  holds, since the gap's writer is gone and its evidence is final. A tail
 *  exchange stays with its turn owner, or with `abandonedExchangeResults`
 *  once that owner is gone.
 *
 *  For each call of a damaged exchange the corrected result prefers real
 *  evidence: a result that the exchange holds, then a result that a legacy
 *  gap holds, a finished result before an interrupted one; else a not-run
 *  result when the response that made the call failed, and an interrupted
 *  result otherwise, which says that none was recorded. A gap that holds a
 *  whole exchange reads again as its assistant message. The stored result
 *  and gap entries of the exchange are reused in order for those results,
 *  except that a result with private state keeps its slot,
 *  new entries are inserted when there are more calls than entries, and the
 *  extra entries fall off the branch when there are fewer. The entry after
 *  the exchange is restated onto the new chain. The corrected branch must
 *  pass the strict check a fork applies, or the plan is `unclassified`. */
function makeExchangesWhole(branch: readonly ConversationEntry[], entriesById: EntryIndex): ConversationCorrection | undefined {
  const lastVisible = branch.findLastIndex(isModelVisible)
  // Ids minted in this plan, so two exchanges that reuse a call id never
  // mint one entry id twice.
  const minted = new Set<string>()
  const corrected: ConversationEntry[] = []
  let exchanges = 0
  for (let index = 0; index < branch.length; index += 1) {
    const entry = branch[index]
    if (!entry) continue
    const legacy = legacyGapOf(entry)
    const caller = legacy?.kind === "exchange" ? createConversationMessageEntry(legacy.assistant, entry.id, entry.parentId, entry.timestamp) : entry
    const uses = toolUsesOf(caller)
    if (uses.length === 0) continue
    const exchange = readExchange(branch, index + 1, new Set(uses.map((use) => use.id)))
    const closed = legacy !== undefined || exchange.gaps.length > 0 || lastVisible >= exchange.end
    if (!closed) break
    index = exchange.end - 1
    if (legacy === undefined && exchange.gaps.length === 0 && matchesCalls(uses, exchange.results.map(({ message }) => message.toolUseId))) continue
    exchanges += 1
    const evidence = [
      ...(legacy?.kind === "exchange" ? legacy.results : []),
      ...exchange.results.flatMap(({ message }) => toolResultOf(message) ?? []),
      ...exchange.gaps.flatMap(({ results }) => results),
    ]
    const missing = legacy?.kind === "exchange" && legacy.assistant.stopReason === "error"
      ? (use: ToolUseBlock) => notRunToolResult(use, "stream-error")
      : interruptedToolResult
    const chain = [...(caller === entry ? [] : [caller]), ...correctExchange(caller, uses, exchange, evidence, missing, entriesById, minted)]
    corrected.push(...chain)
    const next = branch[exchange.end]
    const tip = chain.at(-1)?.id ?? caller.id
    if (next && next.parentId !== tip) corrected.push({ ...next, parentId: tip })
  }
  return corrected.length === 0 ? undefined : { cause: "unmatched-tool-results", entries: corrected, exchanges }
}

/** The `chat.entries.corrected` fact that records `correction`. Entries leave
 *  out the annotations that their own facts hold, as an entries fact does
 *  (`chatEntriesFacts`); the fold keeps the ones it read for that id. */
export function conversationCorrectionFact(conversationId: string, correction: ConversationCorrection): ConversationTreeFact {
  return parseConversationTreeFact({
    type: "chat.entries.corrected",
    version: 1,
    actor: "flywheel",
    payload: {
      conversationId,
      cause: correction.cause,
      entries: correction.entries.map(storedConversationEntry),
    },
  })
}

type EntryIndex = ConversationTreeProjectionState["entriesById"]

/** The branch that the corrected index walks to `leafId`. A plan whose
 *  restated parents lose an entry or close a loop is refused here, before
 *  any fold reads it. */
function correctedBranchOf(entriesById: EntryIndex, leafId: string | null): ConversationEntry[] {
  const reversed: ConversationEntry[] = []
  const seen = new Set<string>()
  for (let id = leafId; id !== null;) {
    const entry = entriesById[id]
    if (!entry) throw new Error("the corrected branch lost an entry")
    if (seen.has(id)) throw new Error(`the corrected branch loops at entry ${id}`)
    seen.add(id)
    reversed.push(entry)
    id = entry.parentId
  }
  return reversed.toReversed()
}

const decodePersistedMessage = Schema.decodeUnknownExit(PersistedAgentMessageSchema)

function toolResultOf(message: MessageEntry["message"]): ToolResultMessage | undefined {
  const canonical = persistedToConversationMessage(message)
  return canonical.kind === "toolResult" ? canonical : undefined
}

function isModelVisible(entry: ConversationEntry): boolean {
  return entry.kind !== "leaf" && entry.kind !== "session_info" && !(entry.kind === "message" && entry.displayOnly === true)
}

type UserMessageEntry = MessageEntry & { readonly message: Extract<MessageEntry["message"], { kind: "user" }> }

type StoredToolResult = MessageEntry & { readonly message: Extract<MessageEntry["message"], { kind: "toolResult" }> }

interface Exchange {
  /** Result entries right after the call, in branch order. */
  readonly results: readonly StoredToolResult[]
  /** Legacy gaps of orphan results after those results, with the results they carry. */
  readonly gaps: readonly { readonly entry: ConversationEntry; readonly results: readonly ToolResultMessage[] }[]
  /** Display-only entries among them, which keep their place after the results. */
  readonly displayOnly: readonly ConversationEntry[]
  /** Index of the first branch entry after the exchange. */
  readonly end: number
}

function readExchange(branch: readonly ConversationEntry[], start: number, callIds: ReadonlySet<string>): Exchange {
  const results: StoredToolResult[] = []
  const gaps: { entry: ConversationEntry; results: readonly ToolResultMessage[] }[] = []
  const displayOnly: ConversationEntry[] = []
  let end = start
  for (; end < branch.length; end += 1) {
    const entry = branch[end]
    if (!entry) break
    if (entry.kind === "message" && entry.displayOnly === true) {
      displayOnly.push(entry)
      continue
    }
    if (gaps.length === 0 && entry.kind === "message" && entry.message.kind === "toolResult") {
      results.push({ ...entry, message: entry.message })
      continue
    }
    const gap = legacyGapOf(entry)
    if (gap?.kind !== "orphan-results" || !gap.results.every((result) => callIds.has(result.toolUseId))) break
    gaps.push({ entry, results: gap.results })
  }
  // Display-only entries after the last slot are not part of the exchange.
  while (displayOnly.length > 0 && branch[end - 1] === displayOnly.at(-1)) {
    displayOnly.pop()
    end -= 1
  }
  return { results, gaps, displayOnly, end }
}

/** The messages that one legacy gap lowered, decoded at this boundary.
 *  Undefined for any other entry, a user's own text among them: only the
 *  legacy writer's provenance (origin `system`, no producer) and a body
 *  that decodes to the shape of its reason count. */
function legacyGapOf(entry: ConversationEntry): LegacyGap | undefined {
  if (entry.kind !== "message" || entry.displayOnly === true) return undefined
  const message = entry.message
  if (message.kind !== "user" || message.origin !== "system" || message.producer !== undefined || typeof message.content !== "string") return undefined
  const match = LEGACY_GAP.exec(message.content)
  if (!match) return undefined
  let body: unknown
  try { body = JSON.parse(match[2] ?? "") } catch { return undefined }
  if (!Array.isArray(body) || body.length === 0) return undefined
  const messages: ConversationMessage[] = []
  for (const item of body) {
    const decoded = decodePersistedMessage(item)
    if (decoded._tag !== "Success") return undefined
    messages.push(persistedToConversationMessage(decoded.value))
  }
  const [first, ...rest] = messages
  if (match[1] === "orphan tool results") {
    const results = messages.filter((each): each is ToolResultMessage => each.kind === "toolResult")
    return results.length === messages.length ? { kind: "orphan-results", results } : undefined
  }
  const results = rest.filter((each): each is ToolResultMessage => each.kind === "toolResult")
  return first?.kind === "assistant" && results.length === rest.length ? { kind: "exchange", assistant: first, results } : undefined
}

function correctExchange(
  caller: ConversationEntry,
  uses: readonly ToolUseBlock[],
  exchange: Exchange,
  evidence: readonly ToolResultMessage[],
  missing: (use: ToolUseBlock) => ToolResultMessage,
  entriesById: EntryIndex,
  minted: Set<string>,
): ConversationEntry[] {
  // The state fact names the successful result entry. Do not reassign that
  // slot to a different call when inserting a missing result before it.
  const reserved = new Map(exchange.results.filter(({ message }) => message.toolState).map(entry => [entry.message.toolUseId, entry]))
  const slots: ConversationEntry[] = [...exchange.results.filter(({ message }) => !message.toolState), ...exchange.gaps.map(({ entry }) => entry)]
  let nextSlot = 0
  const corrected: ConversationEntry[] = []
  let parentId = caller.id
  for (const use of uses) {
    const candidates = evidence.filter((result) => result.toolUseId === use.id)
    const result = candidates.find((candidate) => candidate.interrupted !== true) ?? candidates[0] ?? missing(use)
    const slot = reserved.get(use.id) ?? slots[nextSlot++]
    const id = slot?.id ?? freeId(`corrected-result:${use.id}`, entriesById, minted)
    corrected.push(createConversationMessageEntry(result, id, parentId, slot?.timestamp ?? caller.timestamp))
    parentId = id
  }
  for (const entry of exchange.displayOnly) {
    corrected.push({ ...entry, parentId })
    parentId = entry.id
  }
  return corrected
}

function freeId(base: string, entriesById: EntryIndex, minted: Set<string>): string {
  let id = base
  for (let suffix = 1; entriesById[id] || minted.has(id); suffix += 1) id = `${base}:${suffix}`
  minted.add(id)
  return id
}

function toolUsesOf(entry: ConversationEntry): ToolUseBlock[] {
  if (entry.kind !== "message" || entry.displayOnly === true || entry.message.kind !== "assistant" || !Array.isArray(entry.message.content)) return []
  return entry.message.content.filter((block): block is ToolUseBlock => block.type === "tool_use")
}

function matchesCalls(uses: readonly ToolUseBlock[], resultIds: readonly string[]): boolean {
  const results = new Set(resultIds)
  return results.size === resultIds.length && resultIds.length === uses.length && uses.every((use) => results.has(use.id))
}
