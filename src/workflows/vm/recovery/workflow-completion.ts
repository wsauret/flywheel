import { PERSON_STOP_INSTRUCTION } from "../../../infra/substrate/runtime-facts/tool-outcome.js"
import type { AsyncEventReadSurface, AsyncEventStateReadSurface, StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { createEventProjection, parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import { isRecord } from "../../../infra/guards/record.js"
import { expandJoinReferences, joinedListNodeId, joinEntryId } from "../../context-bundle/context.js"
import { accumulatedEntry, parseWorkflowContextFact, type HandoffEntry } from "../../context-bundle/context-facts.js"
import { attemptNodeIdOf } from "../../control-facts/graph-types.js"
import { advanceRetryEvidence, NO_RETRY_EVIDENCE, resumesFailedAgentsWith, type FailedAgentRetryEvidence } from "./fact-fold.js"
import { readWorkflowRecovery } from "./recovery-fold.js"
import { itemScopeOf } from "../transitions/list-transitions.js"
import { recoverWorkflowControl } from "./recovery.js"
import { parseWorkflowSessionFact } from "../facts/session-facts.js"
import { workflowAggregateId } from "../../run/run-facts.js"
import type { WorkflowTree, WorkflowTreeAgent, WorkflowTreeNode, WorkflowTreePhase } from "../../../protocol/session/workflow-view-protocol-types.js"
import { roundCount, workflowCoverage, workflowProgress } from "../../../protocol/client/work/workflow/workflow-progress.js"
import { createReplayingWorkflowView } from "./workflow-view.js"
import type { WorkflowView } from "../../view/types.js"
import type { CommittedWorkflowControl } from "../../control-facts/committed-control.js"
import { describeOutputIssues } from "../../output-contract/accept.js"
import { parseHandoffFact, type HandoffIssue } from "../../output-contract/facts.js"
import { reduceHandoffRecord, loadHandoffsFromEvents, type HandoffRecord } from "../../output-contract/projection.js"
import { renderAgentOutput } from "../../output-contract/render.js"

/** The most bytes of item handoff content that the terminal handoff expands
 *  into a post-join artifact for the parent. Reconciliation compares recorded
 *  words with the words that this cap gives, so it does not change. */
const JOIN_EXPANSION_CAP_BYTES = 64 * 1024

interface HandoffSources {
  readonly handoffs: Map<string, HandoffRecord>
  readonly itemAgents: Set<string>
  readonly joins: Map<string, { readonly [key: string]: unknown }>
  latest: { readonly kind: "attempt"; readonly id: string } | { readonly kind: "join"; readonly entry: HandoffEntry } | null
}

interface CompletionSources {
  readonly failures: Map<string, string>
  executionPosition: number
  refusal: string | undefined
  retry: FailedAgentRetryEvidence
}

function handoffSources(reader: AsyncEventReadSurface, sessionId: string) {
  return heldProjection(reader, `terminal-handoff:${sessionId}`, () => createEventProjection<HandoffSources>(reader, {
    aggregateId: workflowAggregateId(sessionId),
    factTypes: ["handoff.written", "handoff.validated", "group.expanded", "context.accumulated"],
    initialState: () => ({ handoffs: new Map(), itemAgents: new Set(), joins: new Map(), latest: null }),
    reduce: (state, event) => {
      if (event.type === "handoff.written" || event.type === "handoff.validated") {
        const fact = parseProjectionFact(event, parseHandoffFact)
        const record = reduceHandoffRecord(state.handoffs.get(fact.payload.attemptId), fact)
        state.handoffs.set(record.attemptId, record)
        if (fact.type === "handoff.written" && !state.itemAgents.has(attemptNodeIdOf(record.attemptId) ?? "") && record.content !== undefined) {
          state.latest = { kind: "attempt", id: record.attemptId }
        }
      }
      if (event.type === "group.expanded") {
        for (const id of itemAgentNodeIds([event])) state.itemAgents.add(id)
      }
      const entry = workflowJoinEntry(event)
      if (entry) {
        state.latest = { kind: "join", entry }
        state.joins.set(entry.entryId, entry.handoff)
      }
      return state
    },
  }))
}

function completionSources(reader: AsyncEventReadSurface, sessionId: string) {
  return heldProjection(reader, `workflow-completion:${sessionId}`, () => createEventProjection<CompletionSources>(reader, {
    aggregateId: workflowAggregateId(sessionId),
    initialState: () => ({ failures: new Map(), executionPosition: 0, refusal: undefined, retry: NO_RETRY_EVIDENCE }),
    reduce: (state, event) => {
      if (event.type === "attempt.failed") {
        const fact = parseProjectionFact(event, parseWorkflowSessionFact)
        if (fact.type === "attempt.failed") {
          state.failures.delete(fact.payload.attemptId)
          state.failures.set(fact.payload.attemptId, fact.payload.reason)
        }
      }
      if (event.type === "workflow.control.recovered") { state.refusal = undefined; state.retry = NO_RETRY_EVIDENCE }
      if (event.type === "attempt.insertion_rejected") {
        const fact = parseProjectionFact(event, parseWorkflowSessionFact)
        if (fact.type === "attempt.insertion_rejected") state.refusal = fact.payload.reason
      }
      if (isWorkflowExecutionFact(event)) state.executionPosition = event.position
      state.retry = advanceRetryEvidence(state.retry, event)
      return state
    },
  }))
}

function projectedTerminalHandoff(state: HandoffSources): TerminalHandoff | null {
  if (state.latest === null) return null
  if (state.latest.kind === "attempt") return state.handoffs.get(state.latest.id) ?? null
  const { entry } = state.latest
  const expanded = expandJoinReferences(entry.handoff, (attemptId) =>
    state.itemAgents.has(attemptNodeIdOf(attemptId) ?? "") ? state.handoffs.get(attemptId)?.content : undefined, JOIN_EXPANSION_CAP_BYTES)
  return {
    attemptId: entry.entryId, agentName: entry.agentName, definitionId: entry.definitionId,
    workflowDefinitionId: entry.workflowDefinitionId, content: expanded.value, validationIssues: [],
    unexpandedReferences: expanded.unexpanded,
  }
}

/** A run's registration, which a conversion migration can also write after the
 *  run ended, executes nothing; every other workflow fact counts as execution. */
export function isWorkflowExecutionFact(fact: Pick<StoredFact, "type">): boolean {
  return fact.type !== "workflow.run.registered"
}

/** A terminal result is available only when the queue and committed control
 * describe the same executions and conversations. Returns null during publication gaps. */
export function terminalWorkflow(control: CommittedWorkflowControl, queue: WorkflowView | null) {
  if (!queue || (control.status !== "completed" && control.status !== "failed")) return null
  if (queue.status !== control.status || queue.attempts.length !== control.attempts.length) return null
  const identitiesMatch = queue.attempts.every((row, index) => {
    const attempt = control.attempts[index]
    return attempt !== undefined && row.id === attempt.id && (row.lastConversationId ?? null) === attempt.conversationId
  })
  if (!identitiesMatch) return null
  const progress = workflowProgress({ attempts: [], tree: queue.tree })
  return {
    status: control.status,
    completedAgents: progress.done,
    totalAgents: progress.total,
    aggregateSeq: control.aggregateSeq,
    tree: queue.tree,
  }
}

/** The ids of the agent nodes that the workflow's list expansions added:
 *  the agents that an item owns, which version 3 of `group.expanded`
 *  records and versions 1 and 2 record under the retired `branch` owner. */
function itemAgentNodeIds(events: readonly StoredFact[]): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const event of events) {
    if (event.type !== "group.expanded") continue
    const fact = parseProjectionFact(event, parseWorkflowSessionFact)
    if (fact.type !== "group.expanded") continue
    for (const change of fact.payload.changes) {
      if (change.kind !== "add_node") continue
      const owner = change.node.ownership._tag
      if (owner === "item" || owner === "branch") ids.add(change.node.id)
    }
  }
  return ids
}

