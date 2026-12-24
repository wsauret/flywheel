import type { ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js"
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { toolOutcomeToProviderIsError } from "../../../infra/substrate/runtime-facts/tool-outcome.js"
import { commandHandoversOfAsync } from "../command-handover.js"
import { savedWorkOf } from "../control/saved-work.js"
import { reconciledChildOf } from "../control/children/child-reconciliation-index.js"
import { abandonedExchangeResults } from "../conversation/tree/conversation-history-correction.js"
import type { ConversationTree } from "../conversation/tree/conversation-tree.js"
import { recoveredToolResultEntryId } from "../conversation/indexes/recovered-result-ids.js"
import type { ToolExecutionEntry, ToolExecutionState } from "../runtime-facts/tool-execution-types.js"
import { unfinishedToolUseIds } from "../runtime-facts/tool-execution-projection.js"

/** A session owner with a recovery gate. A local session manager without
 *  such a gate must complete its repairs before handing off the chat. */
export interface DeferredRecovery {
  /** Recheck the committed exchange and its owner on first dependent use. */
  deferRecovery(id: string, conversationId: string, owner: "idle" | "gone"): Promise<void>
}

/** A clean projection needs neither a sorted timeline nor a transaction. */
export function hasUnfinishedExecutions(state: ToolExecutionState): boolean {
  return state.toolCount !== state.completedCount + state.validationFailureCount
}

type Result = Extract<ConversationMessage, { kind: "toolResult" }>

/** A session result is evidence of an outcome, not the missing reply. A
 *  child's result in particular belongs in its separately keyed notice. */
function recoveredReply(toolUseId: string, tool: ToolExecutionEntry | undefined, owner: string | undefined): Result | undefined {
  const outcome = tool?.resultOutcome
  if (outcome === undefined && !owner && !tool?.validationEventId) return undefined
  const missing = tool?.childHasOwnViewport ? "The original launch reply was not saved." : "The original tool reply was not saved."
  const evidence = outcome !== undefined ? `Recorded outcome: ${outcome}.` : tool?.validationEventId ? "Tool validation failed." : "No final outcome was recorded."
  return {
    kind: "toolResult", toolUseId,
    content: [{ type: "text", text: [missing, evidence, owner].filter(Boolean).join(" ") }],
    ...(outcome ? (toolOutcomeToProviderIsError(outcome) ? { isError: true } : {}) : tool?.validationEventId ? { isError: true } : {}),
    ...(outcome === "interrupted" ? { interrupted: true } : {}),
    ...(outcome === "blocked" ? { blocked: true } : {}),
  }
}

/** After checkpoint and child reconciliation, restore only replies for
 *  which surviving evidence exists. The interruption owner still sees a
 *  lost reply as lost, and closes the other calls in the cut's own batch.
 *  The execution sweep must not claim a call another owner can still finish
 *  or one whose canonical reply already landed. */
export async function restoreRecordedReplies(input: {
  readonly store: AsyncEventStateReadSurface
  readonly sessionId: string
  readonly conversationId: string
  readonly tree: ConversationTree
  readonly executions: ToolExecutionState
  readonly protectedToolUseIds: Set<string>
  readonly openReplyWaits: ReadonlySet<string>
}): Promise<void> {
  const { store, sessionId, conversationId, tree, executions, protectedToolUseIds, openReplyWaits } = input
  await tree.getState()
  const gaps = abandonedExchangeResults(tree.lastExchange())
  if (gaps.length === 0 && !hasUnfinishedExecutions(executions)) return
  const owners = new Map<string, string>()
  for (const { row } of await commandHandoversOfAsync(store, sessionId, conversationId)) {
    for (const id of [row.toolUseId, row.parentToolUseId]) {
      if (id) owners.set(id, `The command was handed over as process ${row.processId}. Check its status before taking further action.`)
    }
  }
  for (const row of await savedWorkOf(store, sessionId)) {
    if (row.conversationId !== conversationId) continue
    owners.set(row.toolUseId, `The script was saved as process ${row.processId}. Its result or a report about it arrives by itself. Do not run it again.`)
    // The script waits for each of these children again under the same call, or its report closes the call.
    for (const { toolUseId } of row.children) protectedToolUseIds.add(toolUseId)
  }
  for (const id of openReplyWaits) owners.set(id, "A reply wait is still open.")
  for (const id of owners.keys()) protectedToolUseIds.add(id)
  const replies: Result[] = []
  for (const { toolUseId } of gaps) {
    const tool = executions.tools[toolUseId]
    // The question owner restores its exact answer, or keeps its hold.
    if (tool?.toolName === "ask_user") continue
    const child = tool?.childHasOwnViewport ? reconciledChildOf(store, sessionId, toolUseId) : undefined
    if (child) {
      protectedToolUseIds.add(toolUseId)
      owners.set(toolUseId, `Child session: ${child}. Its result is delivered separately.`)
    }
    const reply = recoveredReply(toolUseId, tool, owners.get(toolUseId))
    if (reply) replies.push(reply)
  }
  if (replies.length > 0) {
    const result = await tree.appendMessages(replies, replies.map(({ toolUseId }) => recoveredToolResultEntryId(conversationId, toolUseId)))
    if (result.kind === "notCommitted") throw result.cause
  }
  if (hasUnfinishedExecutions(executions)) {
    // A call whose settled reply landed on the branch is answered, though
    // its execution recorded no outcome. An interrupted reply leaves the
    // execution to the repair sweep.
    const { branchEvidence } = await tree.getState()
    for (const id of unfinishedToolUseIds(executions)) {
      if (branchEvidence.hasResult(id, "settled")) protectedToolUseIds.add(id)
    }
  }
}
