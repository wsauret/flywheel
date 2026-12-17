import { contentEvidence } from "../../../infra/substrate/runtime-facts/content-evidence.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import { InvariantViolation } from "../../../infra/guards/invariant.js"
import { hydrateToolContentFact } from "../../../infra/substrate/store/tool-content-hydration.js"
import { parseSessionRuntimeFact } from "../runtime-facts/session-runtime-event-types.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { DebugLog } from "../../../infra/diagnostics/debug-log.js"
import { retiredWorkflowLaunchText, answeredAskUserResult } from "./ask-user-answer.js"
import { ASK_USER_CANCELLED_RESULT } from "../../../infra/substrate/output/tools/displays/ask-user.js"
import { abandonedExchangeResults } from "../conversation/tree/conversation-history-correction.js"
import type { ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js"
import { loadAgentInputProjection, type AgentInputEntry } from "../agent-input/agent-input-projection.js"
import { createSessionFactWriter } from "../persistence/session-fact-writer.js"
import type { ConversationEntry } from "../conversation/conversation-entry-types.js"
import { lastExchangeOf, newestFirst, questionExchangeOf } from "../conversation/turn-end-record.js"
import { persistDanglingToolResults, tryOpenConversationTree } from "../conversation/tree/conversation-tree-handle.js"
import type { ConversationTree } from "../conversation/tree/conversation-tree.js"
import { isPersonShellEntry } from "../conversation/tree/conversation-message-entry.js"
import { holdQueuedBackgroundNotification } from "../conversation/queued-background-notifications.js"
import type { AgentInputAnswers } from "../../../protocol/session/question-protocol-types.js"

const log = Log.create({ service: "agent-input-reconciliation" })

type ToolResultMessage = Extract<ConversationMessage, { kind: "toolResult" }>

/** The result of a question that an agent of a workflow asked before such
 *  agents stopped asking the person (PI-AGENT-024). Remove after 2027-04-03 with the
 *  withdrawal that writes it. */
const RETIRED_CHILD_QUESTION_RESULT = {
  content: "This question was withdrawn: only the root chat asks the person. If you still need the answer, send your parent the question with message_session and wait for its reply.",
  outcome: "cancelled",
} as const

/** Who owns the open tool exchange at the end of a conversation
 *  (ARCH-SESSIONS-054). Only the turn owner writes there, so the caller
 *  states what it knows about that owner:
 *  - `gone`: the owning process is proven gone, or the owning host is
 *    disposed. Settled questions land, and every other call without a result
 *    closes as interrupted.
 *  - `idle`: this process owns the session and runs no turn of it. Settled
 *    questions land. The other calls are their turn's: it committed their
 *    results, or it commits the results of the calls it did not run.
 *  - `live`: a turn of this process runs or waits on a question, or a
 *    process that is not proven gone owns the session. Nothing is written:
 *    the committed branch does not show the results that the turn holds. */
export type ExchangeOwner = "gone" | "idle" | "live"

interface ReconcileAgentInputOptions {
  conversationId: string
  sessionId: string
  store: AsyncEventStateReadSurface
  projectionReader?: AsyncEventStateReadSurface
  writer: AsyncEventWriter
  /** Sibling calls with their own surviving result owner. */
  protectedToolUseIds?: ReadonlySet<string>
  /** "session" (the default) requires every interaction in the session to
   *  belong to this conversation, which is chat's one-conversation shape.
   *  "conversation" considers only this conversation's interactions, for
   *  workflow sessions that own one tree per agent plus a follow-up. */
  interactionScope?: "session" | "conversation"
}

export interface AgentInputReconciliation {
  protectedPending: boolean
  completedLeaf: boolean
  /** Ask User owns terminal and pending state for these tool calls, so generic
   *  owner-gone tail recovery must not write a competing result (ARCH-SESSIONS-054). */
  protectedToolUseIds: readonly string[]
  /** Ask ids still awaiting an answer in the current open exchange. */
  pendingToolUseIds: readonly string[]
}

/** Reconciles human-input batches at activation, reattach, Resume, and
 *  recovery: it places the results of settled questions in the
 *  conversation's open exchange, and closes that exchange when its owner is
 *  gone, as `options.exchangeOwner` allows (ARCH-SESSIONS-054).
 *
 *  Reads the committed branch only. This runs on a freshly opened tree, whose
 *  held turn belongs to whichever process is writing it and is therefore not
 *  visible here by construction. */
export async function reconcileAgentInput(options: ReconcileAgentInputOptions & { readonly exchangeOwner: ExchangeOwner }): Promise<AgentInputReconciliation> {
  const tree = await tryOpenConversationTree({ ...options, store: options.projectionReader ?? options.store })
  try {
    return await reconcileQuestions(options, tree)
  } finally {
    tree?.dispose()
  }
}

/** Reconcile through the recovery owner's committed handle. With no
 *  interactions there is no reason to walk a single branch entry. */
export async function recoverQuestions(
  options: ReconcileAgentInputOptions & { readonly exchangeOwner: ExchangeOwner },
  tree: ConversationTree,
): Promise<AgentInputReconciliation> {
  const questions = await reconcileQuestions(options, tree, true)
  // An assistant saved before the question request has nobody to answer
  // it. Only this owner has checked the durable interactions. A tree
  // alone must leave an apparently waiting question open.
  if (options.exchangeOwner === "gone" && !questions.protectedPending && questionExchangeOf(tree.lastExchange()) === "waiting") {
    await persistDanglingToolResults(tree, new Set([...questions.protectedToolUseIds, ...options.protectedToolUseIds ?? []]))
  }
  return questions
}

async function reconcileQuestions(
  options: ReconcileAgentInputOptions & { readonly exchangeOwner: ExchangeOwner },
  tree: ConversationTree | null,
  skipEmpty = false,
): Promise<AgentInputReconciliation> {
  const loaded = await conversationInteractions(options)
  const current = options.exchangeOwner === "live" ? loaded : await withdrawRetiredWorkflowLaunches(options, loaded)
  // Settlement facts name interactions, but the assistant exchange names calls.
  const interactions = new Map([...current.values()].map((interaction) => [interaction.toolUseId, interaction]))
  const interactionToolUseIds = [...interactions.keys()]
  if (!tree || (skipEmpty && interactions.size === 0)) return {
    protectedPending: false,
    completedLeaf: false,
    protectedToolUseIds: interactionToolUseIds,
    pendingToolUseIds: [],
  }
    // Every reader below needs only the results that end the branch and the
    // entry before them; whether a call has a result anywhere on the branch
    // is the fold's evidence (`BranchEvidence.replies`).
    const committed = await tree.getBranchTail(endsResultRun)
    const assistantIndex = findOpenAskAssistant(committed, interactions)
    if (assistantIndex < 0) return {
      protectedPending: false,
      completedLeaf: false,
      protectedToolUseIds: withoutResults(interactionToolUseIds, tree),
      pendingToolUseIds: [],
    }
    const assistantEntry = committed[assistantIndex]
    if (!assistantEntry || assistantEntry.kind !== "message" || assistantEntry.message.kind !== "assistant") {
      throw new Error("agent-input reconciliation selected a non-assistant anchor")
    }
    const uses = typeof assistantEntry.message.content === "string"
      ? []
      : assistantEntry.message.content.filter((block) => block.type === "tool_use")
    const askUses = uses.filter((use) => use.name === "ask_user")
    const pendingToolUseIds = askUses
      .filter((use) => interactions.get(use.id)?.kind === "pending")
      .map((use) => use.id)
    const settledAskResults = new Map(askUses.flatMap((use) => {
      const state = interactions.get(use.id)
      if (!state || state.kind === "pending" || state.kind === "unreadable") return []
      if (state.kind === "withdrawn") {
        const withdrawn = withdrawnAskResult(state)
        return withdrawn ? [[use.id, withdrawn] as const] : []
      }
      const settled = state.kind === "answered"
        ? answeredAskUserResult(state.request, state.answers, state.decision, use.id)
        : { content: ASK_USER_CANCELLED_RESULT, outcome: "cancelled" as const }
      return [[use.id, settled] as const]
    }))
    // ARCH-SESSIONS-054: only the turn owner writes into its open exchange.
    // A live owner holds results that the committed branch does not show.
    if (options.exchangeOwner !== "live") {
      await recordRecoveredToolResults(options, settledAskResults)
      const settledMessages = [...settledAskResults].map(([toolUseId, settled]): ToolResultMessage => ({
        kind: "toolResult",
        toolUseId,
        content: [{ type: "text", text: settled.content }],
        ...(settled.outcome === "cancelled" ? { isError: true } : {}),
      }))
      // Only the calls of a gone owner close as interrupted: an idle owner
      // in this process committed its calls' results, or commits them.
      const abandoned = options.exchangeOwner === "gone"
        ? abandonedExchangeResults(committed, new Set([...pendingToolUseIds, ...settledAskResults.keys(), ...options.protectedToolUseIds ?? []]))
        : []
      const resultsById = new Map([...abandoned, ...settledMessages].map((result) => [result.toolUseId, result]))
      const evidence = tree.branchEvidence()
      const results = uses.flatMap((use) => {
        const result = resultsById.get(use.id)
        return result && !evidence.hasResult(use.id, "branch") ? [result] : []
      })
      if (results.length > 0) {
        const outcome = await tree.appendMessages(results)
        if (outcome.kind === "notCommitted") {
          const { branchEvidence } = await tree.getState()
          if (!results.every((result) => branchEvidence.hasResult(result.toolUseId, "branch"))) throw outcome.cause
        }
      }
    }
    const refreshed = await tree.getBranchTail(endsResultRun)
    const completedLeaf = pendingToolUseIds.length === 0 && hasCompleteToolResultTail(refreshed, uses.map((use) => use.id))
    return {
      protectedPending: pendingToolUseIds.length > 0,
      completedLeaf,
      protectedToolUseIds: withoutResults(interactionToolUseIds, tree),
      pendingToolUseIds,
    }
}

/** How a settlement reaches the agent (`settleLateQuestion`). `held`
 *  carries the notice that waits in its cell. */
export type LateQuestionSettlement =
  | { readonly kind: "in_place" | "appended" }
  | { readonly kind: "held"; readonly notice: { readonly key: string; readonly text: string } }

/** Places the settlement of a question that an earlier build left behind
 *  later entries, which hold no place for the ask's result, before the
 *  settlement's fact is recorded, so a stop between the two loses neither:
 *  the person's answer or skip lands as one runtime-composed entry, which
 *  the next request reads as its input (PI-INTERACTION-185). Behind a newer
 *  question that waits, the entry waits in a held notice under the same id,
 *  which that question's settlement releases (ARCH-SESSIONS-050).
 *  `in_place` for an ask whose result belongs in the last exchange or that
 *  already has one: the answer then lands as its tool result. A retry finds
 *  the entry or its hold and adds nothing.
 *  Since the hold, no build leaves a waiting question behind other entries.
 *  Remove after 2027-05-24. */
export async function settleLateQuestion(
  options: ReconcileAgentInputOptions,
  interaction: Extract<AgentInputEntry, { kind: "pending" }>,
  settlement: { readonly kind: "answered"; readonly answers: AgentInputAnswers } | { readonly kind: "cancelled" },
): Promise<LateQuestionSettlement> {
  const { toolUseId } = interaction
  const tree = await tryOpenConversationTree({ ...options, store: options.projectionReader ?? options.store })
  if (!tree) return { kind: "in_place" }
  try {
    const branch = await tree.getBranch()
    const askIndex = branch.findIndex((entry) => entry.kind === "message" && entry.message.kind === "assistant" && typeof entry.message.content !== "string"
      && entry.message.content.some((block) => block.type === "tool_use" && block.id === toolUseId))
    const ask = branch[askIndex]
    // In place when the ask opens the branch's last exchange, by the rule
    // the write gate applies: activation's reconciliation appends the answer
    // as the call's result there, beside any sibling's result. Only the
    // ask's own interrupted result is no answer: the history owner closes a
    // question's exchange with one when later entries followed it
    // (ARCH-SUBSTRATE-048).
    const answered = branch.some((entry) => entry.kind === "message" && entry.message.kind === "toolResult" && entry.message.toolUseId === toolUseId && entry.message.interrupted !== true)
    if (!ask || answered || lastExchangeOf(newestFirst(branch))[0]?.id === ask.id) return { kind: "in_place" }
    const entryId = `late-question-settlement:${toolUseId}`
    if (await tree.getEntry(entryId)) return { kind: "appended" }
    const settled = settlement.kind === "answered"
      ? answeredAskUserResult(interaction.request, settlement.answers, interaction.decision, toolUseId).content
      : `User skipped the question:\n${interaction.request.map(({ question }) => `- ${question}`).join("\n")}`
    const content = `<late-question-settlement tool-use-id="${toolUseId}">Other input reached you after you called ask_user, so its answer arrives here instead of as the call's result.\n${settled}</late-question-settlement>`
    // A newer question that waits holds the conversation; this ask, behind
    // later entries, is not the one that holds it.
    const placed: LateQuestionSettlement = tree.awaitsAnswer() && !tree.lastExchange().some((entry) => entry.id === ask.id)
      ? { kind: "held", notice: { key: entryId, text: (await holdQueuedBackgroundNotification(options.writer, options.sessionId, options.conversationId, content, entryId)).text } }
      : { kind: "appended" }
    if (placed.kind === "appended") await tree.appendMessage({ kind: "user", origin: "system", content }, entryId)
    DebugLog.record({ type: "question.settlement.delivered_late", sessionId: options.sessionId, payload: { conversationId: options.conversationId, toolUseId, outcome: settlement.kind, placed: placed.kind, entriesAfterAsk: branch.length - askIndex - 1 } })
    return placed
  } finally {
    tree.dispose()
  }
}

async function conversationInteractions(options: ReconcileAgentInputOptions): Promise<ReadonlyMap<string, AgentInputEntry>> {
  const loaded = await loadAgentInputProjection(options.projectionReader ?? options.store, options.sessionId)
  const interactions = options.interactionScope === "conversation"
    ? new Map([...loaded].filter(([, interaction]) => interaction.conversationId === options.conversationId))
    : loaded
  for (const interaction of interactions.values()) {
    if (interaction.conversationId !== options.conversationId) {
      throw new InvariantViolation({
        kind: "schema-mismatch",
        eventType: "agent_input.requested",
        eventPosition: -1,
        aggregateId: `session:${options.sessionId}`,
        detail: `interaction ${interaction.interactionId} belongs to conversation ${interaction.conversationId}, not ${options.conversationId}`,
      })
    }
  }
  return interactions
}

/** Closes each open question of an earlier build that asks to launch a
 *  workflow by name. No answer can grant that launch now, so the question
 *  never holds the conversation, and its ask settles with the name of the
 *  retired workflow. Remove after 2027-04-30. */
async function withdrawRetiredWorkflowLaunches(
  options: ReconcileAgentInputOptions,
  interactions: ReadonlyMap<string, AgentInputEntry>,
): Promise<ReadonlyMap<string, AgentInputEntry>> {
  const retired = [...interactions.values()].filter((interaction) => interaction.kind === "pending"
    && interaction.decision?.kind === "workflow_launch" && interaction.decision.source.kind === "registered")
  if (retired.length === 0) return interactions
  const writer = createSessionFactWriter({ sessionId: options.sessionId, writer: options.writer })
  try {
    for (const { interactionId } of retired) {
      await writer.record({ type: "agent_input.withdrawn", version: 2, actor: "flywheel", payload: { interactionId, reason: "workflow_launch_retired" } })
    }
  } finally {
    writer.dispose()
  }
  log.info("retired workflow launch questions withdrawn", { sessionId: options.sessionId, count: retired.length, reason: "workflow_launch_retired" })
  return conversationInteractions(options)
}

/** The settled result of a withdrawn question. A runtime interrupt settles
 *  none: its ask reads as an interrupted tool call, so the resumed turn asks
 *  again. */
function withdrawnAskResult(state: Extract<AgentInputEntry, { kind: "withdrawn" }>): { readonly content: string; readonly outcome: "cancelled" } | undefined {
  switch (state.reason) {
    case "runtime_interrupted":
      return undefined
    case "child_question_retired":
      return RETIRED_CHILD_QUESTION_RESULT
    case "workflow_launch_retired":
      return state.decision?.kind === "workflow_launch" && state.decision.source.kind === "registered"
        ? { content: retiredWorkflowLaunchText(state.decision.source.definitionId), outcome: "cancelled" }
        : undefined
  }
}

interface RecoveredToolCallIdentity {
  readonly modelRequestId?: string
  readonly parentToolUseId?: string
}

async function recordRecoveredToolResults(
  options: ReconcileAgentInputOptions,
  settledAskResults: ReadonlyMap<string, { readonly content: string; readonly outcome: "ok" | "cancelled" }>,
): Promise<void> {
  if (settledAskResults.size === 0) return
  const inputs = new Map<string, RecoveredToolCallIdentity>()
  const terminal = new Set<string>()
  const slice = await options.store.readSlice({
    aggregateId: `session:${options.sessionId}`,
    types: ["tool.input.completed", "tool.result.recorded"],
    toolUseIds: [...settledAskResults.keys()],
  })
  for (const stored of slice.facts) {
    // oxlint-disable-next-line eslint/no-throw-literal -- boundary: preserve the narrowed durable-row Error and its identity
    if (stored instanceof Error) throw stored
    // Stored tool results may carry content references; every strict parse reads the hydrated inline shape.
    const event = hydrateToolContentFact(stored, slice.toolContent)
    const fact = parseSessionRuntimeFact({ type: event.type, version: event.version, actor: event.actor, payload: event.payload })
    if (fact.type === "tool.input.completed") {
      inputs.set(fact.payload.toolUseId, {
        ...(fact.payload.modelRequestId ? { modelRequestId: fact.payload.modelRequestId } : {}),
        ...(fact.payload.parentToolUseId ? { parentToolUseId: fact.payload.parentToolUseId } : {}),
      })
    } else if (fact.type === "tool.result.recorded") {
      terminal.add(fact.payload.toolUseId)
    }
  }
  const writer = createSessionFactWriter({ sessionId: options.sessionId, writer: options.writer })
  try {
    for (const [toolUseId, settled] of settledAskResults) {
      const identity = inputs.get(toolUseId)
      if (!identity || terminal.has(toolUseId)) continue
      const evidence = contentEvidence(settled.content)
      await writer.record({
        type: "tool.result.recorded",
        version: 1,
        actor: "flywheel",
        payload: {
          toolUseId,
          outcome: settled.outcome,
          contentBytes: evidence.bytes,
          contentSha256: evidence.sha256,
          contentPreview: evidence.preview,
          contentTruncated: false,
          originalContentBytes: evidence.bytes,
          originalContentSha256: evidence.sha256,
          ...identity,
        },
      })
    }
  } finally {
    writer.dispose()
  }
}

/** The calls of `toolUseIds` that have no result on the selected branch, as
 *  of the tree's last read. */
function withoutResults(toolUseIds: readonly string[], tree: ConversationTree): string[] {
  const evidence = tree.branchEvidence()
  return toolUseIds.filter((toolUseId) => !evidence.hasResult(toolUseId, "branch"))
}

/** Whether a tail holds the run of tool results that ends the branch and
 *  the entry before it, which is all that `findOpenAskAssistant` and
 *  `hasCompleteToolResultTail` read. */
function endsResultRun(chunk: readonly ConversationEntry[]): boolean {
  return chunk.some((entry) => !inResultRun(entry))
}

/** A person's project command commits where the person ran it, also while a
 *  question waits, and closes nothing: the result run reads through it. */
function inResultRun(entry: ConversationEntry): boolean {
  return (entry.kind === "message" && entry.message.kind === "toolResult") || isPersonShellEntry(entry)
}

// A crash-shaped leaf: the results end the branch. A display-only marker
// after them, such as a person's interrupt, means the turn did not crash.
function hasCompleteToolResultTail(entries: readonly ConversationEntry[], toolUseIds: readonly string[]): boolean {
  if (toolUseIds.length === 0) return false
  const tail = entries.filter((entry) => !isPersonShellEntry(entry)).slice(-toolUseIds.length)
  if (tail.length !== toolUseIds.length) return false
  const resultIds = tail.flatMap((entry) => entry.kind === "message" && entry.message.kind === "toolResult" ? [entry.message.toolUseId] : [])
  return resultIds.length === toolUseIds.length && toolUseIds.every((id) => resultIds.includes(id))
}

/** The index of the assistant message whose question results end the
 *  branch, else -1. A display-only entry after them, such as a person's
 *  interrupt marker, closes the question for reconciliation, so the walk
 *  stops there. */
function findOpenAskAssistant(entries: readonly ConversationEntry[], interactions: ReadonlyMap<string, unknown>): number {
  let index = entries.length - 1
  while (index >= 0) {
    const entry = entries[index]
    if (!entry || !inResultRun(entry)) break
    index -= 1
  }
  const entry = entries[index]
  if (entry?.kind !== "message" || entry.message.kind !== "assistant" || typeof entry.message.content === "string") return -1
  return entry.message.content.some((block) => block.type === "tool_use" && block.name === "ask_user" && interactions.has(block.id))
    ? index
    : -1
}