/** An agent that failed for good, as the parent's completion result names it. */
export interface FailedAgent {
  readonly name: string
  readonly reason: string
}

/** Each agent that is failed now, in the order it last failed, with the
 *  reason of that failure. An agent of an item is named with its item key
 *  (`failedAgentName`). An agent that a Resume ran again and that then
 *  finished is not failed any more (`attempts` holds the status of each
 *  agent now). An agent fails for good only from encoding 8, so the result
 *  of a run that an earlier build finished states no failed agent, as it did
 *  then. */
export function failedAgents(events: readonly StoredFact[], attempts: readonly { readonly id: string; readonly name: string; readonly status: string }[]): readonly FailedAgent[] {
  const recovered = recoverWorkflowControl(events)
  const control = recovered.executable ? recovered.control : null
  const superseded = supersededAttempts(control)
  const failed = new Map(attempts.filter(({ id, status }) => status === "failed" && !superseded.has(id)).map(({ id, name }) => [id, name]))
  const latest = new Map<string, FailedAgent>()
  for (const event of events) {
    if (event.type !== "attempt.failed") continue
    const fact = parseProjectionFact(event, parseWorkflowSessionFact)
    if (fact.type !== "attempt.failed") continue
    const name = failed.get(fact.payload.attemptId)
    if (name === undefined) continue
    latest.delete(fact.payload.attemptId)
    latest.set(fact.payload.attemptId, { name: failedAgentName(control, fact.payload.attemptId, name), reason: fact.payload.reason })
  }
  return [...latest.values()]
}

