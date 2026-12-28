import { afterEach, describe, expect, it } from "bun:test"
import { FIXTURE_WORKFLOW_ID, workflowIn } from "../../../helpers/project-definitions.js"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventWriter, type EventStoreAppend } from "../../../../src/infra/substrate/store/event-store-types.js"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { commitWorkflowRecovery, type WorkflowRecoveryCommitInput } from "../../../../src/orchestration/workflow-host/recovery-commit.js"
import { prepareWorkflowLaunch, resolveLaunchAgents } from "../../../../src/orchestration/workflow-host/lifecycle/publish.js"
import { parseCommittedWorkflowControl, type CommittedWorkflowControl } from "../../../../src/workflows/control-facts/committed-control.js"
import { replayWorkflowControl } from "../../../../src/workflows/vm/recovery/fact-fold.js"
import { makeWorkflowDeps } from "../../orchestration/workflow-host/_workflow-controller-fixtures.js"
import { Database } from "bun:sqlite"
import { createWorkflowContextStore } from "../../../../src/workflows/context-bundle/context-store.js"
import { createWorkflowViewStore, queueFromProjection } from "../../../../src/workflows/vm/recovery/workflow-view.js"
import { queueFactsForState } from "../../../../src/workflows/view/view-diff.js"
import { createWorkflowQueueProjection } from "../../../../src/workflows/view/view-projection.js"
import { createWorkflowContextProjection, contextFromProjection } from "../../../../src/workflows/context-bundle/context-projection.js"
import { buildContextAccumulatedFact, buildContextInputAddedFact } from "../../../../src/workflows/context-bundle/context-facts.js"
import { createAttemptExecutor } from "../../../../src/workflows/vm/host/attempt-runner.js"
import { createWorkflowVmHost } from "../../../../src/workflows/vm/host/host.js"
import { validateWorkflowBootstrap } from "../../../../src/workflows/vm/recovery/bootstrap-validation.js"
import { buildWorkflowControlInitializedFact, buildWorkflowControlRecoveredFact } from "../../../../src/workflows/control-facts/family.js"
import { flattenWorkflowView } from "../../../../src/workflows/vm/view/view-flatten.js"
import { readWorkflowQueuedUserInputs } from "../../../../src/orchestration/session/conversation/queued-user-inputs.js"
import { EVERY_CAPABILITY, UNWRITTEN_SCRATCH } from "../../../helpers/attempt-brief.js"
import { quietHostDeps } from "./host-test-support.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("workflow recovery atomicity", () => {
  it("publishes one root without queued inputs or conversations when two recoveries race", async () => {
    const fixture = await recoveryFixture("concurrent")
    const launched = fixture.store.read()
    const results = await Promise.all([
      commitWorkflowRecovery(fixture.input()),
      commitWorkflowRecovery(fixture.input()),
    ])
    expect(results.filter(({ kind }) => kind === "committed")).toHaveLength(1)
    const facts = fixture.store.read().slice(launched.length)
    expect(facts.map(({ type }) => type)).toEqual([
      "workflow.control.recovered",
      "context.input.seeded",
      "queue.created",
      "queue.tree.changed",
    ])
    const recovered = parseCommittedWorkflowControl(facts[0]!.payload.control)
    const replayed = replayWorkflowControl(fixture.store.read({ aggregateId: `workflow:${fixture.sessionId}` }))
    expect(replayed).toEqual(recovered)
    expect(recovered).toEqual({ ...fixture.control, aggregateSeq: launched.length + facts.length })
    expect(facts[0]!.payload.identities).toEqual({
      workflow: { source: "recovered", value: FIXTURE_WORKFLOW_ID }, step: null, attempt: null, conversation: null,
    })
    expect(await readWorkflowQueuedUserInputs(asAsyncEventReadSurface(fixture.store), fixture.sessionId)).toEqual([])
    fixture.close()
  })

  it("rolls back the root and seed when the queue companion conflicts", async () => {
    const fixture = await recoveryFixture("rollback")
    const launched = fixture.store.read()
    const base = asAsyncEventWriter(fixture.store)
    const writer: AsyncEventWriter = {
      ...base,
      appendBatchGuarded: (events) => base.appendBatchGuarded(events.map((event) => event.type === "queue.created" ? { ...event, expectedSeq: 99 } : event)),
    }

    await expect(commitWorkflowRecovery(fixture.input({ writer }))).resolves.toEqual({ kind: "conflict" })
    expect(fixture.store.read()).toEqual(launched)
    expect(await readWorkflowQueuedUserInputs(asAsyncEventReadSurface(fixture.store), fixture.sessionId)).toEqual([])
    fixture.close()
    const reopened = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(fixture.projectRoot)))
    expect(reopened.read()).toEqual(launched)
    expect(await readWorkflowQueuedUserInputs(asAsyncEventReadSurface(reopened), fixture.sessionId)).toEqual([])
    reopened.close()
  })

  it("guards the workflow aggregate before it publishes the root", async () => {
    const fixture = await recoveryFixture("guard-workflow")
    const launched = fixture.store.read()
    const base = asAsyncEventWriter(fixture.store)
    let competed = false
    const writer: AsyncEventWriter = {
      ...base,
      appendBatchGuarded: async (events) => {
        if (!competed) {
          competed = true
          const target = events[0]!
          await base.appendGuarded({ ...target, inFlight: undefined, type: "test.concurrent", payload: {}, expectedSeq: target.expectedSeq })
        }
        return base.appendBatchGuarded(events)
      },
    }

    await expect(commitWorkflowRecovery(fixture.input({ writer }))).resolves.toEqual({ kind: "conflict" })
    expect(fixture.store.read().slice(launched.length).map(({ type }) => type)).toEqual(["test.concurrent"])
    expect(await readWorkflowQueuedUserInputs(asAsyncEventReadSurface(fixture.store), fixture.sessionId)).toEqual([])
    fixture.close()
  })

  it("rolls back the root when SQLite rejects the queue companion", async () => {
    const fixture = await recoveryFixture("late-write-failure")
    const launched = fixture.store.read()
    const db = new Database(resolveEventStoreDbFile(projectStateDir(fixture.projectRoot)))
    db.run("CREATE TRIGGER reject_recovery_queue BEFORE INSERT ON event WHEN NEW.type = 'queue.created' BEGIN SELECT RAISE(ABORT, 'late companion rejected'); END")
    db.close()
    await expect(commitWorkflowRecovery(fixture.input())).rejects.toThrow("late companion rejected")
    expect(fixture.store.read()).toEqual(launched)
    expect(await readWorkflowQueuedUserInputs(asAsyncEventReadSurface(fixture.store), fixture.sessionId)).toEqual([])
    fixture.close()
    const reopened = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(fixture.projectRoot)))
    expect(reopened.read()).toEqual(launched)
    expect(await readWorkflowQueuedUserInputs(asAsyncEventReadSurface(reopened), fixture.sessionId)).toEqual([])
    reopened.close()
  })

  for (const missing of ["queue", "seed", "both"] as const) {
    it(`repairs missing ${missing}, reopens SQLite, and acquires the real executor only after attempt start`, async () => {
      const fixture = await recoveryFixture(`production-${missing}`, "nothing")
      const aggregateId = `workflow:${fixture.sessionId}`
      fixture.store.append({
        aggregateId, sessionId: fixture.sessionId, timestamp: 1,
        type: "workflow.run.registered", version: 1, actor: "flywheel",
        payload: {
          request: "original creation request",
          settings: { workflowDefinitionId: FIXTURE_WORKFLOW_ID, label: "original creation request", executionCwd: fixture.projectRoot, createdAt: new Date(1).toISOString(), lastUpdated: new Date(1).toISOString(), roleAssignments: { defaults: {}, overrides: {} } },
          launchedFrom: { parentSessionId: "parent", conversationId: "parent-conversation", toolUseId: "launch" },
        },
      })
      fixture.store.append({
        aggregateId, sessionId: fixture.sessionId, timestamp: 2,
        type: "workflow.run.settings.updated", version: 1, actor: "flywheel",
        payload: {
          labelSource: "user",
          settings: { workflowDefinitionId: FIXTURE_WORKFLOW_ID, label: "renamed title", name: "renamed title", shortLabel: "renamed", userNamed: true, executionCwd: fixture.projectRoot, createdAt: new Date(1).toISOString(), lastUpdated: new Date(2).toISOString(), roleAssignments: { defaults: {}, overrides: {} } },
        },
      })
      const launch = fixture.prepared.workflowFacts.filter(({ type }) => type === "context.input.seeded" || type === "queue.created")
        .filter(({ type }) => missing === "queue" || type !== "context.input.seeded")
        .filter(({ type }) => missing === "seed" || type !== "queue.created")
      const initial = buildWorkflowControlInitializedFact({ ...fixture.control, aggregateSeq: launch.length + 3 })
      fixture.store.appendBatch([initial, ...launch].map((fact) => ({ ...fact, aggregateId, sessionId: fixture.sessionId, timestamp: 10 })))
      const entry = {
        entryId: "prior-attempt", agentName: "Prior readable work", definitionId: "implement",
        workflowDefinitionId: "implement", recipientAttemptId: null,
        writes: [{ id: "retained", lifetime: "durable" as const, supersedes: [] }],
        timestamp: 123, handoff: { outcome: { state: "completed" }, summary: "readable inherited evidence", artifacts: { files_modified: ["src/example.ts"] } },
      }
      const priorEntries = [
        { ...entry, entryId: "older-attempt", timestamp: 121, writes: [{ id: "older", lifetime: "durable" as const, supersedes: [] }] },
        { ...entry, writes: [{ id: "retained", lifetime: "durable" as const, supersedes: ["older"] }] },
      ]
      fixture.store.appendBatch(priorEntries.map((retainedEntry, index) => ({
        ...buildContextAccumulatedFact(retainedEntry), aggregateId, sessionId: fixture.sessionId, timestamp: 123 + index,
      })))
      const preflight = validateWorkflowBootstrap(fixture.store.readTolerant({ aggregateId }))
      expect(preflight.executable).toBe(false)
      if (preflight.kind === "recovery") expect(preflight.reasons).toContainEqual({ kind: "missing_companion", family: missing === "queue" ? "queue.created" : "context.input.seeded" })
      const recovered = await commitWorkflowRecovery(fixture.input())
      expect(recovered.kind).toBe("committed")
      if (recovered.kind !== "committed") throw new Error("Recovery must commit")
      const bootstrap = fixture.store.read({ aggregateId })
      const root = bootstrap.findLast(({ type }) => type === "workflow.control.recovered")!
      expect(root.payload.control).toMatchObject({ aggregateSeq: fixture.store.aggregateSeq(aggregateId) + 1 })
      expect(bootstrap.filter(({ type }) => type === "context.accumulated").slice(-2)).toMatchObject(
        priorEntries.map((retainedEntry, index) => ({ timestamp: 123 + index, payload: { entry: retainedEntry } })),
      )
      expect(fixture.store.read().filter(({ type }) => type.startsWith("chat."))).toEqual([])
      fixture.close()

      const reopened = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(fixture.projectRoot)))
      const projectionReader = asAsyncEventReadSurface(reopened)
      const queueStore = createWorkflowViewStore({ sessionId: fixture.sessionId, reader: projectionReader })
      const contextStore = createWorkflowContextStore({ sessionId: fixture.sessionId, reader: projectionReader })
      const calls: Array<{ attemptId: string; prompt: string; conversationId: string }> = []
      const request = missing === "queue" ? "recover atomically" : "original creation request"
      const host = createWorkflowVmHost({
        ...quietHostDeps(asAsyncEventWriter(reopened)),
        servedConversations: async () => new Set(),
        requestAddenda: async () => [],
        startMode: "operator_resume", sessionId: fixture.sessionId, reader: projectionReader, writer: asAsyncEventWriter(reopened),
        workflow: workflowIn(FIXTURE_WORKFLOW_ID), definitionRevision: fixture.revision,
        queueStore, contextStore, conversationId: (attempt) => `host-${attempt?.attemptId}`,
        attemptRunner: createAttemptExecutor({
          unavailableToolReason: (term) => `${term} is off`,
          earlierCheckpoint: async () => null,
          resolvedAgents: fixture.bindings, skills: fixture.revision.skills, context: contextStore,
          recordInvocation: async () => {},
          worker: async (step, brief, _signal, conversationId) => {
            const { userPrompt: prompt } = await brief(EVERY_CAPABILITY, UNWRITTEN_SCRATCH)
            expect(reopened.read({ aggregateId }).some((fact) => fact.type === "attempt.started" && fact.payload.attemptId === step.id)).toBe(true)
            calls.push({ attemptId: step.id, prompt, conversationId })
            return { output: "context_overflow", handoffContent: null, durationMs: 1 }
          },
        }),
        emit: () => {},
      })
      const before = reopened.countByAggregate(aggregateId)
      expect(await host.preflight()).toBeNull()
      expect(calls).toHaveLength(0)
      expect(reopened.countByAggregate(aggregateId)).toBe(before)
      const outcome = await host.run()
      expect(calls, JSON.stringify(outcome)).toHaveLength(1)
      expect(calls[0]).toMatchObject({ attemptId: fixture.firstReadyAttempt.id, conversationId: `host-${fixture.firstReadyAttempt.id}` })
      expect(calls[0]!.prompt).toContain(request)
      expect(calls[0]!.prompt).toContain("readable inherited evidence")
      expect(calls[0]!.prompt).not.toContain("renamed title")
      expect(await readWorkflowQueuedUserInputs(projectionReader, fixture.sessionId)).toEqual([])
      expect(reopened.read().filter(({ type }) => type.startsWith("chat."))).toEqual([])
      await host.dispose()
      queueStore.dispose()
      contextStore.dispose()
      reopened.close()
    })
  }

  it("retains the original read token through preparation races and sparse sequences", async () => {
    const fixture = await recoveryFixture("preparation-race")
    const aggregateId = `workflow:${fixture.sessionId}`
    const original = fixture.input()
    let prepared = 0
    const launched = fixture.store.read({ aggregateId })
    const input = fixture.input({ resolveAgents: async () => {
      prepared += 1
      if (prepared === 1) fixture.store.append({ aggregateId, sessionId: fixture.sessionId, timestamp: 20, type: "test.concurrent", version: 1, actor: "flywheel", payload: {} })
      return original.resolveAgents()
    } })
    expect(await commitWorkflowRecovery(input)).toEqual({ kind: "conflict" })
    expect(fixture.store.read({ aggregateId }).slice(launched.length).map(({ type }) => type)).toEqual(["test.concurrent"])
    const db = new Database(resolveEventStoreDbFile(projectStateDir(fixture.projectRoot)))
    db.run("DELETE FROM event WHERE aggregate_id = ? AND type = 'test.concurrent'", [aggregateId])
    db.run("UPDATE event SET seq = 40 WHERE aggregate_id = ? AND type = 'queue.tree.changed'", [aggregateId])
    db.run("UPDATE event_sequence SET seq = 40 WHERE aggregate_id = ?", [aggregateId])
    db.close()
    expect((await commitWorkflowRecovery(input)).kind).toBe("committed")
    expect(fixture.store.read({ aggregateId }).find(({ type }) => type === "workflow.control.recovered")?.seq).toBe(41)
    expect(prepared).toBe(2)
    fixture.close()
  })

  it("keeps the handoffs and messages of a run through its recovery, and fences them at the next root for held and cold reads", async () => {
    const fixture = await recoveryFixture("epochs")
    const aggregateId = `workflow:${fixture.sessionId}`
    fixture.store.append({
      ...buildContextAccumulatedFact({
        entryId: "old-artifact", agentName: "Old artifact", definitionId: "implement", workflowDefinitionId: "implement",
        recipientAttemptId: null, timestamp: 12, writes: [{ id: "old-artifact", lifetime: "durable", supersedes: [] }],
        handoff: { outcome: { state: "completed" }, summary: "old artifact survives the recovery", artifacts: { files_modified: ["old.ts"] } },
      }), aggregateId, sessionId: fixture.sessionId, timestamp: 13,
    })
    const addendum = buildContextInputAddedFact({
      key: "msg:parent:tool-1", source: { kind: "parent", name: "Chat" }, text: "Use SQLite.",
      readBy: { attemptId: "old-artifact", agentName: "Old artifact", conversationId: "old-conversation" },
    })
    fixture.store.append({ ...addendum, aggregateId, sessionId: fixture.sessionId, timestamp: 14 })
    expect((await commitWorkflowRecovery(fixture.input())).kind).toBe("committed")
    const projectionReader = asAsyncEventReadSurface(fixture.store)
    const context = createWorkflowContextProjection(projectionReader, fixture.sessionId)
    const queue = createWorkflowQueueProjection(projectionReader, fixture.sessionId)
    expect(contextFromProjection(await context.replay()).request?.original).toBe("recover atomically")
    expect(contextFromProjection(await context.replay()).artifacts.map(({ id }) => id)).toEqual(["old-artifact"])
    expect(contextFromProjection(await context.replay()).request?.addenda).toEqual([addendum.payload])
    const bootstrap = fixture.store.read({ aggregateId })
    const bootstrapContext = bootstrap.slice(bootstrap.findLastIndex(({ type }) => type === "workflow.control.recovered") + 1).filter(({ type }) => type.startsWith("context.") || type.startsWith("step_context."))
    expect(bootstrapContext.map(({ type }) => type)).toEqual(["context.input.seeded", "context.accumulated", "step_context.input.added"])
    expect(bootstrapContext.at(-1)?.timestamp).toBe(14)
    const before = fixture.store.read()
    expect(await commitWorkflowRecovery(fixture.input({ resolveAgents: async () => { throw new Error("Intact bootstrap must not admit again") } }))).toEqual({ kind: "already_recovered" })
    expect(fixture.store.read()).toEqual(before)

    const newest = fixture.store.read({ aggregateId }).findLast(({ type }) => type === "workflow.control.recovered")!
    const nextSeq = fixture.store.aggregateSeq(aggregateId) + 1
    const finalControl = { ...parseCommittedWorkflowControl(newest.payload.control), aggregateSeq: nextSeq + 3 }
    const nextRoot = buildWorkflowControlRecoveredFact({
      supersededThroughSeq: nextSeq - 1, degradationReasons: [{ kind: "missing_companion", family: "context.input.seeded" }],
      runtimeIdentity: { version: "new", buildId: "new" }, control: finalControl,
      identities: { workflow: { source: "recovered", value: "implement" }, step: null, attempt: null, conversation: null },
    })
    const seed = fixture.prepared.workflowFacts.find(({ type }) => type === "context.input.seeded")!
    const finalBatch = [nextRoot, { ...seed, payload: { workflowDefinitionId: "implement", userRequest: "current epoch task" } }, ...queueFactsForState(null, flattenWorkflowView(finalControl, fixture.bindings))]
    const stored = fixture.store.appendBatch(finalBatch.map((fact) => ({ ...fact, aggregateId, sessionId: fixture.sessionId, timestamp: 30 })))
    for (const fact of stored) { context.apply(fact); queue.apply(fact) }
    const db = new Database(resolveEventStoreDbFile(projectStateDir(fixture.projectRoot)))
    db.run("UPDATE event SET payload = 'not-json' WHERE aggregate_id = ? AND seq < ? AND type IN ('context.input.seeded', 'queue.created')", [aggregateId, nextSeq])
    db.close()
    expect(contextFromProjection(await context.replay()).request?.original).toBe("current epoch task")
    expect(contextFromProjection(await context.replay()).artifacts).toEqual([])
    expect(contextFromProjection(await context.replay()).request?.addenda).toEqual([])
    expect((await commitWorkflowRecovery(fixture.input())).kind).toBe("already_recovered")
    fixture.close()
    const cold = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(fixture.projectRoot)))
    const coldReader = asAsyncEventReadSurface(cold)
    expect(contextFromProjection(await createWorkflowContextProjection(coldReader, fixture.sessionId).replay()).request?.original).toBe("current epoch task")
    expect(contextFromProjection(await createWorkflowContextProjection(coldReader, fixture.sessionId).replay()).artifacts).toEqual([])
    expect(queueFromProjection(await createWorkflowQueueProjection(coldReader, fixture.sessionId).replay())?.attempts.length).toBeGreaterThan(0)
    cold.close()
  })

  it("refuses continuation as a replacement task when both request sources are unreadable", async () => {
    const fixture = await recoveryFixture("no-request", "nothing")
    const result = await commitWorkflowRecovery(fixture.input({ resolveAgents: async () => { throw new Error("No admission without a request") } }))
    expect(result).toMatchObject({ kind: "unrecoverable", message: expect.stringContaining("original workflow request") })
    expect(fixture.store.read()).toEqual([])
    fixture.close()
  })

  for (const state of ["pending", "running", "completed"] as const) {
    it(`retains every canonical ${state} field without choosing or rewriting attempts`, async () => {
      const fixture = await recoveryFixture(`canonical-${state}`, "seed")
      const aggregateId = `workflow:${fixture.sessionId}`
      const source = fixture.firstReadyAttempt
      const settled = state === "completed"
      const control: CommittedWorkflowControl = {
        ...fixture.control,
        graph: {
          ...fixture.control.graph,
          nodes: fixture.control.graph.nodes.map((node) => ({
            ...node, state: { _tag: settled ? "completed" : state === "running" && node.id === source.logicalNodeId ? "running" : "ready" },
          })),
        },
        attempts: [
          { ...source, state: { _tag: settled ? "completed" : state === "running" ? "running" : "pending" }, conversationId: state === "running" ? "known-running" : "terminal-or-pending", resumeRevertCount: 2 },
          { ...source, id: "retained-sibling-a", sequence: 2, state: { _tag: settled ? "completed" : "pending" }, parentAttemptId: source.id },
          { ...source, id: "retained-sibling-b", sequence: 3, state: { _tag: settled ? "completed" : "pending" }, parentAttemptId: source.id },
        ],
        frontier: settled ? [] : [source.logicalNodeId],
        guardrails: { ...fixture.control.guardrails, insertsUsed: 3, attemptMutationsUsed: [{ attemptId: source.id, used: 2 }] },
        status: state === "running" ? "executing" : state === "pending" ? "ready" : state,
        followUp: null,
        aggregateSeq: 3,
      }
      fixture.store.append({ ...buildWorkflowControlInitializedFact({ ...control, aggregateSeq: 2 }), aggregateId, sessionId: fixture.sessionId, timestamp: 20 })
      const before = fixture.store.read()
      const result = await commitWorkflowRecovery(fixture.input())
      expect(result).toEqual({ kind: "committed" })
      const added = fixture.store.read().slice(before.length)
      expect(added.map(({ type }) => type)).toEqual(["workflow.control.recovered", "context.input.seeded", "queue.created", "queue.tree.changed"])
      expect(replayWorkflowControl(fixture.store.read({ aggregateId }))).toEqual({ ...control, aggregateSeq: 6 })
      const { tree, ...queue } = flattenWorkflowView(control, fixture.bindings)
      expect(added[2]!.payload.rows).toEqual(queue)
      expect(added[3]!.payload.tree).toEqual(tree)
      expect(added[0]!.payload.identities).toEqual({
        workflow: { source: "recovered", value: control.definitionIdentity.workflowDefinitionId },
        step: state === "running" ? { source: "recovered", value: source.logicalNodeId } : null,
        attempt: state === "running" ? { source: "recovered", value: source.id } : null,
        conversation: state === "running" ? { source: "recovered", value: "known-running" } : null,
      })
      fixture.close()
    })
  }

  for (const damage of ["missing-root", "semantic-suffix", "incomplete-suffix", "newer-root", "corrupt-root"] as const) {
    it(`refuses ${damage} without admission or appends`, async () => {
      const fixture = await recoveryFixture(`refuse-${damage}`, "seed")
      const aggregateId = `workflow:${fixture.sessionId}`
      const append = (fact: Pick<EventStoreAppend, "type" | "version" | "actor" | "payload">) =>
        fixture.store.append({ ...fact, aggregateId, sessionId: fixture.sessionId, timestamp: 20 })
      if (damage !== "missing-root") {
        append(buildWorkflowControlInitializedFact({ ...fixture.control, aggregateSeq: 2 }))
        if (damage === "semantic-suffix") append({ type: "workflow.control.committed", version: 1, actor: "flywheel", payload: {} })
        if (damage === "incomplete-suffix") append({ type: "attempt.started", version: 1, actor: "flywheel", payload: { attemptId: fixture.firstReadyAttempt.id, conversationId: "interrupted" } })
        if (damage === "newer-root") append({ ...buildWorkflowControlInitializedFact({ ...fixture.control, aggregateSeq: 3 }), version: 999 })
      }
      if (damage === "corrupt-root") {
        const db = new Database(resolveEventStoreDbFile(projectStateDir(fixture.projectRoot)))
        db.run("UPDATE event SET payload = 'not-json' WHERE aggregate_id = ? AND type = 'workflow.control.initialized'", [aggregateId])
        db.close()
      }
      const before = fixture.store.readTolerant()
      expect(await commitWorkflowRecovery(fixture.input({ resolveAgents: async () => { throw new Error("Unproved history must not be prepared") } }))).toMatchObject({ kind: "unrecoverable" })
      expect(fixture.store.readTolerant()).toEqual(before)
      expect(await readWorkflowQueuedUserInputs(asAsyncEventReadSurface(fixture.store), fixture.sessionId)).toEqual([])
      fixture.close()
    })
  }
})

