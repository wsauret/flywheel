import { expect, test } from "bun:test"
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types"
import { createWorkflowAgentInputs } from "../../../../src/orchestration/workflow-host/execution/agent-inputs"
import type { WorkflowWake } from "../../../../src/orchestration/workflow-host/runner-types"
import { WHOLE_WORKFLOW } from "../../../../src/orchestration/session/conversation/addressed-workflow-messages"
import { startedAgents } from "../../../../src/workflows/vm/host/host-commit-controller"
import { flattenWorkflowView } from "../../../../src/workflows/vm/view/view-flatten"
import { startNext, wideControl, wideBindings } from "../../workflows/vm/_tree-fixtures"
import { createMemoryStore } from "../../workflows/vm/host-test-support"

const item = (ordinal: number) => ({
  addressedTo: [{ _tag: "item" as const, listNodeId: "input-mapped:node:1", itemNodeId: `input-mapped:node:1:item:${ordinal}`, key: `t${ordinal}` }] as const,
  label: `item t${ordinal}`,
})

function fixture(wake: WorkflowWake = WHOLE_WORKFLOW) {
  const attempts = startedAgents(flattenWorkflowView(startNext(startNext(wideControl(2))), wideBindings))
  const inputs = createWorkflowAgentInputs({ sessionId: "session", store: asAsyncEventReadSurface(createMemoryStore([])), wake, runningAgents: () => attempts.map(({ agent }) => agent) })
  const open = (index: number, by?: "person" | "agent" | "runtime") => {
    const attempt = attempts[index]!
    const input = inputs.open(attempt)
    input.initialize(attempt.agent, by === undefined ? undefined : { end: { reason: "paused", pausedBy: by }, recorded: true }, 25)
    return input
  }
  return { inputs, open, attempts }
}

test("targeted Resume leaves the sibling's cut and budget untouched before generation opening", () => {
  const { inputs, open, attempts } = fixture()
  const a = open(0)
  const b = open(1)
  inputs.interrupt(WHOLE_WORKFLOW, "person")
  expect(a.cut?.by).toBe("person")
  expect(b.cut?.by).toBe("person")
  expect(b.turnBudgetOverride()).toBeUndefined()
  inputs.replaceTurnBudget(inputs.reached(item(2)), 12)
  expect(inputs.resume(item(2))).toEqual([attempts[1]!.attemptId])
  expect(b.turnBudgetOverride()).toEqual({ revision: 1, calls: 12 })
  expect(a.turnBudgetOverride()).toBeUndefined()
  expect(a.cut?.by).toBe("person")
  expect(b.cut).toBeUndefined()
  expect(a.queue.drainPending()).toBeNull()
  expect(b.queue.drainPending()).toMatchObject({ kind: "resume" })
  expect(inputs.resume(item(2))).toEqual([])
  expect(inputs.resume(item(1))).toEqual([attempts[0]!.attemptId])
  expect(a.cut).toBeUndefined()
  expect(inputs.pendingCut(item(1))).toBeUndefined()
  expect(inputs.pendingCut(item(2))).toBeUndefined()
  expect(inputs.pendingCut(WHOLE_WORKFLOW)).toBeUndefined()
  expect(inputs.state).toBe("running")
  inputs.replaceTurnBudget(inputs.reached(item(2)), "none")
  expect(b.turnBudgetOverride()).toEqual({ revision: 2, calls: undefined })
})

test("a handing-off workflow member admits no further direction or control, while its sibling still reads input", () => {
  const { inputs, open, attempts } = fixture()
  const a = open(0)
  const b = open(1)
  a.queue.handoffStarted()
  expect(inputs.stateOf(attempts[0]!.attemptId)).toBe("handing_off")
  expect(a.resumeFromParent()).toBe(false)
  expect(a.resumeFromPerson()).toBe(false)
  expect(a.interrupt("person")).toBe(false)
  expect(inputs.interrupt(item(1), "person")).toBe(false)
  expect(inputs.pendingCut(item(1))).toBeUndefined()
  expect(inputs.stateAt(item(1))).not.toBe("interrupted")
  expect(inputs.deliver({ text: "direction", dispatchIds: ["direction"] }, { status: "delivered", startsTurn: false }, WHOLE_WORKFLOW)).toEqual([attempts[1]!.attemptId])
  expect(inputs.notify({ key: "notice", text: "result" })).toBe(true)
  expect(inputs.compact()).toBe(true)
  expect(a.queue.drainPending()).toBeNull()
  expect(b.queue.drainPending()).toMatchObject({ text: "direction" })
  expect(b.queue.drainPending()).toMatchObject({ text: "result" })
  expect(b.queue.drainPending()).toMatchObject({ kind: "compact" })
  b.queue.handoffStarted()
  expect(inputs.notify({ text: "late" })).toBe(false)
  expect(inputs.compact()).toBe(false)
  expect(inputs.interrupt(WHOLE_WORKFLOW, "person")).toBe(false)
  expect(inputs.pendingCut(WHOLE_WORKFLOW)).toBeUndefined()
})