/** The attempts that a continuation replaced, which are not failed now. */
function supersededAttempts(control: CommittedWorkflowControl | null): ReadonlySet<string> {
  return new Set((control?.attempts ?? []).flatMap((attempt) => attempt.provenance._tag === "continuation" && attempt.parentAttemptId !== null ? [attempt.parentAttemptId] : []))
}

/** The name of a failed agent as a completion states it: an agent of an
 *  item also names its item key, such as `Review, item a.ts`. */
function failedAgentName(control: CommittedWorkflowControl | null, attemptId: string, name: string): string {
  const attempt = control?.attempts.find(({ id }) => id === attemptId)
  const item = control === null || attempt === undefined ? null : itemScopeOf(control, attempt)
  return item === null ? name : `${name}, item ${item.key}`
}

/** The terminal handoff of a workflow. A post-join artifact expands the
 *  item handoffs it references, up to {@link JOIN_EXPANSION_CAP_BYTES}.
 *  `unexpandedReferences` names, in item order, each item handoff that stayed
 *  a reference because its content did not fit. It is absent for any other
 *  handoff. */
export interface TerminalHandoff extends HandoffRecord {
  readonly unexpandedReferences?: readonly string[]
}

/** The last workflow-scope handoff of a workflow, or null before any agent
 *  handed off. It is the latest of the handoffs that agents outside a list
 *  wrote and the post-join artifacts of settled lists. An item handoff is
 *  evidence local to its list, so it is never the result. For a completed
 *  workflow it is the result of the terminal agent; for a failed one it can
 *  be a blocked result or successful work whose continuation was refused. A
 *  post-join artifact expands its references through the expansion that
 *  the context bundle uses, with the item handoff records as the content. */
export function terminalHandoff(events: readonly StoredFact[]): TerminalHandoff | null {
  // A failed agent of an item writes its handoff with no context entry, so
  // the item agent nodes that expansion recorded, not the context scope,
  // find every item handoff.
  const itemAgents = itemAgentNodeIds(events)
  const itemLocal = (attemptId: string): boolean => itemAgents.has(attemptNodeIdOf(attemptId) ?? "")
  const records = new Map(loadHandoffsFromEvents(events).map((record) => [record.attemptId, record]))
  let latest: TerminalHandoff | null = null
  for (const event of events) {
    if (event.type === "handoff.written") {
      const { attemptId } = parseProjectionFact(event, parseHandoffFact).payload
      const record = itemLocal(attemptId) ? undefined : records.get(attemptId)
      if (record?.content !== undefined) latest = record
    }
    const entry = workflowJoinEntry(event)
    if (entry !== null) {
      const expanded = expandJoinReferences(entry.handoff, (attemptId) => itemLocal(attemptId) ? records.get(attemptId)?.content : undefined, JOIN_EXPANSION_CAP_BYTES)
      latest = {
        attemptId: entry.entryId,
        agentName: entry.agentName,
        definitionId: entry.definitionId,
        workflowDefinitionId: entry.workflowDefinitionId,
        content: expanded.value,
        validationIssues: [],
        unexpandedReferences: expanded.unexpanded,
      }
    }
  }
  return latest
}

/** The workflow-scope join entry that a stored fact records, or null for
 *  any other fact. */
function workflowJoinEntry(event: StoredFact): HandoffEntry | null {
  if (event.type !== "context.accumulated") return null
  const fact = parseProjectionFact(event, parseWorkflowContextFact)
  if (fact.type !== "context.accumulated") return null
  const { entry, scope } = accumulatedEntry(fact)
  return scope === null && joinedListNodeId(entry.entryId) !== null ? entry : null
}

/** The last workflow-scope handoff of workflow `sessionId` (refer to
 *  {@link terminalHandoff}). */
export async function readTerminalHandoff(reader: AsyncEventReadSurface, sessionId: string): Promise<TerminalHandoff | null> {
  return projectedTerminalHandoff(await handoffSources(reader, sessionId).replay())
}

/** Reads advancing completion sources after control and queue agree on a
 *  terminal revision. `control` is null for a history whose control does
 *  not replay. */
export async function readAdvancingCompletionEvidence(reader: AsyncEventStateReadSurface, sessionId: string, control: CommittedWorkflowControl | null, queue: WorkflowView) {
  const [sources, outputs] = await Promise.all([completionSources(reader, sessionId).replay(), handoffSources(reader, sessionId).replay()])
  const superseded = supersededAttempts(control)
  const failed = new Map(queue.attempts.filter(({ id, status }) => status === "failed" && !superseded.has(id)).map(({ id, name }) => [id, name]))
  return {
    executionPosition: sources.executionPosition,
    handoff: projectedTerminalHandoff(outputs),
    results: treeResults(queue.tree, { handoffs: outputs.handoffs, failures: sources.failures }, outputs.joins),
    failedAgents: [...sources.failures].flatMap(([id, reason]) => {
      const name = failed.get(id)
      return name === undefined ? [] : [{ name: failedAgentName(control, id, name), reason }]
    }),
    reason: sources.refusal,
    resumable: control !== null && resumesFailedAgentsWith(sources.retry, control),
  }
}

