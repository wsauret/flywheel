import assert from "node:assert/strict"
import { test } from "node:test"

import type { FrontendEvent, RuntimeQuery } from "../../../../src/protocol/runtime/app-service-types.js"
import type { FrontendAttempt, LoadedWorkflowView } from "../../../../src/protocol/session/workflow-view-protocol-types.js"
import { workflowLiveCursor, workflowViewCursor } from "../../../../src/protocol/modules/workflows.js"
import { MODULE_DOMAIN_BINDINGS } from "../../../../src/protocol/client/modules/module-domain.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { createModuleDomainMonitor } from "./module-domain-monitor.js"
import { fakeLanes } from "../../../../tests/helpers/fake-lanes.js"
import { plainAgentTree } from "../../../../tests/helpers/workflow-view.js"
import { createWorkflowInspections, type WorkflowReading } from "../../modules/workflows/inspection.js"

const SESSION = "s1"
const settle = () =>
  new Promise<void>((resolve) => {
    setImmediate(resolve)
  })

const attempt = (name: string, status: FrontendAttempt["status"]): FrontendAttempt => ({ id: name, definitionId: name, briefId: `fly.${name}`, name, status, history: [] })

function view(attempts: readonly FrontendAttempt[], state: LoadedWorkflowView["state"] = "running"): LoadedWorkflowView {
  return { attempts, attemptsStatus: "loaded", state, tree: plainAgentTree(attempts) }
}

test("a workflow ignores stale patches, advances its attempts in order, then clears on removal", async () => {
  const listeners = new Set<(event: FrontendEvent) => void>()
  const initial = view([attempt("plan", "running")])
  const connection = fakeRuntimeConnection({
    queries: { workflowViewSnapshot: () => ({ snapshotPosition: 100, view: initial }) },
  }, {
    ...fakeLanes().client,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  })
  const monitor = createModuleDomainMonitor({ binding: MODULE_DOMAIN_BINDINGS.workflow_view, connection, ownerId: SESSION })
  const emit = (event: FrontendEvent) => { for (const listener of listeners) listener(event) }
  const cursor = workflowViewCursor(SESSION)
  try {
    await settle()
    emit({ type: "patch", patch: { cursor, position: 99, prevPosition: 98, payload: { kind: "workflow_view.updated", workflowView: view([], "idle") } } })
    assert.deepEqual(monitor.view, initial)
    const updated = view([attempt("plan", "completed"), attempt("build", "running")])
    emit({ type: "patch", patch: { cursor, position: 101, prevPosition: 100, payload: { kind: "workflow_view.updated", workflowView: updated } } })
    assert.deepEqual(monitor.view, updated)
    emit({ type: "patch", patch: { cursor, position: 102, prevPosition: 101, payload: { kind: "workflow_view.removed" } } })
    assert.equal(monitor.view, null)
  } finally { monitor.dispose() }
})

test("passive workflow readers share run cursors, never hold a session, apply live patches, and release the final subscription", async () => {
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
    assert.equal(listeners.size, 3)
    assert.deepEqual(reading?.live, [running])
    const parked = { ...running, interruptedAt: 9, revision: 2 }
    const event: FrontendEvent = { type: "patch", patch: { cursor: workflowLiveCursor("run"), position: 5, prevPosition: 4, payload: { kind: "workflow_live.changed", agents: [parked] } } }
    for (const listener of listeners) listener(event)
    assert.deepEqual(reading?.live, [parked])
    first()
    assert.equal(listeners.size, 3)
    second()
    assert.equal(listeners.size, 0)
  } finally { inspections.dispose() }
})

