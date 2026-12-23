import { HashMap, HashSet, Option } from "effect"
import { createEventProjection, parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import type { AsyncEventReadSurface, AsyncEventStateReadSurface, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { createPushFedView } from "../../../../infra/substrate/projection/push-fed-view.js"
import type { WorkflowPlacements } from "../../../module-contract/module-seams.js"
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import { factTypes } from "../../../../infra/substrate/facts/event-registry.js"
import { readRunDefinitionLineage } from "../../../../workflows/run/definition-provenance-projection.js"
import { readWorkflowInputSeed } from "../../../../workflows/context-bundle/context-recovery.js"
import { parseWorkflowRunFact, WorkflowRunFactSchemas, type WorkflowCapabilityBoundary } from "../../../../workflows/run/run-facts.js"
import { nextRunCut, type WorkflowRunCut, type WorkflowRunReader, type WorkflowRunRecord } from "../../../session/metadata/workflow-run-record.js"
import { readWorkflowRecovery } from "../../../../workflows/vm/recovery/recovery-fold.js"
import type { Attempt } from "../../../../workflows/control-facts/graph-types.js"
import { readAttemptStarts, servedAttempts } from "../../../../workflows/vm/host/attempt-conversations.js"

interface RunRegistration {
  /** The position of the registration, which orders the runs as they were registered. */
  readonly position: number
  readonly run: WorkflowRunRecord
  readonly request: string | null
  readonly capabilityBoundary: WorkflowCapabilityBoundary | undefined
  readonly cut: WorkflowRunCut | null
}
/** Keyed with structural sharing, so a fact copies the path to its own run
 *  and never the index of every run. `completed` holds every workflow whose
 *  control completed, also one whose registration follows its completion.
 *  `byParent` holds each parent's runs, and a fact replaces only the map of
 *  the parent whose run it moves, so an unchanged map names an unchanged
 *  parent. */
interface RunIndex {
  readonly runs: HashMap.HashMap<string, RunRegistration>
  readonly completed: HashSet.HashSet<string>
  readonly byParent: HashMap.HashMap<string, HashMap.HashMap<string, ParentRun>>
}

/** A completed workflow is read-only (PI-INTERACTION-022): it takes no turn
 *  again, and only this fact of its control ends it. A paused, aborted, or
 *  failed workflow can resume. */
const WORKFLOW_COMPLETED = "workflow.completed"
const RUN_INDEX_FACT_TYPES = [...factTypes(WorkflowRunFactSchemas), WORKFLOW_COMPLETED]
const RUN_INDEX_FACT_TYPE_SET: ReadonlySet<string> = new Set(RUN_INDEX_FACT_TYPES)

/** The run index of one workflow, or of every workflow without an id. */
function runIndex(reader: AsyncEventReadSurface, workflowId?: string) {
  return heldProjection(reader, `workflow-runs:${workflowId ?? "all"}`, () => createEventProjection(reader, {
    name: "workflow-runs",
    ...(workflowId === undefined ? {} : { aggregateId: `workflow:${workflowId}` }),
    factTypes: RUN_INDEX_FACT_TYPES,
    initialState: emptyRunIndex,
    reduce: reduceRunIndex,
  }))
}

/** One run that a parent session launched, as the index of every run holds it. */
export interface ParentRun {
  readonly workflowId: string
  /** The position of the registration, which orders the runs as they were registered. */
  readonly position: number
  readonly run: WorkflowRunRecord
  readonly cut: WorkflowRunCut | null
  /** Whether the run's control committed `workflow.completed`, which no
   *  later control fact undoes. */
  readonly completed: boolean
}

const NO_PARENT_RUNS: HashMap.HashMap<string, ParentRun> = HashMap.empty()

/** The runs that `parentSessionId` launched, by workflow id, from the one
 *  held index of every run. A reader of many runs of one parent reads them
 *  here: a held fold of each run would evict the others past the family's
 *  bound and fold its aggregate again from its start. The same map answers
 *  until a run fact of this parent's runs folds, so a reader compares it by
 *  identity to learn that none moved. */
export async function readParentRuns(reader: AsyncEventReadSurface, parentSessionId: string): Promise<HashMap.HashMap<string, ParentRun>> {
  return Option.getOrElse(HashMap.get((await runIndex(reader).replay()).byParent, parentSessionId), () => NO_PARENT_RUNS)
}

/** Reads lifetime run facts across every control epoch. No session metadata or workflow/session alias is consulted. */
export function createWorkflowSettingsReader(reader: AsyncEventReadSurface): Omit<WorkflowRunReader, "readRequest" | "readDefinitionLineage" | "readAttempt" | "readMemberAttempt"> {
  async function registration(id: string): Promise<RunRegistration | null> {
    return Option.getOrNull(HashMap.get((await runIndex(reader, id).replay()).runs, id))
  }
  async function registered(include: (workflowId: string, run: WorkflowRunRecord, completed: RunIndex["completed"]) => boolean): Promise<Array<{ workflowId: string, run: WorkflowRunRecord }>> {
    const { runs, completed } = await runIndex(reader).replay()
    return [...runs].filter(([workflowId, { run }]) => include(workflowId, run, completed))
      .sort(([, left], [, right]) => left.position - right.position)
      .map(([workflowId, { run }]) => ({ workflowId, run }))
  }
  return {
    read: async (id) => (await registration(id))?.run ?? null,
    readOpen: async (id) => {
      const index = await runIndex(reader, id).replay()
      return HashSet.has(index.completed, id) ? null : Option.getOrNull(HashMap.get(index.runs, id))?.run ?? null
    },
    readCut: async (id) => (await registration(id))?.cut ?? null,
    readCreationRequest: async (id) => (await registration(id))?.request ?? null,
    readCapabilityBoundary: async (id) => (await registration(id))?.capabilityBoundary,
    listForParent: (parentSessionId) => registered((_id, run) => run.launchedFrom.parentSessionId === parentSessionId),
    list: () => registered(() => true),
    listOpen: () => registered((workflowId, _run, completed) => !HashSet.has(completed, workflowId)),
    changedRuns: (events) => {
      const changed = new Set<string>()
      for (const { type, aggregateId } of events) if (RUN_INDEX_FACT_TYPE_SET.has(type)) changed.add(aggregateId.slice("workflow:".length))
      return changed
    },
  }
}

function emptyRunIndex(): RunIndex {
  return { runs: HashMap.empty(), completed: HashSet.empty(), byParent: HashMap.empty() }
}

function reduceRunIndex(state: RunIndex, event: StoredFact): RunIndex {
  const id = event.aggregateId.slice("workflow:".length)
  const before = Option.getOrUndefined(HashMap.get(state.runs, id))
  return placed(reduceRun(state, event, id), id, before)
}

/** `state` with the parent entry of run `id` matching its registration,
 *  which was `before` until the fact that `state` folded. */
function placed(state: RunIndex, id: string, before: RunRegistration | undefined): RunIndex {
  const registration = Option.getOrUndefined(HashMap.get(state.runs, id))
  const completed = HashSet.has(state.completed, id)
  const from = before?.run.launchedFrom.parentSessionId
  const to = registration?.run.launchedFrom.parentSessionId
  let byParent = state.byParent
  if (from !== undefined && from !== to) byParent = HashMap.modify(byParent, from, (runs) => HashMap.remove(runs, id))
  if (to === undefined || !registration) return byParent === state.byParent ? state : { ...state, byParent }
  const known = Option.getOrUndefined(HashMap.get(byParent, to))
  const held = known && Option.getOrUndefined(HashMap.get(known, id))
  if (held && held.run === registration.run && held.cut === registration.cut && held.completed === completed) return byParent === state.byParent ? state : { ...state, byParent }
  const run: ParentRun = { workflowId: id, position: registration.position, run: registration.run, cut: registration.cut, completed }
  return { ...state, byParent: HashMap.set(byParent, to, HashMap.set(known ?? NO_PARENT_RUNS, id, run)) }
}

function reduceRun(state: RunIndex, event: StoredFact, id: string): RunIndex {
  // Only the type of a completion is read; its payload is empty.
  if (event.type === WORKFLOW_COMPLETED) return { ...state, completed: HashSet.add(state.completed, id) }
  const fact = parseProjectionFact(event, parseWorkflowRunFact)
  const previous = Option.getOrUndefined(HashMap.get(state.runs, id))
  const withRuns = (runs: RunIndex["runs"]): RunIndex => ({ ...state, runs })
  switch (fact.type) {
    case "workflow.run.registered":
      if (previous) throw new Error(`Workflow ${id} has multiple run registrations`)
      return withRuns(HashMap.set(state.runs, id, { position: event.position, run: { ...fact.payload.settings, launchedFrom: fact.payload.launchedFrom }, request: fact.payload.request, capabilityBoundary: fact.payload.capabilityBoundary, cut: null }))
    case "workflow.run.settings.updated":
      if (!previous) throw new Error(`Workflow ${id} settings precede registration`)
      return withRuns(HashMap.set(state.runs, id, { ...previous, run: { ...fact.payload.settings, ...(previous.run.userNamed && fact.payload.labelSource !== "user" ? { label: previous.run.label, shortLabel: previous.run.shortLabel, name: previous.run.name, userNamed: true } : {}), launchedFrom: previous.run.launchedFrom } }))
    case "workflow.run.adopted":
      if (!previous) throw new Error(`Workflow ${id} adoption precedes registration`)
      return withRuns(HashMap.set(state.runs, id, { ...previous, run: { ...previous.run, ...fact.payload } }))
    case "workflow.run.deleted":
      return withRuns(HashMap.remove(state.runs, id))
    case "workflow.run.cut.updated":
      if (!previous) throw new Error(`Workflow ${id} cut precedes registration`)
      return withRuns(HashMap.set(state.runs, id, { ...previous, cut: nextRunCut(previous.cut, fact.payload.cut) }))
  }
}

/** The run facts that place a workflow in the session tree: its registration
 *  names the session that launched it, an adoption moves it under another
 *  session, and a deletion ends it. */
const WORKFLOW_PLACEMENT_FACT_TYPES = ["workflow.run.registered", "workflow.run.adopted", "workflow.run.deleted"] as const

/** Where workflows sit in the session tree, from a held fold of the run
 *  placement facts that `observe` advances. The run settings in that fold
 *  are not current, because only the placement facts reach it. */
export function createWorkflowPlacements(reader: AsyncEventReadSurface): WorkflowPlacements {
  const view = createPushFedView(() => heldProjection(reader, "workflow-placement", () => createEventProjection(reader, {
    name: "workflow-placement",
    factTypes: WORKFLOW_PLACEMENT_FACT_TYPES,
    initialState: emptyRunIndex,
    reduce: reduceRunIndex,
  })))
  return {
    parent: async (workflowId) => Option.getOrUndefined(HashMap.get((await view.read()).runs, workflowId))?.run.launchedFrom.parentSessionId,
    observe: view.observe,
  }
}

/** The attempts of a workflow's committed control, from the held recovery
 *  fold, which validates the whole aggregate once and then advances by the
 *  facts committed after its last read. Every agent's start commits to this
 *  aggregate, and a member's detail, input delivery, and the workflow's
 *  publication read an attempt after each commit: a whole read per commit
 *  made each start cost the history of every start before it. */
async function validatedAttempts(reader: AsyncEventStateReadSurface, id: string): Promise<readonly Attempt[]> {
  const { plan } = await readWorkflowRecovery(reader, id)
  if (!plan.executable) throw new Error(`Workflow ${id} has unreadable control`)
  return plan.control.attempts
}

/** Complete run reads add state-worker recovery reads to the read-only settings projection. */
export function createWorkflowRunReader(reader: AsyncEventStateReadSurface): WorkflowRunReader {
  const settings = createWorkflowSettingsReader(reader)
  return {
    ...settings,
    readRequest: async (id) => await readWorkflowInputSeed(reader, id) ?? await settings.readCreationRequest(id),
    readDefinitionLineage: (id) => readRunDefinitionLineage(reader, id),
    async readAttempt(id, attemptId) {
      return (await validatedAttempts(reader, id)).find((attempt) => attempt.id === attemptId) ?? null
    },
    async readMemberAttempt(id, { attemptId, conversationId }) {
      const [attempts, starts] = await Promise.all([validatedAttempts(reader, id), readAttemptStarts(reader, id)])
      const held = attempts.map((attempt) => attempt.conversationId === null ? { id: attempt.id } : { id: attempt.id, lastConversationId: attempt.conversationId })
      const served = servedAttempts(starts, held).get(conversationId) ?? attemptId
      return attempts.find((attempt) => attempt.id === served) ?? null
    },
  }
}