/** One agent's result as the parent's completion lists it. */
export interface AgentResult {
  /** The agent's record id with its place, such as `review, item a` or
   *  `review, round 2`, or `join of <phase>` for the output of a join, named
   *  by the id of the last phase of the stream that it folds. An agent that
   *  never had an attempt is named by its display name. */
  readonly label: string
  readonly status: "completed" | "failed" | "skipped" | "not run"
  readonly reason?: string
  /** The handoff as the agent wrote it, or the join's output. */
  readonly content?: { readonly [key: string]: unknown }
  /** The problems that remain in a completed agent's handoff that the
   *  runtime delivered after the agent's handoff correction ran out. */
  readonly issues?: readonly HandoffIssue[]
}

/** The reason of the latest failure of each attempt. */
function failureReasons(events: readonly StoredFact[]): ReadonlyMap<string, string> {
  const reasons = new Map<string, string>()
  for (const event of events) {
    if (event.type !== "attempt.failed") continue
    const fact = parseProjectionFact(event, parseWorkflowSessionFact)
    if (fact.type === "attempt.failed") reasons.set(fact.payload.attemptId, fact.payload.reason)
  }
  return reasons
}

/** The latest output of each settled join, keyed by its entry id, with
 *  its item handoffs left as references: the completion lists the handoff
 *  of each item on its own. */
function joinOutputs(events: readonly StoredFact[]): ReadonlyMap<string, { readonly [key: string]: unknown }> {
  const outputs = new Map<string, { readonly [key: string]: unknown }>()
  for (const event of events) {
    const entry = workflowJoinEntry(event)
    if (entry) outputs.set(entry.entryId, entry.handoff)
  }
  return outputs
}

interface ResultSources {
  readonly handoffs: ReadonlyMap<string, HandoffRecord>
  readonly failures: ReadonlyMap<string, string>
}

/** The result of one attempt, from its execution status and logical-node evidence. */
function attemptResult(label: string, status: string, attemptId: string | undefined, sources: ResultSources, nodeReason?: string): AgentResult {
  switch (status) {
    case "completed": {
      const record = attemptId === undefined ? undefined : sources.handoffs.get(attemptId)
      const content = record?.content
      const issues = record?.validationStatus === "failed" ? record.validationIssues : undefined
      return { label, status: "completed", ...(content ? { content } : {}), ...(issues ? { issues } : {}) }
    }
    case "failed": {
      const reason = nodeReason ?? (attemptId === undefined ? undefined : sources.failures.get(attemptId))
      return { label, status: "failed", ...(reason ? { reason } : {}) }
    }
    case "skipped": return { label, status: "skipped", ...(nodeReason ? { reason: nodeReason } : {}) }
    default: return { label, status: "not run" }
  }
}

/** Where an agent stands in its phase: the key of its item, and the round
 *  of its phase in a repeat. */
function placeOf(agent: WorkflowTreeAgent, nodes: ReadonlyMap<string, WorkflowTreeNode>): string | undefined {
  const phase = agent.parentId === null ? undefined : nodes.get(agent.parentId)
  const round = phase?.kind === "phase" && phase.round !== undefined ? `round ${phase.round.number}` : undefined
  const parts = [...(agent.item === undefined ? [] : [`item ${agent.item.key}`]), ...(round === undefined ? [] : [round])]
  return parts.length === 0 ? undefined : parts.join(", ")
}

/** Each agent and settled join in graph order, including named phases. */
function treeResults(tree: WorkflowTree, sources: ResultSources, joins: ReadonlyMap<string, { readonly [key: string]: unknown }>): AgentResult[] {
  const nodes = new Map(tree.nodes.map((node) => [node.id, node]))
  const agents = tree.nodes.filter((node): node is WorkflowTreeAgent => node.kind === "agent")
  // A history agent names the control node that ran it, and the follow-ups
  // of one node in a run before phases each sit in a phase of their own.
  const repetitions = Map.groupBy(agents.filter(({ item }) => item === undefined), (agent) => JSON.stringify([agent.nodeId ?? agent.parentId, agent.definitionId]))
  const labels = new Map<string, string>()
  for (const repeated of repetitions.values()) {
    for (const [index, agent] of repeated.entries()) labels.set(agent.id, repeated.length > 1 ? `${agent.definitionId}, iteration ${index + 1}` : agent.definitionId)
  }
  return resultOrder(tree).map((node): AgentResult => {
    if (node.kind === "phase") {
      const content = joins.get(joinId(node))
      return { label: `join of ${node.phaseId}`, status: "completed", ...(content ? { content } : {}) }
    }
    const place = placeOf(node, nodes)
    const label = labels.get(node.id) ?? node.definitionId
    return attemptResult(place ? `${label}, ${place}` : label, node.disposition, node.currentAttemptId, sources, node.reason)
  })
}

