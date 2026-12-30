import { randomUUID } from "node:crypto"
import { mkdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { AsyncEventWriter, GuardedEventStoreAppend, StoredFact } from "../../../../src/infra/substrate/store/event-store-types.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { resolveWorkflowAgents, type ResolvedAgent } from "../../../../src/workflows/definitions/agent-resolution.js"
import { hashContent } from "../../../../src/workflows/provenance/definition-hash.js"
import { buildWorkflowCompilationFacts } from "../../../../src/workflows/definitions/definition-provenance-fact-writers.js"
import { readRunDefinitionLineage } from "../../../../src/workflows/run/definition-provenance-projection.js"
import { handoffRecords } from "../../../helpers/handoff-records.js"
import { accumulatorStateFromProjection, createWorkflowContextProjection } from "../../../../src/workflows/context-bundle/context-projection.js"
import { buildContextInputSeededFact } from "../../../../src/workflows/context-bundle/context-facts.js"
import { createWorkflowContextStore, type WorkflowContextStore } from "../../../../src/workflows/context-bundle/context-store.js"
import { createWorkflowViewStore, loadQueueFromEvents, type WorkflowViewStore } from "../../../../src/workflows/vm/recovery/workflow-view.js"
import { queueFactsForState } from "../../../../src/workflows/view/view-diff.js"
import type { WorkflowView } from "../../../../src/workflows/view/types.js"
import { resolveSkillClosure } from "../../../../src/workflows/skills/skill-closure.js"
import type { SkillRegistryRevision } from "../../../../src/workflows/skills/skill-schema.js"
import { testSkill, testSkillRevision } from "../../../helpers/skill-fixtures.js"
import { repoDefinitions } from "../../../helpers/project-definitions.js"
import type { WorkflowDefinition } from "../../../../src/workflows/schema/workflow-schema.js"
import { createWorkflowCommitHost } from "../../../../src/workflows/vm/host/commit-host.js"
import { createWorkflowVmHost } from "../../../../src/workflows/vm/host/host.js"
import type { WorkflowVmHostDeps, WorkflowVmStartMode } from "../../../../src/workflows/vm/host/host-types.js"
import type { WorkflowTransitionResult } from "../../../../src/workflows/vm/control/commands.js"
import { composeWorkflowCompanions } from "../../../../src/workflows/vm/control/companions.js"
import { compileWorkflowControl, launchGuardrailLimits } from "../../../../src/workflows/vm/compile/compile.js"
import { queuedAttempts } from "../../../../src/workflows/vm/graph/structural-admission.js"
import type { WorkflowInputValue } from "../../../../src/workflows/output-contract/compile.js"
import type { CommittedWorkflowControl } from "../../../../src/workflows/control-facts/committed-control.js"
import type { WorkflowMachineState } from "../../../../src/workflows/vm/control/control-types.js"
import type { WorkflowEvent } from "../../../../src/workflows/control-facts/events.js"
import { replayWorkflowControl } from "../../../../src/workflows/vm/recovery/fact-fold.js"
import { continueWorkflowReplay } from "../../../../src/workflows/vm/host/replay.js"
import { recoverWorkflowControl } from "../../../../src/workflows/vm/recovery/recovery.js"
import { flattenWorkflowView } from "../../../../src/workflows/vm/view/view-flatten.js"
import { buildWorkflowControlInitializedFact } from "../../../../src/workflows/control-facts/family.js"
import { parseWorkflowSessionFact, type WorkflowSessionFact } from "../../../../src/workflows/vm/facts/session-facts.js"
import { initializeWorkflow, replayDecodedWorkflow, transitionDecodedWorkflow } from "../../../../src/workflows/vm/control/transition.js"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"
import { quietHostDeps } from "./host-test-support.js"

export const acceptanceWorkflow = loadedWorkflow({
  id: "sqlite-acceptance",
  name: "SQLite acceptance",
  phases: [
    { phase: "work", brief: "Do the work work.", name: "Work", output: { summary: "Acceptance result." }, writes: [{ id: "artifact", lifetime: "transient" }], retry: { max: 2, stuck: true } },
    { phase: "review", brief: "Do the review work.", name: "Review", output: { summary: "Acceptance result." }, writes: [] },
  ],
})

export const acceptanceSkills: SkillRegistryRevision = testSkillRevision([
  testSkill("work", { name: "Work" }),
  testSkill("review", { name: "Review" }),
])

export type InterruptionBoundary = "before" | "after"

export interface DriverOptions {
  readonly root?: string
  readonly retain?: boolean
  readonly writer?: AsyncEventWriter
  readonly workflow?: WorkflowDefinition
  /** Revision the workflow's step dependencies resolve against. A driver
   *  that overrides the workflow overrides this too, because deterministic
   *  composition has no fallback for a skill that is not installed. */
  readonly skills?: SkillRegistryRevision
  /** The decoded structured launch input. The launch compiles with it and
   *  records it in its seed. */
  readonly input?: WorkflowInputValue
}

interface ReplayOptions {
  readonly workflow?: WorkflowDefinition
  readonly skills?: SkillRegistryRevision
  readonly identityVersionOverride?: string
}

export class SqliteVmDriver {
  readonly root: string
  readonly sessionId = "sqlite-vm-session"
  readonly aggregateId = `workflow:${this.sessionId}`
  readonly sessionAggregateId = `session:${this.sessionId}`
  readonly workflow: WorkflowDefinition
  readonly skills: SkillRegistryRevision
  readonly bindings: ReadonlyMap<string, ResolvedAgent>
  readonly definitionRevision: import("../../../../src/workflows/definitions/definition-registry.js").ProjectDefinitionRegistryRevision
  readonly store
  readonly #retain: boolean
  readonly #writer: AsyncEventWriter
  readonly #input: WorkflowInputValue | null
  #state: WorkflowMachineState | null = null
  #committed: CommittedWorkflowControl | null = null
  #batches: StoredFact[][] = []
  #workflowStores: { readonly queueStore: WorkflowViewStore; readonly contextStore: WorkflowContextStore } | null = null
  #lastAppliedEvents: StoredFact[] = []

  constructor(options: DriverOptions = {}) {
    this.root = options.root ?? join(tmpdir(), `flywheel-sqlite-vm-${process.pid}-${randomUUID()}`)
    this.#retain = options.retain ?? false
    this.workflow = options.workflow ?? acceptanceWorkflow
    this.skills = options.skills ?? acceptanceSkills
    this.bindings = resolveWorkflowAgents(this.workflow)
    const capturedRevision = repoDefinitions().captureRevision()
    this.definitionRevision = Object.freeze({
      ...capturedRevision,
      skills: this.skills,
      personas: new Map(),
    })
    mkdirSync(this.root, { recursive: true })
    this.store = createSqliteEventStore(join(this.root, ".flywheel", "flywheel.sqlite"))
    this.#writer = options.writer ?? asAsyncEventWriter(this.store)
    this.#input = options.input ?? null
  }

  get state(): WorkflowMachineState {
    if (!this.#state) throw new Error("Driver is not initialized")
    return this.#state
  }

  get committed(): CommittedWorkflowControl {
    if (!this.#committed) throw new Error("Driver has no committed control")
    return this.#committed
  }

  get batches(): readonly (readonly StoredFact[])[] {
    return this.#batches
  }

  get lastAppliedEvents(): readonly StoredFact[] {
    return this.#lastAppliedEvents
  }

  events(): StoredFact[] {
    return this.store.read({ aggregateId: this.aggregateId })
  }

  queue(): WorkflowView | null {
    return loadQueueFromEvents(this.events())
  }

  /** The workflow context as its held projection reads it from the store. */
  async context() {
    return accumulatorStateFromProjection(await createWorkflowContextProjection(asAsyncEventReadSurface(this.store), this.sessionId).replay())
  }

  handoffs() {
    return handoffRecords(this.events())
  }

  /** The definition lineage that the run recorded, as its reader reads it from the store. */
  async lineage() {
    return readRunDefinitionLineage(asAsyncEventReadSurface(this.store), this.sessionId)
  }
  workflowStores(): { readonly queueStore: WorkflowViewStore; readonly contextStore: WorkflowContextStore } {
    const reader = asAsyncEventReadSurface(this.store)
    this.#workflowStores ??= {
      queueStore: createWorkflowViewStore({ sessionId: this.sessionId, reader }),
      contextStore: createWorkflowContextStore({ sessionId: this.sessionId, reader }),
    }
    return this.#workflowStores
  }
  async initialize(): Promise<WorkflowTransitionResult> {
    // The launch's guardrails, as publication sets them with a
    // workflow.max_attempts setting of 50.
    const compiled = compileWorkflowControl(this.workflow, this.bindings, { skills: this.skills }, launchGuardrailLimits(this.workflow, 50), this.#input)
    const queue = flattenWorkflowView(compiled, this.bindings)
    const inputSeed = buildContextInputSeededFact(this.workflow.id, "SQLite VM acceptance", this.#input)
    const provenance = buildWorkflowCompilationFacts({
      workflow: this.workflow,
      agents: [...this.bindings.values()],
      skills: this.#skillClosure(),
      attempts: queue.attempts,
      userRequestSha256: hashContent(inputSeed.payload.userRequest).sha256,
      worstCaseAttempts: queuedAttempts(compiled),
      verification: null,
      warnings: [],
    })
    const queueFacts = queueFactsForState(null, queue)
    const total = provenance.length + 2 + queueFacts.length
    const initialized = buildWorkflowControlInitializedFact({ ...compiled, aggregateSeq: total - 1 })
    const facts = [...provenance, inputSeed, initialized, ...queueFacts].map(parseWorkflowSessionFact)
    await this.#append("initialize", 0, facts)
    this.#applyCommittedBatch()
    const result = initializeWorkflow(this.committed)
    this.#state = result.state
    return result
  }

  propose(event: WorkflowEvent): WorkflowTransitionResult {
    return composeWorkflowCompanions(transitionDecodedWorkflow(this.state, event), {
      queue: this.queue(),
      resolvedAgents: this.bindings,
      timestamp: 100,
      addenda: [],
    })
  }

  async commitProposal(
    event: WorkflowEvent,
    proposal: WorkflowTransitionResult,
    writer = this.#writer,
  ): Promise<WorkflowTransitionResult> {
    if (proposal.command.kind !== "commit") throw new Error("Expected a commit proposal")
    const host = this.#host(writer)
    this.#lastAppliedEvents = []
    const applied: StoredFact[] = []
    const result = await host.commitOrReplay({
      snapshot: proposal.state,
      event,
      proposal: proposal.command.proposal,
      applyStoredFacts: (stored) => {
        applied.push(...stored)
        this.#lastAppliedEvents.push(...stored)
      },
    })
    const storedBatch = this.events().slice(
      proposal.command.proposal.expectedSeq,
      proposal.command.proposal.expectedSeq + proposal.command.proposal.facts.length,
    )
    if (storedProposalMatches(storedBatch, proposal.command.proposal.facts)) {
      this.#batches.push(storedBatch)
      this.#applyCommittedBatch()
    } else {
      this.#committed = result.state.context.committed
    }
    if (applied.length === 0) throw new Error("Commit host did not catch projections up before returning")
    this.#state = result.state
    return result
  }

  async drive(event: WorkflowEvent): Promise<WorkflowTransitionResult> {
    return this.commitProposal(event, this.propose(event))
  }

  async startAttempt(boundary: InterruptionBoundary, conversationId = "conversation-work"): Promise<WorkflowTransitionResult> {
    const prepared = await this.drive({ type: "START" })
    if (prepared.command.kind !== "prepare_attempt") throw new Error("No pending attempt is ready")
    const event: WorkflowEvent = {
      type: "ATTEMPT_STARTED",
      attemptId: prepared.command.attempt.attemptId,
      conversationId,
    }
    const proposal = this.propose(event)
    return boundary === "before" ? proposal : this.commitProposal(event, proposal)
  }

  async completeAttempt(
    boundary: InterruptionBoundary,
    handoff: { [key: string]: unknown } = { summary: "done" },
  ): Promise<WorkflowTransitionResult> {
    const attempt = this.committed.attempts.find(({ state }) => state._tag === "running")
    if (!attempt) throw new Error("No running attempt can complete")
    const event: WorkflowEvent = {
      type: "ATTEMPT_SUCCEEDED",
      outcome: {
        attemptId: attempt.id,
        conversationId: attempt.conversationId,
        handoff,
        reassessment: null,
      },
    }
    const proposal = this.propose(event)
    return boundary === "before" ? proposal : this.commitProposal(event, proposal)
  }

  async failHandoff(reason = "summary is required"): Promise<void> {
    const attempt = this.committed.attempts.find(({ state }) => state._tag === "running")
    if (!attempt) throw new Error("No running attempt can fail")
    const event: WorkflowEvent = {
      type: "ATTEMPT_FAILED",
      failure: {
        attemptId: attempt.id,
        kind: "invalid_handoff",
        reason,
        conversationId: attempt.conversationId,
        content: {},
        issues: [{ path: "summary", message: reason }],
      },
    }
    await this.commitProposal(event, this.propose(event))
  }

  freshState(): WorkflowMachineState {
    const fresh = createSqliteEventStore(join(this.root, ".flywheel", "flywheel.sqlite"))
    try {
      return replayDecodedWorkflow(replayWorkflowControl(fresh.read({ aggregateId: this.aggregateId })))
    } finally {
      fresh.close()
    }
  }

  freshViews() {
    const fresh = createSqliteEventStore(join(this.root, ".flywheel", "flywheel.sqlite"))
    try {
      const events = fresh.read({ aggregateId: this.aggregateId })
      return {
        control: replayWorkflowControl(events),
        queue: loadQueueFromEvents(events),
        handoffs: handoffRecords(events),
      }
    } finally {
      fresh.close()
    }
  }

  async freshReplay(event: WorkflowEvent, options: ReplayOptions = {}): Promise<WorkflowTransitionResult> {
    const fresh = createSqliteEventStore(join(this.root, ".flywheel", "flywheel.sqlite"))
    const workflow = options.workflow ?? this.workflow
    const skills = options.skills ?? this.skills
    try {
      const revision = Object.freeze({
        ...this.definitionRevision,
        skills,
      })
      const plan = recoverWorkflowControl(fresh.read({ aggregateId: this.aggregateId }))
      if (!plan.executable) throw new Error(`The run does not replay: ${plan.reasons.map(({ kind }) => kind).join(", ")}`)
      return await continueWorkflowReplay(plan.control, event, {
        sessionId: this.sessionId,
        writer: asAsyncEventWriter(fresh),
        definitionRevision: revision,
        workflow,
        now: () => 100,
      }, options.identityVersionOverride ? { vmVersion: options.identityVersionOverride } : undefined)
    } finally {
      fresh.close()
    }
  }

  async commitCompeting(event: WorkflowEvent): Promise<void> {
    const snapshot = this.freshState()
    const proposal = composeWorkflowCompanions(transitionDecodedWorkflow(snapshot, event), {
      queue: this.queue(),
      resolvedAgents: this.bindings,
      timestamp: 100,
      addenda: [],
    })
    if (proposal.command.kind !== "commit") throw new Error("Competing event did not propose a commit")
    const fresh = createSqliteEventStore(join(this.root, ".flywheel", "flywheel.sqlite"))
    try {
      await this.#host(asAsyncEventWriter(fresh)).commit(proposal.command.proposal)
    } finally {
      fresh.close()
    }
  }

  async appendCompetingFact(fact: WorkflowSessionFact): Promise<StoredFact> {
    const parsed = parseWorkflowSessionFact(fact)
    const fresh = createSqliteEventStore(join(this.root, ".flywheel", "flywheel.sqlite"))
    try {
      const result = await asAsyncEventWriter(fresh).appendGuarded({
        aggregateId: this.aggregateId,
        sessionId: this.sessionId,
        timestamp: 100,
        type: parsed.type,
        version: parsed.version,
        actor: parsed.actor,
        payload: parsed.payload,
        expectedSeq: fresh.aggregateSeq(this.aggregateId) + 1,
      })
      if (result.kind !== "stored" || !result.events[0]) throw new Error("competing fact conflicted")
      return result.events[0]
    } finally {
      fresh.close()
    }
  }

  async appendSessionTelemetry(): Promise<StoredFact> {
    const fresh = createSqliteEventStore(join(this.root, ".flywheel", "flywheel.sqlite"))
    try {
      return await asAsyncEventWriter(fresh).append({
        aggregateId: this.sessionAggregateId,
        sessionId: this.sessionId,
        timestamp: 100,
        type: "test.telemetry.observed",
        version: 1,
        actor: "flywheel",
        payload: {
          name: "concurrent telemetry",
          startTimeMs: 100,
        },
      })
    } finally {
      fresh.close()
    }
  }

  close(): void {
    this.#workflowStores?.queueStore.dispose()
    this.#workflowStores?.contextStore.dispose()
    this.#workflowStores = null
    this.store.close()
    if (!this.#retain) rmSync(this.root, { recursive: true, force: true })
  }

  /** Packages the recorded provenance covers: the dependency closure of every
   *  step's dependencies, exactly as the production launch resolves it. */
  #skillClosure() {
    return resolveSkillClosure(
      [...this.bindings.values()].flatMap(({ dependencies }) => dependencies),
      this.skills,
      `Workflow "${this.workflow.id}"`,
    )
  }

  #host(writer: AsyncEventWriter) {
    return createWorkflowCommitHost({
      sessionId: this.sessionId,
      writer,
      commitBatch: (events) => writer.appendBatchGuarded(events),
      reader: asAsyncEventReadSurface(this.store),
      definitionRevision: this.definitionRevision,
      workflow: this.workflow,
      now: () => 100,
    })
  }

  async #append(proposalId: string, expectedSeq: number, facts: readonly WorkflowSessionFact[]): Promise<StoredFact[]> {
    const appends = facts.map((fact, index): GuardedEventStoreAppend => ({
      aggregateId: this.aggregateId,
      sessionId: this.sessionId,
      timestamp: 100,
      type: fact.type,
      version: fact.version,
      actor: fact.actor,
      payload: fact.payload,
      ...(index === 0 ? { expectedSeq } : {}),
    }))
    const result = await this.#writer.appendBatchGuarded(appends)
    if (result.kind === "conflict") throw new Error(`${proposalId} conflicted at aggregate sequence ${result.conflict.actualSeq}`)
    const stored = [...result.events]
    if (stored.length === 0) throw new Error(`${proposalId} returned no stored events`)
    this.#batches.push(stored)
    return stored
  }

  #applyCommittedBatch(): void {
    this.#committed = replayWorkflowControl(this.events())
  }


}

export function closedSqliteWriter(root: string): AsyncEventWriter {
  const store = createSqliteEventStore(join(root, ".flywheel", "flywheel.sqlite"))
  const writer = asAsyncEventWriter(store)
  store.close()
  return writer
}


function storedProposalMatches(
  stored: readonly StoredFact[],
  facts: readonly WorkflowSessionFact[],
): boolean {
  return stored.length === facts.length && stored.every((event, index) => {
    const fact = facts[index]
    return fact !== undefined
      && event.type === fact.type
      && event.version === fact.version
      && event.actor === fact.actor
      && isDeepStrictEqual(event.payload, fact.payload)
  })
}

/** A workflow host over the driver's store that answers each attempt
 *  through `answer`. */
export function mapHost(vm: SqliteVmDriver, startMode: WorkflowVmStartMode, answer: WorkflowVmHostDeps["attemptRunner"]["run"], overrides: Pick<Partial<WorkflowVmHostDeps>, "requestAddenda" | "addressedMessages" | "preAttemptPolicy" | "commitBatch"> = {}) {
  return createWorkflowVmHost({
    ...quietHostDeps(asAsyncEventWriter(vm.store)),
    servedConversations: async () => new Set(),
    requestAddenda: async () => [],
    startMode,
    sessionId: vm.sessionId,
    reader: asAsyncEventReadSurface(vm.store),
    writer: asAsyncEventWriter(vm.store),
    ...vm.workflowStores(),
    definitionRevision: vm.definitionRevision,
    workflow: vm.workflow,
    attemptRunner: { run: answer },
    emit: () => {},
    now: () => 100,
    ...overrides,
  })
}