test("private parent hand-back resumes exactly the asking member, never its sibling or a person cut", () => {
  const { inputs, open } = fixture()
  const a = open(0)
  const b = open(1)
  inputs.interrupt(WHOLE_WORKFLOW, "agent")
  expect(a.resumeFromParent()).toBe(true)
  expect(a.cut).toBeUndefined()
  expect(b.cut?.by).toBe("agent")
  expect(a.queue.drainPending()).toMatchObject({ kind: "resume" })
  expect(b.queue.drainPending()).toBeNull()
  inputs.interrupt(item(1), "person")
  expect(a.resumeFromParent()).toBe(false)
  expect(a.cut?.by).toBe("person")
  expect(a.resumeFromPerson()).toBe(true)
  expect(a.cut).toBeUndefined()
  expect(b.cut?.by).toBe("agent")
  expect(inputs.interrupt(item(1), "person")).toBe(true)
})

test.each([true, false])("person authority wins overlapping pending cuts in either order: %s", (personFirst) => {
  const { inputs, open } = fixture()
  inputs.interrupt(personFirst ? item(1) : WHOLE_WORKFLOW, personFirst ? "person" : "agent")
  inputs.interrupt(personFirst ? WHOLE_WORKFLOW : item(1), personFirst ? "agent" : "person")
  const a = open(0)
  const b = open(1)
  expect(a.cut?.by).toBe("person")
  expect(b.cut?.by).toBe("agent")
  inputs.resume(item(2))
  expect(a.cut?.by).toBe("person")
  expect(b.cut).toBeUndefined()
})

test("initialization records uncut evidence and restores only non-reached control parks", () => {
  const { inputs, open, attempts } = fixture(item(2))
  const a = inputs.open(attempts[0]!)
  expect(inputs.evidence(attempts[0]!.attemptId)).toBeUndefined()
  a.initialize(attempts[0]!.agent, { end: { reason: "paused", pausedBy: "person" }, recorded: true }, 25)
  const b = open(1, "person")
  expect(a.cut).toEqual({ by: "person", timestamp: 25 })
  expect(b.cut).toBeUndefined()
  expect(inputs.evidence(attempts[1]!.attemptId)).toEqual({ cut: undefined })
  inputs.resume(item(1))
  expect(a.cut).toBeUndefined()
  expect(a.takeOpeningInterrupt()).toBeUndefined()
})

test("an exit wake preserves each control park, and an exit cannot downgrade parent or person authority", () => {
  const { inputs, open } = fixture("exit")
  const a = open(0, "person")
  const b = open(1, "agent")
  expect(a.interrupt("agent")).toBe(false)
  expect(a.interrupt("exit")).toBe(false)
  expect(b.interrupt("exit")).toBe(false)
  expect(a.takeOpeningInterrupt()).toEqual({ by: "person", timestamp: 25 })
  expect(b.takeOpeningInterrupt()).toEqual({ by: "agent", timestamp: 25 })
  expect(inputs.resume(WHOLE_WORKFLOW)).toHaveLength(2)
  expect(a.interruptionToRecord()).toBe("person")
  expect(b.interruptionToRecord()).toBe("agent")
  a.resumed()
  expect(a.takeOpeningInterrupt()).toBeUndefined()
})