/** Each agent's result in preorder, with the output of each join after the
 *  agents of its items. A missing workflow view has no agent results. A
 *  historical view must cross the view reader first. */
export function agentResults(events: readonly StoredFact[], queue: Pick<WorkflowView, "tree"> | null | undefined): readonly AgentResult[] {
  if (!queue) return []
  const sources: ResultSources = {
    handoffs: new Map(loadHandoffsFromEvents(events).map((record) => [record.attemptId, record])),
    failures: failureReasons(events),
  }
  return treeResults(queue.tree, sources, joinOutputs(events))
}

/** What the parent's completion result states of workflow `sessionId`
 *  beside its verdict: each agent's result, the terminal handoff that a
 *  completion recorded before it listed every agent, the agents that failed,
 *  whether a Resume runs them again, and the operational tree, whose joins carry
 *  each survey's coverage. It reads the held recovery, queue, and completion
 *  sources that advanced with each commit of the run, as reconciliation
 *  does, so the live result and its durable record state the same words,
 *  and the read never replays the run's transitions. A history whose
 *  control does not replay names no superseded agent and resumes none. */
export async function readWorkflowCompletionEvidence(reader: AsyncEventStateReadSurface, sessionId: string): Promise<Pick<WorkflowCompletionInput, "handoff" | "results" | "tree" | "failedAgents" | "resumable">> {
  const [{ plan }, queue] = await Promise.all([readWorkflowRecovery(reader, sessionId), createReplayingWorkflowView(reader, sessionId).read()])
  if (!queue) throw new Error(`Workflow ${sessionId} has no loaded queue for completion`)
  const evidence = await readAdvancingCompletionEvidence(reader, sessionId, plan.executable ? plan.control : null, queue)
  return { handoff: evidence.handoff, results: evidence.results, tree: queue.tree, failedAgents: evidence.failedAgents, resumable: evidence.resumable }
}

/** One terminal handoff as the parent reads it. A post-join artifact lists
 *  the item handoffs that stayed references after its JSON, so the parent
 *  knows which results it must read from the workflow. The words are
 *  stored: reconciliation compares a recorded Stop notification with them,
 *  and delivers the Stop again when they differ, so they keep the spelling
 *  that earlier builds recorded. */
function handoffBlock(handoff: TerminalHandoff): string {
  const block = `step "${handoff.agentName}":\n${JSON.stringify(handoff.content, null, 2)}` // stored notification text
  const references = handoff.unexpandedReferences ?? []
  return references.length === 0
    ? block
    : `${block}\n\nThese branch handoffs stay references because their content did not fit the expansion cap. Read them in the workflow: ${references.join(", ")}`
}

export interface WorkflowCompletionInput {
  readonly status: "completed" | "failed"
  readonly label: string
  readonly sessionId: string
  readonly reason?: string
  /** Each agent's result in graph order ({@link agentResults}). */
  readonly results: readonly AgentResult[]
  /** The terminal handoff, which only {@link terminalOnlyCompletionContent}
   *  states. */
  readonly handoff: TerminalHandoff | null
  /** The loaded workflow's canonical operational tree. */
  readonly tree: WorkflowTree
  /** Each agent that failed for good ({@link failedAgents}). */
  readonly failedAgents: readonly FailedAgent[]
  /** Whether a Resume runs the failed agents again (`resumesFailedAgents`). */
  readonly resumable: boolean
}

/** The most bytes that the agent results of one completion take. The
 *  results share it from the end of the graph backward, because a later
 *  agent reads and condenses the earlier ones: the final report survives a
 *  run whose item results alone would fill the limit. The content names each result
 *  that did not fit and how to read it. */
const COMPLETION_AGENT_RESULTS_CAP_BYTES = 65_536

/** One agent result as the parent reads it: a heading with its label and
 *  status, then its handoff as a later agent reads it, whose commands run
 *  are the checks that the agent recorded, with their exit codes. */
function agentResultBlock(result: AgentResult, json: "pretty" | "compact"): string {
  const reason = result.reason ? ` (${result.reason})` : ""
  switch (result.status) {
    case "completed": {
      // A handoff delivered after its correction ran out is the agent's
      // work, so it reads as completed, with the problems that remain.
      const contract = result.issues === undefined
        ? ""
        : `, handoff did not pass its contract\n\nProblems that remain:\n${describeOutputIssues(result.issues).map((issue) => `- ${issue}`).join("\n")}`
      return result.content
        ? `## ${result.label}: completed${contract}\n\n${renderAgentOutput(result.content, {}, json)}`
        : `## ${result.label}: completed, with no recorded handoff`
    }
    case "failed": return `## ${result.label}: failed${reason}`
    case "skipped": return `## ${result.label}: skipped${reason}`
    case "not run": return `## ${result.label}: did not run`
  }
}