/** A prepared launch and the part of it that the store holds. By default the
 *  store holds everything except the queue rows, which a Restart repairs. */
async function recoveryFixture(name: string, holds: "nothing" | "seed" | "launch without queue rows" = "launch without queue rows") {
  const projectRoot = mkdtempSync(join(tmpdir(), `flywheel-vm-recovery-${name}-`))
  roots.push(projectRoot)
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(projectRoot)))
  const writer = asAsyncEventWriter(store)
  const sessionId = `workflow-${name}`
  const deps = makeWorkflowDeps()
  const workflow = workflowIn(FIXTURE_WORKFLOW_ID)
  const revision = deps.definitions.captureRevision()
  const prepared = await prepareWorkflowLaunch({
    workflow,
    description: "recover atomically",
    deps,
    authProfileId: "default",
    projectRoot,
    definitionRevision: revision,
  })
  const initialized = prepared.workflowFacts.find(({ type }) => type === "workflow.control.initialized")
  if (initialized?.type !== "workflow.control.initialized" || initialized.version !== 16) throw new Error("Missing current initialized control")
  const control = initialized.payload.control
  const held = prepared.workflowFacts.filter(({ type }) => holds === "seed" ? type === "context.input.seeded" : holds !== "nothing" && type !== "queue.created")
  for (const fact of held) await writer.append({
    ...fact, ...(fact.type === "workflow.control.initialized" ? { payload: { control: { ...control, aggregateSeq: held.length } } } : {}),
    aggregateId: `workflow:${sessionId}`, sessionId, timestamp: 10,
  })
  const bindings = resolveLaunchAgents(workflow, revision)
  return {
    projectRoot,
    sessionId,
    store,
    revision,
    bindings,
    control,
    prepared,
    /** The first attempt that the launch compiled ready. A workflow that
     *  opens a container first has none until its preparation runs. */
    get firstReadyAttempt() {
      const attempt = control.attempts.find(({ state, logicalNodeId }) => state._tag === "pending" && control.graph.nodes.some(({ id, state: nodeState }) => id === logicalNodeId && nodeState._tag === "ready"))
      if (!attempt) throw new Error("Fixture workflow has no ready pending attempt")
      return attempt
    },
    input: (overrides: Partial<WorkflowRecoveryCommitInput> = {}): WorkflowRecoveryCommitInput => ({
      sessionId,
      timestamp: new Date().toISOString(),
      reader: asAsyncEventReadSurface(store),
      writer,
      runtimeIdentity: async () => ({ version: "0.0.0", buildId: "test" }),
      resolveAgents: async () => bindings,
      ...overrides,
    }),
    close: () => store.close(),
  }
}