test("a capacity wake of a live run continues each named agent the runtime cut, and keeps a person's cut and every agent it does not name", () => {
  const conversation = (index: number) => `conversation-${index}`
  const attempts = startedAgents(flattenWorkflowView(startNext(startNext(startNext(wideControl(3)))), wideBindings))
  // The run a capacity wake of another agent started, so each agent here keeps the cut it ended with.
  const inputs = createWorkflowAgentInputs({ sessionId: "session", store: asAsyncEventReadSurface(createMemoryStore([])), wake: { capacity: new Set(["earlier"]) }, runningAgents: () => attempts.map(({ agent }) => agent) })
  const [runtimeCut, personCut, unnamed] = ([["runtime", 0], ["person", 1], ["runtime", 2]] as const).map(([by, index]) => {
    const attempt = attempts[index]!
    const input = inputs.open({ attemptId: attempt.attemptId, conversationId: conversation(index) })
    input.initialize(attempt.agent, { end: { reason: "paused", pausedBy: by }, recorded: true }, 25)
    return input
  })
  expect(runtimeCut!.cut?.by).toBe("runtime")

  expect([...inputs.continueCapacity(new Set([conversation(0), conversation(1), "not-opened"]))]).toEqual([conversation(0)])
  expect(runtimeCut!.cut).toBeUndefined()
  expect(runtimeCut!.queue.drainPending()).toMatchObject({ kind: "resume" })
  expect(personCut!.cut?.by).toBe("person")
  expect(personCut!.queue.drainPending()).toBeNull()
  expect(unnamed!.cut?.by).toBe("runtime")
  expect(unnamed!.queue.drainPending()).toBeNull()
  // An agent that runs already continues.
  expect([...inputs.continueCapacity(new Set([conversation(0)]))]).toEqual([conversation(0)])
  expect(runtimeCut!.queue.drainPending()).toBeNull()
})

test("an opened agent holds its one cut itself, and a cut waits only for an agent that has not opened", () => {
  const { inputs, open } = fixture()
  const a = open(0)
  expect(a.interrupt("person")).toBe(true)
  expect(inputs.interrupt(item(1), "person")).toBe(false)
  expect(inputs.hasPending(WHOLE_WORKFLOW)).toBe(false)
  expect(inputs.interrupt(WHOLE_WORKFLOW, "person")).toBe(true)
  expect([inputs.hasPending(item(1)), inputs.hasPending(item(2))]).toEqual([false, true])
  expect(inputs.interrupt(WHOLE_WORKFLOW, "person")).toBe(false)
  const b = open(1)
  expect(b.cut?.by).toBe("person")
  expect(inputs.hasPending(WHOLE_WORKFLOW)).toBe(false)
  inputs.resume(WHOLE_WORKFLOW)
  expect([a.cut, b.cut]).toEqual([undefined, undefined])
})

test("an interrupt that lands as an attempt ends, so that no loop parks on it, cuts the agent's next attempt", () => {
  const { inputs, open, attempts } = fixture()
  const ending = open(0)
  expect(ending.interrupt("person")).toBe(true)
  ending.release()
  expect(inputs.saving(() => true)).toBe(true)
  const retry = inputs.open({ attemptId: "retry", conversationId: "retry-conversation" })
  retry.initialize(attempts[0]!.agent, undefined)
  expect(retry.takeOpeningInterrupt()?.by).toBe("person")
})

test("an interrupt that lands as an agent's last attempt ends leaves nothing pending once the agent finished", () => {
  const { inputs, open, attempts } = fixture()
  const ending = open(0)
  ending.interrupt("person")
  ending.release()
  expect(inputs.pendingCut(WHOLE_WORKFLOW)?.by).toBe("person")
  inputs.releaseFinished(new Set([attempts[0]!.agent.id]))
  expect(inputs.pendingCut(WHOLE_WORKFLOW)).toBeUndefined()
})

test("released initialized uncut evidence cannot inherit a pending cut before its success commits", () => {
  const { inputs, open, attempts } = fixture()
  const a = open(0)
  const b = open(1)
  a.release()
  inputs.interrupt(WHOLE_WORKFLOW, "person")
  expect(inputs.evidence(attempts[0]!.attemptId)).toEqual({ cut: undefined })
  expect(b.cut?.by).toBe("person")
})

test("hand-back before either generation exists releases only its pending address coverage", () => {
  const { inputs, open } = fixture()
  inputs.interrupt(WHOLE_WORKFLOW, "person")
  expect(inputs.hasPending(item(2))).toBe(true)
  expect(inputs.resume(item(2))).toEqual([])
  expect(inputs.hasPending(item(2))).toBe(false)
  expect(inputs.stateAt(item(2))).toBe("between_steps")
  expect(open(0).cut?.by).toBe("person")
  expect(open(1).cut).toBeUndefined()
})

test("a grouped hand-back subtracts both addressed leaves from a whole cut", () => {
  const { inputs, open } = fixture()
  const a = open(0)
  const b = open(1)
  inputs.interrupt(WHOLE_WORKFLOW, "person")
  inputs.resume({ addressedTo: [...item(1).addressedTo, ...item(2).addressedTo], label: "both" })
  expect(a.cut).toBeUndefined()
  expect(b.cut).toBeUndefined()
  expect(inputs.pendingCut(item(1))).toBeUndefined()
  expect(inputs.pendingCut(item(2))).toBeUndefined()
  expect(inputs.pendingCut(WHOLE_WORKFLOW)).toBeUndefined()
  expect(inputs.state).toBe("running")
})