interface ResultRow {
  readonly index: number
  readonly result: AgentResult
  readonly node: WorkflowTreeAgent | WorkflowTreePhase | undefined
}

/** The same order for reading results and naming the facts behind them. A
 *  pending join may still have a previous run's entry under the same id. */
function resultOrder(tree: WorkflowTree): (WorkflowTreeAgent | WorkflowTreePhase)[] {
  const agents = Map.groupBy(tree.nodes.filter((node) => node.kind === "agent"), (agent) => agent.parentId)
  const order: (WorkflowTreeAgent | WorkflowTreePhase)[] = []
  for (const phase of tree.nodes) {
    if (phase.kind !== "phase") continue
    order.push(...agents.get(phase.id) ?? [])
    if (phase.join?.state === "settled") order.push(phase)
  }
  return order
}

function joinId(phase: WorkflowTreePhase): string {
  return joinEntryId(phase.list?.id ?? phase.id)
}

/** A selecting reducer copies an object and adds only its branch. Reference
 *  a run of these copies only when each row has exactly one readable source
 *  in the same phase. Checks have a special rendering, not JSON rows. */
function keptReferences(join: AgentResult, sources: readonly ResultRow[]) {
  const kept = join.content?.kept
  if (!Array.isArray(kept) || kept.length === 0) return undefined
  interface Range { source: ResultRow; branch: string; field: string; first: number; last: number }
  const rows = new Map<string, Range | null>()
  for (const source of sources) {
    const { result, node } = source
    if (node?.kind !== "agent" || result.status !== "completed" || result.issues) continue
    const branch = node.item?.key ?? node.definitionId
    for (const [field, items] of Object.entries(result.content ?? {})) {
      if (field === "commands_run" || !Array.isArray(items)) continue
      for (const [index, item] of items.entries()) {
        if (!isRecord(item) || Object.hasOwn(item, "branch")) continue
        const key = JSON.stringify({ ...item, branch })
        rows.set(key, rows.has(key) ? null : { source, branch, field, first: index + 1, last: index + 1 })
      }
    }
  }
  const ranges: Range[] = []
  for (const item of kept) {
    const row = rows.get(JSON.stringify(item))
    if (!row) return undefined
    const prior = ranges.at(-1)
    if (prior && prior.source === row.source && prior.field === row.field && prior.last + 1 === row.first) prior.last++
    else ranges.push({ ...row })
  }
  const references = ["Use these exact rows in order, counting from 1. Add the branch to each row.",
    ...ranges.map(({ branch, source, field, first, last }) => `Branch ${JSON.stringify(branch)}: ${JSON.stringify(source.result.label)}, field ${JSON.stringify(field)}, rows ${first} to ${last}.`)]
  const block = agentResultBlock({ ...join, content: { ...join.content, kept: references } }, "compact")
  return { block, sources: ranges.map(({ source }) => source.index) }
}

/** Reserve the rows already visible before spending the savings, latest
 *  first. A smaller late row can otherwise displace an earlier one. */
function fitResults(blocks: readonly (string | undefined)[], reserved: ReadonlySet<number> = new Set()): Set<number> {
  const shown = new Set(reserved)
  let left = COMPLETION_AGENT_RESULTS_CAP_BYTES
  for (const index of reserved) left -= Buffer.byteLength(blocks[index] ?? "")
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]
    if (block === undefined || shown.has(index)) continue
    const bytes = Buffer.byteLength(block)
    if (bytes > left) continue
    shown.add(index)
    left -= bytes
  }
  return shown
}

/** Both forms share one graph walk and the prior admission decision. The
 *  historical text is also a delivery identity, including its omissions. */
