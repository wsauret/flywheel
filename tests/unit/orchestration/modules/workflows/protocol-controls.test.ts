import { describe, expect, jest, test } from "bun:test"
import type { WorkflowController } from "../../../../../src/orchestration/workflow-host/lifecycle/controller.js"
import { WHOLE_WORKFLOW, type WorkflowDeliveryAddress } from "../../../../../src/orchestration/session/conversation/addressed-workflow-messages.js"
import { flattenWorkflowView } from "../../../../../src/workflows/vm/view/view-flatten.js"
import { queueFactsForState } from "../../../../../src/workflows/view/view-diff.js"
import { buildWorkflowControlInitializedFact } from "../../../../../src/workflows/control-facts/family.js"
import { buildContextInputSeededFact } from "../../../../../src/workflows/context-bundle/context-facts.js"
import { createMemoryStore } from "../../../workflows/vm/host-test-support.js"
import { fourLaneControl, wideBindings } from "../../../workflows/vm/_tree-fixtures.js"
import { fakeManager, fakeSessionStore, runtimeSupervisor, workflowController, workflowProtocol } from "../../app-service/app-service-doubles.js"
import { RESUME_DEADLINE_MS } from "../../../../../src/orchestration/session/control/resume-deadline.js"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { registerLiveWorkflowControl } from "../../../../../src/orchestration/session/control/live-session-control.js"
import { EARLIER_AGENT_SESSION_REFUSAL } from "../../../../../src/orchestration/session/control/messaging/workflow-addressing.js"
import type { Session } from "../../../../../src/orchestration/session/metadata/schemas.js"

type ControlOverrides = Partial<Pick<WorkflowController, "resumeWorkflow" | "restartWorkflow">>

/** The workflows module protocol with a fake controller and supervisor. */
function controls(options: { readonly controller?: ControlOverrides; readonly interrupt?: (sessionId: string, address?: WorkflowDeliveryAddress) => Promise<boolean>; readonly store?: ReturnType<typeof createMemoryStore>; readonly sessions?: ReadonlyMap<string, Session> } = {}) {
  const fallback = workflowController(fakeSessionStore(new Map()), fakeManager())
  return workflowProtocol({
    controller: { ...fallback, resumeWorkflow: async (sessionId) => ({ kind: "resumed", sessionId }), restartWorkflow: async (sessionId) => ({ kind: "restarted", sessionId }), ...options.controller },
    supervisor: runtimeSupervisor({ interruptSession: async (sessionId, _by, address) => options.interrupt?.(sessionId, address) ?? true }),
    ...(options.store === undefined ? {} : { store: options.store }),
    manager: fakeManager({ read: async (sessionId) => options.sessions?.get(sessionId) ?? null }),
  })
}

function queueStore(queue: ReturnType<typeof flattenWorkflowView>, control: ReturnType<typeof fourLaneControl>) {
  const queueFacts = queueFactsForState(null, queue)
  return createMemoryStore([
    buildWorkflowControlInitializedFact({ ...control, aggregateSeq: queueFacts.length + 1 }),
    buildContextInputSeededFact("wf-targets", "Survey every target."),
    ...queueFacts,
  ].map((fact) => ({
    ...fact, aggregateId: "workflow:wf-targets", sessionId: "wf-targets", timestamp: 1,
  })))
}

/** The session of one agent of the workflow `wf-targets`. */
function memberSession(attemptId: string): Session {
  return {
    kind: "workflow-agent", command: "workflow-agent", conversationId: `conversation-${attemptId}`, label: "agent", lifecycleState: "active",
    lastUpdated: "2026-12-24T00:00:00.000Z", launchedFrom: { parentSessionId: "chat", toolUseId: "launch" }, workflowMembership: { kind: "attempt", workflowId: "wf-targets", attemptId },
  }
}

