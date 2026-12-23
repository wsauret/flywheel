import { CorruptEventRowError, type AsyncEventReadSurface, type InFlightRecord, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import { workflowCallLaunched } from "../../../../infra/substrate/output/tools/workflow-call-source.js"
import { readAdvancingCompletionEvidence, readTerminalHandoff, terminalWorkflow, workflowStartFailureContent, workflowStopContent, type AgentResult, type FailedAgent, type TerminalHandoff } from "../../../../workflows/vm/recovery/workflow-completion.js"
import { createReplayingWorkflowView } from "../../../../workflows/vm/recovery/workflow-view.js"
import { readWorkflowControl } from "../../../../workflows/vm/recovery/recovery-fold.js"
import { workflowRunOwner } from "../../../module-contract/module-catalog.js"
import type { WorkflowRunRecord } from "../../metadata/workflow-run-record.js"
import { readParentTools, type ChildReconciliationReadContext } from "./child-reconciliation-index.js"
import { revisedCompletionEntryId, workflowNotificationLabel } from "./child-session-completion.js"
import { historicalCompletionEntryId } from "../../conversation/turn-end-record.js"
import { createConversationTreeProjection, type ConversationTreeProjectionState } from "../../conversation/conversation-projection.js"
import { liveWorkflowControl } from "../live-session-control.js"
import { childCallOf } from "../chat-session-run-evidence.js"
import type { ReplayedSession } from "../../metadata/schemas.js"
import { callsRuntimeInvocationTool } from "../../runtime-facts/tool-execution-projection.js"
import type { ToolExecutionEntry } from "../../runtime-facts/tool-execution-types.js"

interface CompletionCandidate {
  readonly kind: "terminal"
  readonly conversationId: string
  readonly childSessionId: string
  readonly description: string
  readonly notificationLabel: string
  readonly workflowDefinitionId: string
  readonly tool: ToolExecutionEntry
  readonly terminal: NonNullable<ReturnType<typeof terminalWorkflow>>
  readonly unchangedSinceResult: boolean
  readonly results: readonly AgentResult[]
  readonly handoff: TerminalHandoff | null
  readonly failedAgents: readonly FailedAgent[]
  readonly resumable: boolean
  readonly reason: string | undefined
}

interface NonterminalCandidate {
  readonly kind: "nonterminal"
  readonly toolUseId: string
}

/** A Stop or a start failure already settled the call. Its notification may still be owed. */
export interface SettledCandidate {
  readonly kind: "settled"
  readonly conversationId: string
  readonly childSessionId: string
  readonly content: string
  /** The result's id identifies the settlement. Its position orders older
   *  notices that carried only the run id. */
  readonly revision: string
  readonly resultPosition: number
  readonly resultSha256: string
}

/** A settled notice belongs to the result it names. Releases through v0.1.7
 *  used the bare run id if it was free, even after Resume. A committed base
 *  notice belongs to the newest result only if it followed that result.
 *  Compatibility: last written by v0.1.7. */
export function settledNoticeKey(
  reader: AsyncEventReadSurface,
  candidate: SettledCandidate,
  state: ConversationTreeProjectionState,
  held: readonly InFlightRecord[],
): string {
  const base = `workflow-completion:${candidate.childSessionId}`
  const revision = `${base}:${candidate.revision}`
  const currentKey = revisedCompletionEntryId(candidate.childSessionId, candidate.revision, candidate.resultSha256)
  if (state.entriesById[currentKey]) return currentKey
  const source = state.entrySourcesById[base]
  if (source && source.position > candidate.resultPosition) return base
  const pending = held.find(({ key }) => key.startsWith(`${revision}:`))
  if (pending) return pending.key
  const heldBase = held.some(({ key }) => key === base)
  if (!source && !heldBase) return currentKey
  // Only an occupied base caused an older writer to issue a revised key.
  // Its suffix hashed a possibly later handoff. Index those keys once per
  // conversation, including holds that can still become entries.
  const notices = heldProjection(reader, `legacy-workflow-notices:${candidate.conversationId}`, () => {
    const keys = new Map<string, string>()
    for (const id of [...Object.keys(state.entrySourcesById), ...held.map(({ key }) => key)]) {
      const settlement = /^(workflow-completion:.+):[^:]+:reply-required$/.exec(id)?.[1]
      if (settlement) keys.set(settlement, id)
    }
    return keys
  })
  return notices.get(revision) ?? (heldBase ? base : currentKey)
}

/** The parent already holds the completion of a run that has not changed
 *  since its result. Nothing is owed to the parent or to the run. */
interface DeliveredCandidate {
  readonly kind: "delivered"
}

/** Facts after a delivered result that one bounded read checks. The only one
 *  that is no execution is the registration that the conversion in v0.1.0 to
 *  v0.1.7 wrote, one for each run, so a page full of facts proves nothing. */
const DELIVERED_TAIL_PAGE = 8

/** Reads only the changed workflow's advancing control, output, and parent-call evidence. */
export async function completionCandidate(
  context: ChildReconciliationReadContext,
  parent: ReplayedSession,
  childSessionId: string,
  child: WorkflowRunRecord,
  measurement: { workflowAggregateReads: number },
  prefetchedTool?: ToolExecutionEntry,
): Promise<CompletionCandidate | NonterminalCandidate | SettledCandidate | DeliveredCandidate | null> {
  const { input } = context
  if (parent.kind !== "chat") return null
  const launch = child.launchedFrom
  if (!launch) return null
  const { toolUseId } = launch
  if (!toolUseId || launch.parentSessionId !== input.parentSessionId) return null
  const tool = prefetchedTool ?? (await readParentTools(context, [toolUseId])).get(toolUseId)
  if (!tool) return null
  const adoption = tool.runtimeOrigin?.operation.kind === "adoption"
    && tool.runtimeOrigin.operation.workflowSessionId === childSessionId
    && tool.runtimeOrigin.parentConversationId === parent.conversationId
  if (!adoption && (launch.workflowDefinitionId !== child.workflowDefinitionId || launch.description === undefined
    || !eligibleTool(tool, child.workflowDefinitionId, launch.description))) return null
  const reader = input.projectionReader
  const label = workflowNotificationLabel(tool.input, child.workflowDefinitionId)
  if (await delivered(context, parent.conversationId, childSessionId, tool)) return { kind: "delivered" }
  measurement.workflowAggregateReads += 1
  // An explicit Resume that passed the Cancel runs the workflow again, so its
  // end corrects the Cancel through the terminal path, as it does a start
  // failure.
  const { stoppedBy } = childCallOf(tool)
  if (stoppedBy) {
    const handoff = await readTerminalHandoff(reader, childSessionId)
    return {
      kind: "settled",
      conversationId: parent.conversationId,
      childSessionId,
      content: workflowStopContent({ label, sessionId: childSessionId, stoppedBy, handoff }),
      ...await settlementOf(context, tool),
    }
  }
  const control = await readWorkflowControl(reader, childSessionId)
  if (control.status !== "completed" && control.status !== "failed") {
    // Start failure settles the call but keeps the workflow resumable. A later
    // terminal run replaces that earlier result through the terminal path.
    if (tool.resultOutcome === "error") {
      return { kind: "settled", conversationId: parent.conversationId, childSessionId, content: workflowStartFailureContent({ label, sessionId: childSessionId }), ...await settlementOf(context, tool) }
    }
    return { kind: "nonterminal", toolUseId }
  }
  const queue = await createReplayingWorkflowView(reader, childSessionId).read()
  const terminal = terminalWorkflow(control, queue)
  if (!terminal || !queue) return null
  const evidence = await readAdvancingCompletionEvidence(reader, childSessionId, control, queue)
  const recordedResult = await readRecordedResult(context, tool)
  return {
    kind: "terminal",
    conversationId: parent.conversationId,
    childSessionId,
    description: launch.description ?? child.label,
    notificationLabel: label,
    workflowDefinitionId: child.workflowDefinitionId,
    tool,
    terminal,
    unchangedSinceResult: tool.resultOutcome === "ok" && recordedResult !== undefined
      && recordedResult.id === tool.resultEventId && evidence.executionPosition <= recordedResult.position,
    results: evidence.results,
    handoff: evidence.handoff,
    failedAgents: evidence.failedAgents,
    resumable: evidence.resumable,
    reason: terminal.status === "failed" ? evidence.reason : undefined,
  }
}

async function settlementOf(context: ChildReconciliationReadContext, tool: ToolExecutionEntry) {
  const result = await readRecordedResult(context, tool)
  if (!result || result.id !== tool.resultEventId || tool.contentSha256 === undefined) throw new Error(`the settled call ${tool.toolUseId} records no matching result`)
  return { revision: result.id, resultPosition: result.position, resultSha256: tool.contentSha256 }
}

/** Whether the full read would find the run terminal, unchanged since its
 *  "ok" result, and its completion committed in the parent, so that it
 *  writes nothing: the state of every settled workflow when its parent
 *  reopens. Bounded reads prove it, so the reopen reads no settled run's
 *  history. Only a terminal run's completion records an "ok" result for its
 *  call, so no run fact after that result means the run is still terminal.
 *  A run that a host runs here takes the full read, which acknowledges its
 *  completion to that host. */
async function delivered(context: ChildReconciliationReadContext, conversationId: string, childSessionId: string, tool: ToolExecutionEntry): Promise<boolean> {
  if (tool.resultOutcome !== "ok" || liveWorkflowControl(context.input.reader, childSessionId)) return false
  const result = await readRecordedResult(context, tool)
  if (!result || result.id !== tool.resultEventId) return false
  const reader = context.input.projectionReader
  const tree = await createConversationTreeProjection(reader, conversationId).replay()
  if (tree.degraded.unreadable) return false
  if (!tree.entriesById[`workflow-completion:${childSessionId}`] && !tree.entriesById[historicalCompletionEntryId(childSessionId)]) return false
  const later = (await reader.readSlice({ aggregateId: `workflow:${childSessionId}`, afterPosition: result.position, limit: DELIVERED_TAIL_PAGE })).facts
  if (later.length === DELIVERED_TAIL_PAGE) return false
  const stored = later.filter((fact): fact is StoredFact => !(fact instanceof CorruptEventRowError))
  return stored.length === later.length && !workflowRunOwner().hasExecutionAfter(stored, result.position)
}

/** The parent's newest result fact of the call, read once a sweep. */
async function readRecordedResult(context: ChildReconciliationReadContext, tool: ToolExecutionEntry): Promise<{ readonly id: string; readonly position: number } | undefined> {
  const { toolUseId } = tool
  const known = context.index.resultPositions.get(toolUseId)
  if (tool.resultEventId === undefined || known?.id === tool.resultEventId) return known
  const reader = context.input.projectionReader
  const [latest] = (await reader.readSlice({
    aggregateId: `session:${context.input.parentSessionId}`,
    types: ["tool.result.recorded", "workflow.tool_result.corrected"],
    toolUseIds: [toolUseId],
    order: "desc",
    limit: 1,
  })).facts
  if (latest instanceof CorruptEventRowError) throw latest
  if (!latest) return known
  const recorded = { id: latest.id, position: latest.position }
  context.index.resultPositions.set(toolUseId, recorded)
  return recorded
}

function eligibleTool(tool: ToolExecutionEntry, workflowDefinitionId: string, description: string): boolean {
  if (tool.status === "validation_failed") return false
  if (!callsRuntimeInvocationTool(tool)) return false
  return workflowCallLaunched(tool.input, { workflowDefinitionId, description })
}