function agentResultsSections({ sessionId, results, tree }: WorkflowCompletionInput) {
  const nodes = resultOrder(tree)
  const rows = results.map((result, index) => ({ result, index, node: nodes[index] }))
  const previous = rows.map(({ result, node }) => node?.kind === "phase" && (node.form === "parallel" || !result.content)
    ? undefined : agentResultBlock(result, "pretty"))
  const original = fitResults(previous)
  const inline = results.map((result) => agentResultBlock(result, "compact"))
  const visible = fitResults(inline, original)
  const labels = Map.groupBy(rows, ({ result }) => result.label)
  const sources = Map.groupBy(rows.filter(({ result, node }) => node?.kind === "agent" && labels.get(result.label)?.length === 1), ({ node }) => node?.parentId)
  const blocks = inline.slice()
  const references = new Map<number, number[]>()
  for (const [index, { result, node }] of rows.entries()) {
    if (node?.kind !== "phase" || node.join?.selection?.verb !== "kept") continue
    const reduced = keptReferences(result, sources.get(node.id) ?? [])
    if (!reduced || Buffer.byteLength(reduced.block) >= Buffer.byteLength(inline[index] ?? "")) continue
    blocks[index] = reduced.block
    references.set(index, reduced.sources)
  }
  // A shorter join can make room for its own sources. If any trial reference
  // dangles, keep only those whose sources fit even without the savings.
  let shown = fitResults(blocks, visible)
  if (references.entries().some(([index, ids]) => shown.has(index) && ids.some((id) => !shown.has(id)))) {
    for (const [index, ids] of references) {
      // SAFETY: Both arrays use the same result order. Only a shorter replacement records an index.
      if (ids.some((id) => !visible.has(id))) blocks[index] = inline[index]!
    }
    shown = fitResults(blocks, visible)
  }
  function section(texts: readonly (string | undefined)[], selected: ReadonlySet<number>, historical: boolean): string {
    const parts: string[] = []
    const omitted: string[] = []
    let needsTree = false
    for (const [index, { result, node }] of rows.entries()) {
      const block = texts[index]
      if (block === undefined) continue
      if (selected.has(index)) parts.push(block)
      else if (historical) omitted.push(result.label)
      else {
        const id = node?.kind === "phase" ? joinId(node) : node?.currentAttemptId ?? node?.id
        const status = result.status !== "completed" ? result.status
          : result.issues ? "handoff did not pass its contract" : !result.content ? "no recorded handoff" : undefined
        const detail = [id, status].filter(Boolean).join(", ")
        omitted.push(detail ? `${result.label} (${detail})` : result.label)
        if (!result.content) needsTree = true
      }
    }
    if (omitted.length > 0) {
      const command = `flywheel events search --session ${sessionId} --type handoff.written`
      const discovery = historical
        ? `Read each handoff with \`${command} --json\`, which names the agent of each one.`
        : `Read the latest matching records with \`${command} --type handoff.validated${needsTree ? " --type queue.tree --type attempt.failed" : ""} --type context.accumulated -n 0 --json\`.`
      parts.push(`These agent results did not fit the ${COMPLETION_AGENT_RESULTS_CAP_BYTES}-byte limit of this message: ${omitted.join("; ")}. ${discovery}`)
    }
    return parts.length === 0 ? "" : `\n\nAgent results, in the order of the workflow:\n\n${parts.join("\n\n")}`
  }
  return { current: section(blocks, shown, false), previous: section(previous, original, true) }
}

function completionHead(input: WorkflowCompletionInput, review: string, earlierTerms = false): string {
  const reason = input.reason ? ` Reason: ${input.reason}.` : ""
  const progress = workflowProgress({ attempts: [], tree: input.tree })
  const coverage = workflowCoverage(progress)
  const survey = coverage.length > 0 ? ` The survey reports ${coverage.join("; ")}.` : ""
  const loops = progress.loops.map(({ label, state }) => state.outcome === "bound"
    ? ` The loop "${label}" stopped at its bound of ${roundCount(state.maxIterations)} without a dry evaluation.`
    : state.outcome === "stuck"
      ? ` The loop "${label}" stopped as stuck in round ${state.iteration}: its last evaluation found the same work as the one before.`
      : "").join("")
  const failed = input.failedAgents.length === 0
    ? ""
    : ` ${input.failedAgents.length} ${input.failedAgents.length === 1 ? "agent" : "agents"} failed: ${input.failedAgents.map((agent) => `"${agent.name}" (${agent.reason})`).join("; ")}.`
  const resume = input.resumable
    ? ` A Resume runs the failed agents and the agents that wait on them again, and every finished agent that does not read a failed agent's output keeps its result: use process action "resume" with process_id "${input.sessionId}".`
    : ""
  const owner = earlierTerms ? "session" : "workflow"
  const work = earlierTerms ? "steps" : "agents" // stored notification text
  return `Workflow ${input.status}: "${input.label}" (${owner} ${input.sessionId}). ${progress.done}/${progress.total} ${work} finished.${failed}${resume}${reason}${survey}${loops} ${review}`
}

/** The result content a parent agent receives when a workflow it launched
 *  settles: the terminal verdict, each agent that failed and why, whether a
 *  Resume runs those agents again, the coverage that each survey's join
 *  reports, each bound or stuck loop stop, and each agent's result in graph order, as a subagent's
 *  completion carries its handoff (ARCH-WORKFLOWS-035, PI-AGENT-117, PI-AGENT-103). Each result carries the checks
 *  that its agent recorded, so the parent sees what the run already checked
 *  and decides what it verifies itself. Incomplete coverage and loop stops
 *  do not change the workflow's terminal status. The notification's words
 *  tell the parent that a completed run's results are partial. The live notification and the durable
 *  parent-conversation entry both render through this one function so the
 *  two deliveries never disagree. */
