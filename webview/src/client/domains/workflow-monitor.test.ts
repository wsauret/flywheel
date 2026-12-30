import assert from "node:assert/strict"
import { test } from "node:test"

import type { FrontendEvent, RuntimeQuery } from "../../../../src/protocol/runtime/app-service-types.js"
import type { FrontendAttempt, LoadedWorkflowView } from "../../../../src/protocol/session/workflow-view-protocol-types.js"
import { workflowLiveCursor, workflowViewCursor } from "../../../../src/protocol/modules/workflows.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { fakeLanes } from "../../../../tests/helpers/fake-lanes.js"
import { plainAgentTree } from "../../../../tests/helpers/workflow-view.js"
import { hold, IDLE } from "../../../../src/protocol/runtime/reading.js"
import { createWorkflowInspections, planOf, type WorkflowReading } from "../../modules/workflows/inspection.js"

const settle = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve)
  })

const attempt = (name: string, status: FrontendAttempt["status"]): FrontendAttempt => ({ id: name, definitionId: name, briefId: `fly.${name}`, name, status })

function view(attempts: readonly FrontendAttempt[], state: LoadedWorkflowView["state"] = "running"): LoadedWorkflowView {
  return { attempts, attemptsStatus: "loaded", state, tree: plainAgentTree(attempts) }
}

test("a workflow ignores stale patches, advances its attempts in order, then clears on removal", async () => {
  const listeners = new Set<(event: FrontendEvent) => void>()
  const initial = view([attempt("plan", "running")])
  const connection = fakeRuntimeConnection({
    queries: {
      workflowDetail: () => ({ snapshotPosition: 100, view: null }),
      workflowViewSnapshot: () => ({ snapshotPosition: 100, view: initial }),
      workflowLiveSnapshot: () => ({ snapshotPosition: 100, view: null }),
    },
  }, {
    ...fakeLanes().client,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  })
  const inspections = createWorkflowInspections(connection)
  let reading: WorkflowReading | undefined
  inspections.subscribe("run", next => { reading = next })
  const emit = (event: FrontendEvent) => { for (const listener of listeners) listener(event) }
  const cursor = workflowViewCursor("run")
  try {
    await settle()
    emit({ type: "patch", patch: { cursor, position: 99, prevPosition: 98, payload: { kind: "workflow_view.updated", workflowView: view([], "idle") } } })
    assert.deepEqual(reading && planOf(reading), initial)
    const updated = view([attempt("plan", "completed"), attempt("build", "running")])
    emit({ type: "patch", patch: { cursor, position: 101, prevPosition: 100, payload: { kind: "workflow_view.updated", workflowView: updated } } })
    assert.deepEqual(reading && planOf(reading), updated)
    emit({ type: "patch", patch: { cursor, position: 102, prevPosition: 101, payload: { kind: "workflow_view.removed" } } })
    assert.equal(reading && planOf(reading), undefined)
  } finally { inspections.dispose() }
})

test("passive workflow readers share run cursors, never hold a session, apply live patches, and leave a reading that a return shows complete without a read", async () => {
  const listeners = new Set<(event: FrontendEvent) => void>()
  const reads: RuntimeQuery[] = []
  const running = { attemptId: "a", sessionId: "member", operations: 1, duration: 0, revision: 1 }
  // A passive reader reads only these three, and never dispatches: the fake
  // connection refuses every other query and every mutation.
  const connection = fakeRuntimeConnection({
    onQuery: (query) => { reads.push(query) },
    queries: {
      workflowDetail: (query) => { assert.equal(query.workflowId, "run"); return { snapshotPosition: 4, view: null } },
      workflowViewSnapshot: (query) => { assert.equal(query.workflowId, "run"); return { snapshotPosition: 4, view: view([attempt("plan", "running")]) } },
      workflowLiveSnapshot: (query) => { assert.equal(query.workflowId, "run"); return { snapshotPosition: 4, view: { agents: [running] } } },
    },
  }, {
    ...fakeLanes().client,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  })
  const inspections = createWorkflowInspections(connection)
  let reading: WorkflowReading | undefined
  const first = inspections.subscribe("run", next => { reading = next })
  const second = inspections.subscribe("run", () => {})
  try {
    await settle()
    assert.deepEqual(reads.map(query => query.type).sort(), ["workflowDetail", "workflowLiveSnapshot", "workflowViewSnapshot"].sort())
    assert.deepEqual(reading?.live, [running])
    const parked = { ...running, interruptedAt: 9, revision: 2 }
    const live = (agent: typeof running, position: number): FrontendEvent => ({ type: "patch", patch: { cursor: workflowLiveCursor("run"), position, prevPosition: position - 1, payload: { kind: "workflow_live.changed", agents: [agent] } } })
    for (const listener of listeners) listener(live(parked, 5))
    assert.deepEqual(reading?.live, [parked])
    first()
    second()
    const resumed = { ...running, operations: 2, revision: 3 }
    for (const listener of listeners) listener(live(resumed, 6))
    assert.deepEqual(reading?.live, [parked], "a released reader hears nothing")
    const returned: WorkflowReading[] = []
    inspections.subscribe("run", next => { returned.push(next) })
    assert.deepEqual(returned, [{ detail: undefined, plan: hold(IDLE, "run", { kind: "ready", value: view([attempt("plan", "running")]) }), live: [resumed] }])
    await settle()
    assert.equal(reads.length, 3)
  } finally { inspections.dispose() }
  assert.equal(listeners.size, 0)
})