const pausedByPerson = { end: { reason: "paused", pausedBy: "person" }, recorded: true } as const

test("a person's message that lands before a re-entered agent reads its durable cut continues the agent", () => {
  const { inputs, attempts } = fixture("exit")
  const a = inputs.open(attempts[0]!)
  expect(inputs.evidence(attempts[0]!.attemptId)).toBeUndefined()
  inputs.deliver({ text: "continue", dispatchIds: ["cell"] }, { status: "delivered", startsTurn: true })
  inputs.resume(WHOLE_WORKFLOW)
  a.initialize(attempts[0]!.agent, pausedByPerson, 25)
  expect(a.cut).toBeUndefined()
  expect(a.takeOpeningInterrupt()).toBeUndefined()
  expect(a.queue.drainPending()).toMatchObject({ text: "continue" })
  expect(inputs.stateOf(attempts[0]!.attemptId)).toBe("running")
  expect(a.interrupt("person")).toBe(true)
})

test("an addressed hand-back before initialization continues only the agents its address reaches", () => {
  const { inputs, attempts } = fixture("exit")
  const [a, b] = [inputs.open(attempts[0]!), inputs.open(attempts[1]!)]
  inputs.resume(item(1))
  a.initialize(attempts[0]!.agent, pausedByPerson, 25)
  b.initialize(attempts[1]!.agent, pausedByPerson, 25)
  expect(a.cut).toBeUndefined()
  expect(b.cut).toEqual({ by: "person", timestamp: 25 })
})

test("a person's interrupt after a hand-back that lands before a re-entered agent reads its durable cut opens its first generation interrupted, once", async () => {
  const { inputs, attempts } = fixture("exit")
  const a = inputs.open(attempts[0]!)
  expect(await inputs.handOver([{ text: "retained", dispatchIds: ["retained"] }], () => true, { status: "delivered", startsTurn: true })).toBe(1)
  expect(inputs.interrupt(WHOLE_WORKFLOW, "person")).toBe(true)
  a.initialize(attempts[0]!.agent, pausedByPerson, 25)
  expect(a.takeOpeningInterrupt()?.by).toBe("person")
  expect(a.takeOpeningInterrupt()).toBeUndefined()
  expect(inputs.stateOf(attempts[0]!.attemptId)).toBe("interrupted")
})

// The loop reads its input between turns. A hand-back that it read there, before the interrupt that its next turn
// takes, would leave the agent parked with nothing to continue it.
test.each(["resume", "message"] as const)("a hand-back by %s of a cut that the generation took waits for the park that the cut leads to", async (by) => {
  const { inputs, open } = fixture()
  const a = open(0)
  a.interrupt("person")
  expect(a.takeOpeningInterrupt()?.by).toBe("person")
  if (by === "message") inputs.deliver({ text: "Go on.", dispatchIds: ["cell"] }, { status: "delivered", startsTurn: true })
  inputs.resume(WHOLE_WORKFLOW)
  expect(a.queue.drainPending()).toBeNull()
  const wait = a.queue.prepareWaitForInput()
  a.parked("interrupted")
  expect(await wait.commit()).toMatchObject(by === "message" ? { text: "Go on." } : { kind: "resume" })
  a.resumed()

  // A generation that ended before it parked leaves the hand-back to the next one.
  a.interrupt("person")
  a.takeOpeningInterrupt()
  inputs.resume(WHOLE_WORKFLOW)
  expect(a.queue.drainPending()).toBeNull()
  expect(a.takeOpeningInterrupt()).toBeUndefined()
  expect(a.queue.drainPending()).toMatchObject({ kind: "resume" })
})

test("a second interrupt and hand-back before the loop leaves its park keep no later message from the running agent", async () => {
  const { inputs, open } = fixture()
  const a = open(0)
  a.interrupt("person")
  a.takeOpeningInterrupt()
  const wait = a.queue.prepareWaitForInput()
  a.parked("interrupted")
  inputs.resume(WHOLE_WORKFLOW)
  a.interrupt("person")
  a.takeOpeningInterrupt()
  inputs.resume(WHOLE_WORKFLOW)
  expect(await wait.commit()).toMatchObject({ kind: "resume" })
  a.resumed()
  expect(a.queue.drainPending()).toMatchObject({ kind: "resume" })
  inputs.deliver({ text: "Use the new schema.", dispatchIds: ["later"] }, { status: "delivered", startsTurn: false })
  expect(a.queue.drainPending()).toMatchObject({ text: "Use the new schema." })
})