export function workflowCompletionContent(input: WorkflowCompletionInput): string {
  return workflowCompletionContents(input).current
}

/** Current delivery and the exact all-agent wording that older builds stored. */
export function workflowCompletionContents(input: WorkflowCompletionInput) {
  const head = completionHead(input, "Review the agent results and continue the original request.")
  const sections = agentResultsSections(input)
  return {
    current: head + sections.current,
    previous: head + sections.previous,
    get earlier() {
      return completionHead(input, "Review the step results and continue the original request.", true) // stored notification text
        + sections.previous.replace(/^\n\nAgent results,/u, "\n\nStep results,") // stored notification text
    },
  }
}

/** The completion content that builds before 2026-10-11 recorded: the
 *  terminal handoff only. A parent's recorded result is history, so the
 *  parent's reconciliation reads a result in these words as current for an
 *  unchanged run, and never corrects it or delivers the completion again.
 *  It stays while a store can hold a result in these words, which is for as
 *  long as Flywheel reads those stores. */
export function terminalOnlyCompletionContent(input: WorkflowCompletionInput, earlierTerms = false): string {
  const head = completionHead(input, "Review the terminal result and continue the original request.", earlierTerms)
  if (!input.handoff?.content) return head
  return `${head}\n\nTerminal handoff from ${handoffBlock(input.handoff)}`
}

/** What the parent's model reads when its workflow tool call ends by
 *  Cancel: who canceled the run, that it is final (PI-INTERACTION-115), and
 *  the last handoff an agent wrote before the Cancel. That handoff is work
 *  the run finished, so the parent does not redo it; the words frame it as a
 *  record, never as a request to continue. The same words are the durable
 *  tool result and the notification that reaches the waiting parent. A
 *  result recorded before 2026-12-08 keeps its earlier words, because
 *  reconciliation never rewrites a delivered Cancel. */
export function workflowStopContent(input: {
  readonly label: string
  readonly sessionId: string
  readonly stoppedBy: "person" | "agent"
  readonly handoff: TerminalHandoff | null
}): string {
  const by = input.stoppedBy === "person"
    ? "The user canceled it before it finished. It is final and cannot resume. Do not redo its work unless the user asks."
    : "You canceled it before it finished. It is final and cannot resume. If any of its work is still needed, start new work for it."
  const head = `Workflow canceled: "${input.label}" (workflow ${input.sessionId}). ${by}`
  return input.handoff?.content
    ? `${head}\n\nThe last handoff before the Cancel, a record of finished work and not a request to continue, is from ${handoffBlock(input.handoff)}`
    : head
}

/** The words that builds before 2026-12-08 recorded for a workflow's
 *  Cancel, when a Cancel did not yet make the run final. A recorded result
 *  in these words is history: reconciliation keeps it and announces nothing
 *  again (`workflowStopContents`). */
function workflowStopContentBefore20261208(input: Parameters<typeof workflowStopContent>[0]): string {
  const head = `Workflow stopped: "${input.label}" (workflow ${input.sessionId}).`
  const evidence = input.handoff?.content
    ? `\n\nThe last handoff before the Stop, a record of finished work and not a request to continue, is from ${handoffBlock(input.handoff)}\n\n`
    : " "
  return input.stoppedBy === "person"
    ? `${head} The user stopped it before it finished; it will not resume.${evidence}${PERSON_STOP_INSTRUCTION}`
    : `${head} You canceled it before it finished; it will not resume.${evidence.trimEnd()}`
}

/** Every wording of one Cancel's result, current first, so a reader matches
 *  the recorded result against each. */
export function workflowStopContents(input: Parameters<typeof workflowStopContent>[0]): readonly string[] {
  return [workflowStopContent(input), workflowStopContentBefore20261208(input)]
}

/** Why a canceled workflow takes no Resume, Restart, or message. */
export function workflowCanceledText(by: "person" | "agent"): string {
  return `This workflow was canceled${by === "agent" ? " by its parent agent" : ""} and is final. Continue in the parent chat or launch a new workflow.`
}

/** What the parent's model reads when its workflow tool call ends because the
 *  published run could not start. The same words are the durable tool result
 *  and the notification that reaches the waiting parent. The run stays
 *  paused, so the words do not say it will never run. Reconciliation retains
 *  earlier terminology when its bytes match the recorded result. */
export function workflowStartFailureContent(input: { readonly label: string; readonly sessionId: string }): string {
  return `Workflow failed to start: "${input.label}" (workflow ${input.sessionId}). Its runtime stopped before the first step. The workflow is paused, and the user can resume it from its workflow card.`
}
