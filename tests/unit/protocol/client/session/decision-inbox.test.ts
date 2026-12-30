import { expect, mock, test } from "bun:test"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { createRuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { servedRuntime, waitFor } from "../runtime/_connection-fixtures.js"
import type { FrontendEvent, FrontendMutation, MutationResult } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { PendingQuestionView } from "../../../../../src/protocol/session/question-protocol-types.js"
import { watchDecision, type DecisionState } from "../../../../../src/protocol/client/chat/questions/decision-inbox.js"

const question: PendingQuestionView = { kind: "question", toolUseId: "ask", timestamp: 42, questions: [{ question: "Which?", multiSelect: false, choices: [{ kind: "freeform", label: "Other" }] }] }
const skip = { kind: "cancel" } as const
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

function open() {
  let current: PendingQuestionView | null = question
  const states: DecisionState[] = []
  const lanes = new Set<(lane: number) => void>()
  let lane = 0
  const reconnect = () => { lane++; for (const listener of lanes) listener(lane) }
  let emit: (event: FrontendEvent) => void
  const dispatch = mock(async (_command: FrontendMutation): Promise<MutationResult> => ({ ok: true }))
  const query = runtimeQuery({ questionSnapshot: () => ({ snapshotPosition: 1, views: [{ sessionId: "closed", view: current }] }) })
  const form = watchDecision({
    onLane(listener) { lanes.add(listener); return () => { lanes.delete(listener) } },
    subscribe(listener) { emit = listener; return () => {} },
    query, dispatch: runtimeDispatch({ "question.answer": dispatch, "question.cancel": dispatch }),
  }, "closed", 42, state => states.push(state))
  reconnect()
  const disconnect = () => emit({ type: "patch", patch: { cursor: { scope: "workspace", domain: "runtime" }, position: 0, prevPosition: 0, payload: { kind: "runtime.invalidate", reason: "reconnect_required" } } })
  const fault = () => emit({ type: "runtime.health", health: { kind: "faulted", since: 0, cause: "Unavailable" } })
  return { ...form, fault, dispatch, reconnect, disconnect, replace(next: PendingQuestionView | null) { current = next }, state: () => states.at(-1) }
}

test("a reopened form sees the current fault through a counted client's spread", async () => {
  const runtime = await servedRuntime({}, undefined, runtimeQuery({
    questionSnapshot: () => ({ snapshotPosition: 1, views: [{ sessionId: "closed", view: question }] }),
  }))
  const connection = createRuntimeConnection({ socket: runtime.client })
  const client = { ...connection }
  try {
    connection.fault("Unavailable")
    const states: DecisionState[] = []
    const form = watchDecision(client, "closed", 42, state => states.push(state))
    try {
      expect(states.at(-1)).toEqual({ status: "failed", error: "Unavailable" })
      await waitFor(() => states.at(-1)?.status === "ready")
      expect(runtime.arrivals).toEqual(["events", "query:questionSnapshot"])
    } finally { form.close() }
  } finally {
    await connection.close()
    await runtime.close()
  }
})

test("failed attaches keep the fault visible until a snapshot succeeds and never replay the tap", async () => {
  const form = open()
  await tick()
  const tap = form.settle(skip)
  form.fault()
  form.disconnect()
  form.disconnect()
  expect(await tap).toBe(false)
  expect(form.state()).toMatchObject({ status: "failed", error: "Unavailable" })
  form.reconnect()
  expect(await form.settle(skip)).toBe(false)
  await tick()
  expect(form.state()?.status).toBe("ready")
  expect(form.dispatch).not.toHaveBeenCalled()
  form.close()
})

test("the listed time must match, then reconnect must confirm the same call before enabling submission", async () => {
  const form = open()
  await tick()
  expect(form.state()).toEqual({ status: "ready", question })
  form.disconnect()
  expect(form.state()?.status).toBe("checking")
  expect(await form.settle(skip)).toBe(false)
  form.replace({ ...question, toolUseId: "other" })
  form.reconnect()
  expect(await form.settle(skip)).toBe(false)
  await tick()
  expect(form.state()?.status).toBe("stale")
  expect(form.dispatch).not.toHaveBeenCalled()
  form.close()
})

test("a fresh check catches a settlement elsewhere and Back cancels a check before it sends", async () => {
  for (const action of ["removed", "back", "reconnected", "changed"]) {
    const form = open()
    await tick()
    if (action === "removed") form.replace(null)
    if (action === "changed") form.replace({ ...question, timestamp: 43 })
    const sent = form.settle(skip)
    if (action === "back") form.close()
    if (action === "reconnected") form.reconnect()
    expect(await sent).toBe(false)
    expect(form.dispatch).not.toHaveBeenCalled()
    form.close()
  }
})

test("a duplicate tap and a reconnect after a lost reply never send another answer", async () => {
  const form = open()
  await tick()
  const reply = Promise.withResolvers<MutationResult>()
  form.dispatch.mockReturnValueOnce(reply.promise)
  const answers = { "Which?": { kind: "freeform", text: "either" } } as const
  const first = form.settle({ kind: "answer", answers })
  expect(await form.settle(skip)).toBe(false)
  await tick()
  reply.reject(new Error("lost reply"))
  expect(await first).toBe(false)
  form.reconnect()
  await tick()
  expect(form.state()?.status).toBe("uncertain")
  expect(await form.settle(skip)).toBe(false)
  expect(form.dispatch.mock.calls).toEqual([[{ type: "question.answer", sessionId: "closed", toolUseId: "ask", answers }]])
  form.close()
})

test("an explicit skip targets the pinned question and exposes the runtime's refusal", async () => {
  const form = open()
  await tick()
  form.dispatch.mockResolvedValueOnce({ ok: false, error: "Already answered" })
  expect(await form.settle(skip)).toBe(false)
  expect(form.state()).toMatchObject({ status: "failed", error: "Already answered" })
  expect(form.dispatch.mock.calls).toEqual([[{ type: "question.cancel", sessionId: "closed", toolUseId: "ask" }]])
  form.close()
})
