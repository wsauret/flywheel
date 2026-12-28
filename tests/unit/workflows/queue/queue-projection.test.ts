import { describe, expect, test } from "bun:test"
import { temporaryDirectories } from "../../../helpers/directories.js"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { asAsyncEventReadSurface, type LocalSqliteEventStore, type StoredFact } from "../../../../src/infra/substrate/store/event-store-types"
import { InvariantViolation } from "../../../../src/infra/guards/invariant"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { factDescriptors } from "../../../../src/infra/substrate/facts/event-registry"
import { WorkflowQueueFactSchemas, parseWorkflowQueueFact, type WorkflowQueueFact } from "../../../../src/workflows/view/view-facts"
import { createLiveWorkflowView, createReplayingWorkflowView, loadQueueFromEvents, loadQueueSnapshotFromReader, queueFromProjection } from "../../../../src/workflows/vm/recovery/workflow-view"
import { createWorkflowQueueProjection } from "../../../../src/workflows/view/view-projection"
import { readWorkflowStatees } from "../../../../src/workflows/view/view-store"
import { inMemoryEventReader } from "../../../helpers/in-memory-event-reader.js"
import { initializedWorkflowRoot, recoveredWorkflowRoot, storedWorkflowFacts } from "../../../helpers/workflow-root-fixtures.js"
import { plainAgentTree } from "../../../helpers/workflow-view.js"
import { startExecution } from "../../../../src/workflows/vm/transitions/attempt-transitions.js"
import { buildWorkflowControlInitializedFact } from "../../../../src/workflows/control-facts/family.js"
import { createMemoryStore, initialFacts, testHost } from "../vm/host-test-support.js"
import type { WorkflowTree } from "../../../../src/protocol/session/workflow-view-protocol-types.js"
import { loadedWorkflow } from "../../../helpers/workflow-files.js"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

/** Fact literals below carry the registered version of their type, so a queue
 *  fact version bump stays a migration concern instead of a test edit. */
const registeredQueueFactVersions = new Map(
  factDescriptors(WorkflowQueueFactSchemas).map(({ type, version }) => [type, version]),
)

function queueFact<T extends WorkflowQueueFact["type"]>(
  type: T,
  payload: Extract<WorkflowQueueFact, { type: T }>["payload"],
): WorkflowQueueFact {
  const version = registeredQueueFactVersions.get(type)
  if (version === undefined) throw new Error(`unregistered queue fact type ${type}`)
  return parseWorkflowQueueFact({ type, version, actor: "flywheel", payload })
}

const makeTempDir = temporaryDirectories()

function appendFact(store: LocalSqliteEventStore, sessionId: string, fact: WorkflowQueueFact): void {
  const aggregateId = `workflow:${sessionId}`
  if (store.countByAggregate(aggregateId) === 0) {
    store.append({
      aggregateId,
      type: "workflow.control.initialized",
      version: initializedWorkflowRoot.version,
      timestamp: Date.now(),
      actor: "flywheel",
      sessionId,
      payload: initializedWorkflowRoot.payload,
    })
  }
  store.append({
    aggregateId,
    type: fact.type,
    version: fact.version,
    timestamp: Date.now(),
    actor: fact.actor,
    sessionId,
    payload: fact.payload,
  })
}

const sampleAttempt = (id: string) => ({
  id,
  definitionId: id,
  briefId: `fly.${id}`,
  workflowDefinitionId: "wf",
  name: id,
  status: "pending" as const,
  writes: [],
  resumeRevertCount: 0,
})

const sampleMutation = {
  timestamp: 1,
  action: "insert",
  actor: "test",
  reason: "test",
  attemptIds: ["s1"],
}