describe("workflows module protocol controls", () => {
  test("resume and interrupt resolve targets once and refuse invalid targets before acting", async () => {
    const control = fourLaneControl()
    const queue = flattenWorkflowView(control, wideBindings)
    const resumed: WorkflowDeliveryAddress[] = []
    const interrupted: (WorkflowDeliveryAddress | undefined)[] = []
    const protocol = controls({
      store: queueStore(queue, control),
      controller: { resumeWorkflow: async (sessionId, address = WHOLE_WORKFLOW) => { resumed.push(address); return { kind: "resumed", sessionId } } },
      interrupt: async (_sessionId, address) => { interrupted.push(address); return true },
    })
    for (const targets of [["t2"], undefined, []]) {
      const addressed = targets === undefined ? {} : { targets }
      expect(await protocol.mutate({ type: "workflow.resume", workflowId: "wf-targets", ...addressed })).toEqual({ ok: true })
      expect(await protocol.mutate({ type: "workflow.interrupt", workflowId: "wf-targets", ...addressed })).toEqual({ kind: "interrupt", interrupted: true })
    }
    expect(resumed[0]).toEqual({ addressedTo: [{ _tag: "item", listNodeId: "input-mapped:node:1", itemNodeId: "input-mapped:node:1:item:2", key: "t2" }], label: "item t2" })
    expect(resumed.slice(1)).toEqual([WHOLE_WORKFLOW, WHOLE_WORKFLOW])
    expect(interrupted).toEqual(resumed)
    for (const target of ["unknown", "t1"]) {
      const resume = await protocol.mutate({ type: "workflow.resume", workflowId: "wf-targets", targets: [target] })
      const interrupt = await protocol.mutate({ type: "workflow.interrupt", workflowId: "wf-targets", targets: [target] })
      if (resume.ok || interrupt.interrupted) throw new Error("Invalid targets reached control")
      expect(interrupt.reason).toBe(resume.error)
      expect(interrupt.reason).toContain("- t2 |")
    }
    // A second list whose item has the same key makes the key ambiguous.
    const second = (id: string) => `second:${id}`
    const duplicate = { ...queue, tree: { ...queue.tree, nodes: [
      ...queue.tree.nodes,
      ...queue.tree.nodes.filter(({ id }) => id.startsWith("input-mapped:node:1")).map((node) => {
        const moved = { ...node, id: second(node.id), parentId: node.parentId === null ? null : second(node.parentId) }
        if (moved.kind === "phase" && moved.list !== undefined) return { ...moved, list: { ...moved.list, id: second(moved.list.id) } }
        if (moved.kind === "agent" && moved.item !== undefined) return { ...moved, item: { ...moved.item, nodeId: second(moved.item.nodeId) } }
        return moved
      }),
    ] } }
    for (const [store, reason] of [[queueStore(duplicate, control), "more than one"], [createMemoryStore([]), "no workflow queue"]] as const) {
      const unavailable = controls({ store, controller: { resumeWorkflow: async () => { throw new Error("Unavailable targets reached resume") } }, interrupt: async () => { throw new Error("Unavailable targets reached interrupt") } })
      const resume = await unavailable.mutate({ type: "workflow.resume", workflowId: "wf-targets", targets: ["t2"] })
      const interrupt = await unavailable.mutate({ type: "workflow.interrupt", workflowId: "wf-targets", targets: ["t2"] })
      if (resume.ok || interrupt.interrupted) throw new Error("Unavailable targets reached control")
      expect(interrupt.reason).toBe(resume.error)
      expect(interrupt.reason).toContain(reason)
    }
    expect(resumed).toHaveLength(3)
    expect(interrupted).toHaveLength(3)
  })

  // PI-INTERACTION-044: Resume in an agent's own view continues that agent
  // alone, so it is the Resume of the workflow with that agent as its target.
  test("a Resume of an agent's session resumes the workflow for that agent alone", async () => {
    const control = fourLaneControl()
    const resumed: Parameters<WorkflowController["resumeWorkflow"]>[] = []
    const protocol = controls({
      store: queueStore(flattenWorkflowView(control, wideBindings), control),
      sessions: new Map([["member", memberSession("input-mapped:node:1:item:2:phase:1:attempt:1")]]),
      controller: { resumeWorkflow: async (...call) => { resumed.push(call); return { kind: "resumed", sessionId: call[0] } } },
    })
    expect(await protocol.resume("workflow-agent", "member")).toEqual({ ok: true })
    expect(await protocol.mutate({ type: "workflow.resume", workflowId: "wf-targets", targets: ["t2"] })).toEqual({ ok: true })
    const [own, targeted] = resumed
    expect(resumed).toHaveLength(2)
    expect(own?.[0]).toBe("wf-targets")
    expect(own?.[1]).toEqual({ addressedTo: [{ _tag: "item", listNodeId: "input-mapped:node:1", itemNodeId: "input-mapped:node:1:item:2", key: "t2" }], label: "item t2" })
    expect(own?.[1]).toEqual(targeted?.[1])
    expect(own?.[2]).toMatchObject({ explicit: "person" })
  })

  test("a Resume of a session that is no current agent of its workflow is refused before the workflow resumes", async () => {
    const control = fourLaneControl()
    const queue = flattenWorkflowView(control, wideBindings)
    const attemptId = "input-mapped:node:1:item:2:phase:1:attempt:1"
    // A retry replaced the attempt, so the agent runs in another session.
    const retried = { ...queue, tree: { ...queue.tree, nodes: queue.tree.nodes.map((node) => node.kind === "agent" && node.currentAttemptId === attemptId ? { ...node, currentAttemptId: "input-mapped:node:1:item:2:phase:1:attempt:2" } : node) } }
    const protocol = controls({
      store: queueStore(retried, control),
      sessions: new Map<string, Session>([
        ["earlier", memberSession(attemptId)],
        ["chat", { kind: "chat", command: "chat", executionCwd: "/workspace", conversationId: "chat-conversation", label: "chat", lifecycleState: "active", lastUpdated: "2026-12-24T00:00:00.000Z" }],
      ]),
      controller: { resumeWorkflow: async () => { throw new Error("A refused session reached resume") } },
    })
    for (const sessionId of ["earlier", "chat", "gone"]) {
      expect(await protocol.resume("workflow-agent", sessionId)).toEqual({ ok: false, error: EARLIER_AGENT_SESSION_REFUSAL })
    }
  })

  test("an interrupt of named targets of a live run cuts them before any store read", async () => {
    const control = fourLaneControl()
    const queue = flattenWorkflowView(control, wideBindings)
    const memory = queueStore(queue, control)
    let reads = 0
    const store = { ...memory, readTolerant: (...args: Parameters<typeof memory.readTolerant>) => { reads += 1; return memory.readTolerant(...args) }, read: (...args: Parameters<typeof memory.read>) => { reads += 1; return memory.read(...args) } }
    const cut: { readonly label: string | undefined; readonly reads: number }[] = []
    const protocol = controls({ store, interrupt: async (_sessionId, address) => { cut.push({ label: address?.label, reads }); return true } })
    const unregister = registerLiveWorkflowControl(asAsyncEventReadSurface(store), {
      kind: "workflow", workflowId: "wf-targets", view: queue, handBackMember: async () => false, memberHost: async () => undefined, state: async () => "running",
      deliver: async () => ({ status: "refused", reason: "settled" }), notify: async () => false,
    })
    try {
      reads = 0
      expect(await protocol.mutate({ type: "workflow.interrupt", workflowId: "wf-targets", targets: ["t2"] })).toEqual({ kind: "interrupt", interrupted: true })
      expect(cut).toEqual([{ label: "item t2", reads: 0 }])
      const refused = await protocol.mutate({ type: "workflow.interrupt", workflowId: "wf-targets", targets: ["t3"] })
      expect(refused).toMatchObject({ interrupted: false, reason: expect.stringContaining("t3 has not started") })
    } finally { unregister() }
  })

  test("interrupt reports when the foreground session was idle", async () => {
    expect(await controls({ interrupt: async () => false }).mutate({ type: "workflow.interrupt", workflowId: "idle-flow" })).toEqual({ kind: "interrupt", interrupted: false })
  })

  // A Resume of a run that runs and has nothing waiting changes nothing, and
  // the person hears that, not an error (PI-AGENT-141).
  test("resume distinguishes a running workflow from a refusal and preserves the controller's reason", async () => {
    expect(await controls({ controller: { resumeWorkflow: async (sessionId) => ({ kind: "already_running", sessionId }) } }).mutate({ type: "workflow.resume", workflowId: "wf-1" })).toEqual({ ok: true, nothingToResume: true })
    for (const refusal of [
      { kind: "recovery_required", message: "This workflow's saved progress has a damaged record. Restart runs it again from its recorded request." },
      { kind: "malformed_state", message: "This workflow's saved progress was written by a newer version of Flywheel. The workflow remains paused." },
      { kind: "unavailable", message: "resuming the debug workflow is unavailable: workflows is disabled" },
    ] as const) {
      expect(await controls({ controller: { resumeWorkflow: async () => refusal } }).mutate({ type: "workflow.resume", workflowId: "wf-1" })).toEqual({ ok: false, error: refusal.message })
    }
  })

  // A person's Resume answers within one minute: withdrawn, naming its wait,
  // before the controller's commit point, and accepted and starting after
  // it, which the answer keeps for the client (PI-AGENT-140).
  test("answers a person's Resume at its one-minute deadline as withdrawn before the commit point and as accepted after it", async () => {
    const never = new Promise<never>(() => {})
    jest.useFakeTimers()
    try {
      for (const [committed, answer] of [
        [false, { ok: false, error: "The Resume was withdrawn after one minute while it waited on the workflow's admission. Nothing changed. Resume again once that is done." }],
        [true, { ok: true, starting: true }],
      ] as const) {
        const waiting = Promise.withResolvers<void>()
        const resumed = controls({ controller: { resumeWorkflow: async (_sessionId, _address, start) => {
          const window = start && "explicit" in start ? start.window : undefined
          if (!window) throw new Error("A person's Resume has a deadline window")
          if (committed) window.commit()
          waiting.resolve()
          return committed ? never : window.wait("the workflow's admission", never)
        } } }).mutate({ type: "workflow.resume", workflowId: "wf-1" })
        await waiting.promise
        jest.advanceTimersByTime(RESUME_DEADLINE_MS)
        expect(await resumed).toEqual(answer)
      }
    } finally {
      jest.useRealTimers()
    }
  })

  test("restart runs the workflow again, or reports why it cannot start again", async () => {
    const restarts: string[] = []
    expect(await controls({ controller: { restartWorkflow: async (sessionId) => { restarts.push(sessionId); return { kind: "restarted", sessionId } } } }).mutate({ type: "workflow.restart", workflowId: "wf-1" })).toEqual({ ok: true })
    expect(restarts).toEqual(["wf-1"])
    const message = "This workflow's saved progress has no starting record. The workflow remains paused because its committed work cannot be proved, so Restart cannot run it again."
    expect(await controls({ controller: { restartWorkflow: async () => ({ kind: "failed", message }) } }).mutate({ type: "workflow.restart", workflowId: "wf-1" })).toEqual({ ok: false, error: message })
  })
})