describe("queue projection invariants", () => {
  test("rebuilds a tree that it cannot read once for overlapping live, replaying and one-shot reads", async () => {
    const events = storedWorkflowFacts([initializedWorkflowRoot, queueFact("queue.created", {
      rows: { attempts: [sampleAttempt("s1")], cursor: 0, status: "idle", mutationLog: [] },
    })])
    const source = asAsyncEventReadSurface(inMemoryEventReader(events))
    let aggregateReads = 0
    const reader = { ...source, readSlice: async (...args: Parameters<typeof source.readSlice>) => {
      if (args[0].types === undefined) {
        aggregateReads += 1
        if (aggregateReads === 1) events.push(...storedWorkflowFacts([
          buildWorkflowControlInitializedFact({
            ...startExecution(initializedWorkflowRoot.payload.control, initializedWorkflowRoot.payload.control.attempts[0]!.id, "running").control,
            aggregateSeq: 2,
          }),
        ], 2))
      }
      return source.readSlice(...args)
    } }
    const live = createLiveWorkflowView(reader, "session")
    const replaying = createReplayingWorkflowView(reader, "session")
    const [first, second, third] = await Promise.all([live.read(), replaying.read(), loadQueueSnapshotFromReader(reader, "session")])
    expect(first?.tree.nodes.map(({ kind }) => kind)).toEqual(["phase", "agent"])
    expect(first?.status).toBe("idle")
    expect(first?.attempts[0]?.status).toBe("pending")
    expect(first?.tree.nodes.some((node) => node.disposition === "running")).toBe(false)
    expect(second).toBe(first)
    expect(third).toBe(first)
    expect(aggregateReads).toBe(1)
    expect(await loadQueueSnapshotFromReader(reader, "session")).toBe(first)
    expect(aggregateReads).toBe(1)
    const next = storedWorkflowFacts([queueFact("queue.state.changed", { status: "paused", cursor: 0, maxAttempts: null })], 3)
    events.push(...next)
    await live.apply(next)
    const updated = await live.read()
    expect(updated).not.toBe(first)
    expect(aggregateReads).toBe(1)
    expect(await replaying.read()).toBe(updated)
    const tree = updated!.tree
    const current = storedWorkflowFacts([queueFact("queue.tree.changed", { tree })], 4)
    events.push(...current)
    await live.apply(current)
    expect((await live.read())?.tree).toEqual(tree)
    expect(aggregateReads).toBe(1)
  })
  test("queue.mutated before queue.created throws InvariantViolation kind=missing-producer-event", async () => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(makeTempDir("flywheel-queue-projection-"))))
    const sessionId = "queue-orphan-mutated"
    appendFact(store, sessionId, queueFact("queue.mutated", { mutation: sampleMutation }))

    let caught: unknown
    try {
      await createWorkflowQueueProjection(asAsyncEventReadSurface(store), sessionId).replay()
    } catch (err) {
      caught = err
    }
    store.close()

    expect(caught).toBeInstanceOf(InvariantViolation)
    if (!(caught instanceof InvariantViolation)) throw new TypeError("expected invariant violation")
    expect(caught.kind).toBe("missing-producer-event")
    expect(caught.eventType).toBe("queue.mutated")
  })

  test("step.status.changed for an unknown attempt id after queue.created throws InvariantViolation with the id in detail", async () => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(makeTempDir("flywheel-queue-projection-"))))
    const sessionId = "queue-unknown-step"
    appendFact(store, sessionId, queueFact("queue.created", {
      rows: { attempts: [sampleAttempt("s1")], cursor: 0, status: "idle", mutationLog: [] },
    }))
    appendFact(store, sessionId, queueFact("step.status.changed", { attemptId: "ghost-step", status: "running" }))

    let caught: unknown
    try {
      await createWorkflowQueueProjection(asAsyncEventReadSurface(store), sessionId).replay()
    } catch (err) {
      caught = err
    }
    store.close()

    expect(caught).toBeInstanceOf(InvariantViolation)
    if (!(caught instanceof InvariantViolation)) throw new TypeError("expected invariant violation")
    const violation = caught
    expect(violation.kind).toBe("missing-producer-event")
    expect(violation.eventType).toBe("step.status.changed")
    expect(violation.detail).toContain("ghost-step")
  })

  test("live queue view seeds once and folds pushed facts: same reference until apply, fresh queue after", async () => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(makeTempDir("flywheel-queue-projection-"))))
    const sessionId = "queue-live-view"
    appendFact(store, sessionId, queueFact("queue.created", {
      rows: { attempts: [sampleAttempt("s1")], cursor: 0, status: "idle", mutationLog: [] },
    }))

    const view = createLiveWorkflowView(asAsyncEventReadSurface(store), sessionId)
    const first = await view.read()
    expect(first?.status).toBe("idle")

    // read() is push-fed: nothing pushed, identical reference back.
    expect(await view.read()).toBe(first)

    const stored = store.append({
      aggregateId: `workflow:${sessionId}`,
      type: "step.status.changed",
      version: 2,
      timestamp: Date.now(),
      actor: "flywheel",
      sessionId,
      payload: { attemptId: "s1", status: "running" },
    })
    await view.apply(stored)
    const updated = await view.read()
    store.close()

    expect(updated).not.toBe(first)
    expect(updated?.attempts[0]?.status).toBe("running")
  })

  test("store onStored broadcast fires post-commit with the stored batch", () => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(makeTempDir("flywheel-queue-projection-"))))
    const sessionId = "queue-on-stored"
    const batches: number[] = []
    const unsubscribe = store.onStored((events) => { batches.push(events.length) })

    appendFact(store, sessionId, queueFact("queue.created", {
      rows: { attempts: [sampleAttempt("s1")], cursor: 0, status: "idle", mutationLog: [] },
    }))
    expect(batches).toEqual([1, 1])

    store.transaction(() => {
      appendFact(store, sessionId, queueFact("step.status.changed", { attemptId: "s1", status: "running", previousStatus: "pending" }))
      appendFact(store, sessionId, queueFact("step.status.changed", { attemptId: "s1", status: "completed", previousStatus: "running" }))
      // Nothing announced until the outer transaction commits.
      expect(batches).toEqual([1, 1])
    })
    expect(batches).toEqual([1, 1, 2])

    unsubscribe()
    appendFact(store, sessionId, queueFact("queue.deleted", {}))
    store.close()
    expect(batches).toEqual([1, 1, 2])
  })

  test("a step's timing comes from the times its status changed: the first start and the settlement", () => {
    // Timestamps follow the fact order: the initialized root is 1, the queue is 2.
    const events = storedWorkflowFacts([
      initializedWorkflowRoot,
      queueFact("queue.created", { rows: { attempts: [sampleAttempt("s1"), sampleAttempt("s2")], cursor: 0, status: "running", mutationLog: [] } }),
      queueFact("step.status.changed", { attemptId: "s1", status: "running", previousStatus: "pending" }),
      queueFact("step.status.changed", { attemptId: "s1", status: "pending", previousStatus: "running" }),
      queueFact("step.status.changed", { attemptId: "s1", status: "running", previousStatus: "pending" }),
      queueFact("step.status.changed", { attemptId: "s1", status: "completed", previousStatus: "running" }),
      queueFact("step.status.changed", { attemptId: "s2", status: "running", previousStatus: "pending" }),
    ])
    const [first, second] = loadQueueFromEvents(events)?.attempts ?? []
    expect([first?.startedAt, first?.completedAt]).toEqual([3, 6])
    expect([second?.startedAt, second?.completedAt]).toEqual([7, undefined])
  })

  test("the registered queue.created rejects an attempt row without resumeRevertCount", async () => {
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(makeTempDir("flywheel-queue-projection-"))))
    const sessionId = "queue-missing-resume-revert-count"
    const { resumeRevertCount: _omitted, ...invalidAttempt } = sampleAttempt("s1")
    store.append({
      aggregateId: `workflow:${sessionId}`,
      type: "workflow.control.initialized",
      version: initializedWorkflowRoot.version,
      timestamp: Date.now(),
      actor: "flywheel",
      sessionId,
      payload: initializedWorkflowRoot.payload,
    })
    store.append({
      aggregateId: `workflow:${sessionId}`,
      type: "queue.created", version: queueFact("queue.created", { rows: { attempts: [], cursor: 0, status: "idle", mutationLog: [] } }).version, actor: "flywheel",
      payload: { rows: { attempts: [invalidAttempt], cursor: 0, status: "idle", mutationLog: [] } },
      timestamp: Date.now(),
      sessionId,
    })

    await expect(loadQueueSnapshotFromReader(asAsyncEventReadSurface(store), sessionId)).rejects.toThrow(InvariantViolation)
    store.close()
  })

  test("replaying queue view sees a later commit without being rebuilt, and re-reads cost no fold", async () => {
    // The pull-fed sibling. A background lane holds one of these per session;
    // rebuilding instead replayed the whole aggregate from zero on every pass,
    // which is what spun one runtime for sixteen hours.
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(makeTempDir("flywheel-queue-projection-"))))
    const sessionId = "queue-replaying-view"
    appendFact(store, sessionId, queueFact("queue.created", {
      rows: { attempts: [sampleAttempt("s1")], cursor: 0, status: "idle", mutationLog: [] },
    }))

    const view = createReplayingWorkflowView(asAsyncEventReadSurface(store), sessionId)
    const first = await view.read()
    expect(first?.status).toBe("idle")
    // Nothing new committed: the decode memo holds, so the reference is stable.
    expect(await view.read()).toBe(first)

    // A commit this view was never told about, as another process would make.
    store.append({
      aggregateId: `workflow:${sessionId}`,
      type: "step.status.changed",
      version: 2,
      timestamp: Date.now(),
      actor: "flywheel",
      sessionId,
      payload: { attemptId: "s1", status: "running" },
    })

    const updated = await view.read()
    expect(updated).not.toBe(first)
    expect(updated?.attempts[0]?.status).toBe("running")
    store.close()
  })

  test.each(["cold", "replay", "apply"] as const)("newest recovered queue root bypasses old poison on %s", async (mode) => {
    const view = (attempts: readonly ReturnType<typeof sampleAttempt>[], status: "idle" | "paused") => [
      queueFact("queue.created", { rows: { attempts: [...attempts], cursor: 0, status, mutationLog: [] } }),
      queueFact("queue.tree.changed", { tree: plainAgentTree(attempts) }),
    ]
    const old = view([sampleAttempt("old")], "idle")
    const events = storedWorkflowFacts([initializedWorkflowRoot, ...old])
    const reader = inMemoryEventReader(events)
    const projectionReader = asAsyncEventReadSurface(reader)
    const held = mode === "cold" ? null : createWorkflowQueueProjection(projectionReader, "session")
    const snapshot = held ? queueFromProjection(await held.replay()) : null
    events.push({ ...storedWorkflowFacts(old, 3)[0]!, payload: {} })
    const recovered = recoveredWorkflowRoot(initializedWorkflowRoot.payload.control, 7)
    const batch = storedWorkflowFacts([recovered, ...view([sampleAttempt("new")], "paused")], 4)
    events.push(...batch)
    const projection = held ?? createWorkflowQueueProjection(projectionReader, "session")
    if (mode === "apply") await projection.apply(events.slice(3))
    const state = mode === "apply" ? projection.getState() : await projection.replay()
    expect(queueFromProjection(state)?.attempts.map(({ id }) => id)).toEqual(["new"])
    expect(projection.getPosition()).toBe(70)
    expect(createWorkflowQueueProjection(projectionReader, "session")).toBe(projection)
    const recoveredQueue = loadQueueFromEvents(events)
    expect(recoveredQueue).toEqual(queueFromProjection(state, events))
    expect(recoveredQueue?.status).toBe("paused")
    expect((await readWorkflowStatees(["session"], projectionReader)).statuses.get("session")).toBe("paused")
    if (snapshot) expect(snapshot.attempts.map(({ id }) => id)).toEqual(["old"])

    const next = storedWorkflowFacts([
      recoveredWorkflowRoot(initializedWorkflowRoot.payload.control, 10),
      ...view([], "paused"),
    ], 7)
    events.push(...next)
    if (mode === "apply") await projection.apply(next)
    expect(queueFromProjection(await projection.replay())?.attempts).toEqual([])
    expect(loadQueueFromEvents(events)?.attempts).toEqual([])
    expect(events[3]?.payload).toEqual({})
  })

  test.each([1, 99])("a malformed recovered root version %s fences every queue read", async (version) => {
    const events = storedWorkflowFacts([initializedWorkflowRoot, queueFact("queue.created", {
      rows: { attempts: [], cursor: 0, status: "idle", mutationLog: [] },
    })])
    const reader = inMemoryEventReader(events)
    const projectionReader = asAsyncEventReadSurface(reader)
    const held = createWorkflowQueueProjection(projectionReader, "session")
    // A recovery commits its root with the queue it starts from in one batch.
    const [recovered, companion] = storedWorkflowFacts([recoveredWorkflowRoot(initializedWorkflowRoot.payload.control, 4), queueFact("queue.created", {
      rows: { attempts: [], cursor: 0, status: "idle", mutationLog: [] },
    })], 2)
    const root: StoredFact = { ...recovered!, version, payload: {} }
    events.push(root, companion!)
    await expect(held.replay()).rejects.toThrow(InvariantViolation)
    await expect(held.apply([root, companion!])).rejects.toThrow(InvariantViolation)
    await expect(createWorkflowQueueProjection(asAsyncEventReadSurface(inMemoryEventReader(events)), "session").replay()).rejects.toThrow(InvariantViolation)
    expect(() => loadQueueFromEvents(events)).toThrow(InvariantViolation)
    expect((await readWorkflowStatees(["session"], projectionReader)).errors).toHaveLength(1)
  })

  /** The facts of a run of one parallel phase of `agents` agents, as the
   *  current build writes them. */
  async function parallelRun(agents: number): Promise<StoredFact[]> {
    const workflow = loadedWorkflow({
      id: "wide", name: "Wide",
      phases: [{ phase: "wide", agents: Array.from({ length: agents }, (_, index) => { const id = `a${String(index).padStart(2, "0")}`; return { agent: id, name: id, brief: "Run.", writes: [] } }) }],
    })
    const store = createMemoryStore(initialFacts(workflow))
    const host = testHost(store, {
      workflow,
      attemptRunner: { run: async (input, active) => ({ kind: "success", attemptId: input.attemptId, conversationId: active.conversationId, handoff: { summary: input.definitionId }, reassessment: null }) },
    })
    try {
      expect((await host.run()).kind).toBe("completed")
    } finally {
      await host.dispose()
    }
    return store.events
  }

  /** The history as builds before node changes wrote it: each batch that
   *  changed nodes stores the whole tree after its changes instead. Only the
   *  batches that `converts` selects are converted. */
  function wholeTreeHistory(events: readonly StoredFact[], converts: (batch: number) => boolean): StoredFact[] {
    let tree: WorkflowTree | undefined
    let batch = 0
    const result: StoredFact[] = []
    for (const [index, event] of events.entries()) {
      const fact = event.type.startsWith("queue.tree.") ? parseWorkflowQueueFact({ type: event.type, version: event.version, actor: event.actor, payload: event.payload }) : undefined
      if (fact?.type === "queue.tree.changed" && fact.version === 4) tree = fact.payload.tree
      if (fact?.type !== "queue.tree.node.changed") { result.push(event); continue }
      if (!tree) throw new Error("Expected a node change after a tree")
      const { currentAgentNodeId: _current, ...rest } = tree
      tree = { ...rest, nodes: tree.nodes.map((node) => node.id === fact.payload.node.id ? fact.payload.node : node), ...(fact.payload.currentAgentNodeId === null ? {} : { currentAgentNodeId: fact.payload.currentAgentNodeId }) }
      // The previous producer wrote one tree for each batch, after its last change.
      if (events[index + 1]?.type === "queue.tree.node.changed") { if (!converts(batch)) result.push(event); continue }
      if (converts(batch)) result.push({ ...event, type: "queue.tree.changed", version: 4, payload: { tree } })
      else result.push(event)
      batch += 1
    }
    return result
  }

  test("node changes, whole trees, mixed histories and recovery from an unreadable node produce the same view", async () => {
    const events = await parallelRun(4)
    expect(events.filter(({ type }) => type === "queue.tree.node.changed").length).toBeGreaterThan(0)
    const view = loadQueueFromEvents(events)
    expect(view?.tree.nodes.filter(({ kind }) => kind === "agent").map(({ disposition }) => disposition)).toEqual(["completed", "completed", "completed", "completed"])
    const previous = wholeTreeHistory(events, () => true)
    expect(previous.some(({ type }) => type === "queue.tree.node.changed")).toBe(false)
    expect(loadQueueFromEvents(previous)).toEqual(view)
    const mixed = wholeTreeHistory(events, (batch) => batch % 2 === 0)
    expect(new Set(mixed.flatMap(({ type }) => type.startsWith("queue.tree.") ? [type] : []))).toEqual(new Set(["queue.tree.changed", "queue.tree.node.changed"]))
    expect(loadQueueFromEvents(mixed)).toEqual(view)
    // The held projection folds the same facts to the same view.
    expect(await createReplayingWorkflowView(asAsyncEventReadSurface(inMemoryEventReader(mixed)), "session").read()).toEqual(view)

    // An unreadable node forces a rebuild from control.
    const last = events.findLastIndex(({ type }) => type === "queue.tree.node.changed")
    const stored = events[last]!
    const { node } = stored.payload
    if (typeof node !== "object" || node === null) throw new Error("expected a stored tree node")
    const damaged = events.with(last, { ...stored, payload: { ...stored.payload, node: { ...node, removedLaterField: "x" } } })
    expect(loadQueueFromEvents(damaged)).toEqual(view)
  })

  test("a commit stores the same tree nodes whatever the number of agents", async () => {
    /** The most tree nodes that one commit after the launch stored, and the
     *  most bytes of one stored node. The node changes of a commit are
     *  contiguous. Ids grow by a digit with the count, so bytes are bounded
     *  rather than equal. */
    const treePerCommit = async (agents: number) => {
      const events = await parallelRun(agents)
      expect(events.slice(initialFacts().length).some(({ type }) => type === "queue.tree.changed")).toBe(false)
      const commits: number[] = []
      let bytes = 0
      let previous: string | undefined
      for (const event of events) {
        if (event.type === "queue.tree.node.changed") {
          if (previous !== "queue.tree.node.changed") commits.push(0)
          commits[commits.length - 1]! += 1
          bytes = Math.max(bytes, JSON.stringify(event.payload).length)
        }
        previous = event.type
      }
      return { nodes: Math.max(...commits), bytes }
    }
    const [few, many] = [await treePerCommit(3), await treePerCommit(12)]
    expect(many.nodes).toBe(few.nodes)
    expect(many.bytes).toBeLessThan(few.bytes + 16)
  })
})
