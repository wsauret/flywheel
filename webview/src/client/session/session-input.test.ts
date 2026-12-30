import assert from "node:assert/strict"
import { test } from "node:test"

import type { ChildSessionRow, FrontendMutation, MutationResult } from "../../../../src/protocol/runtime/app-service-types.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import { createSessionInput } from "./session-input.js"
import type { HoldOutcome } from "../../../../src/protocol/client/session/held-session-details.js"
import { CONNECTED_PROVIDER, fakeConnection, settle, type Provider } from "../../test-support/session-connection-fixture.js"
import { createClientActions } from "../actions.js"
import { createRuntimeSession } from "./session.js"
import { detailView } from "../../../../tests/helpers/runtime-views.js"
import { runtimeDispatch, runtimeQuery } from "../../../../tests/helpers/runtime-dispatch.js"

/** A control that cannot act says why, instead of a tap that does nothing. */
test("Interrupt and Resume say why when no session is open or its row has not loaded", async () => {
  const opened: string[] = []
  const input = createSessionInput({
    connection: fakeConnection([]),
    selected: () => opened.at(-1),
    row: () => undefined,
    refreshStatus: async () => {},
    hold: async () => ({ kind: "held" }),
    newChat: async () => "created", created: () => false, position: () => undefined, transcript: () => undefined, providerSetup: () => "usable", providerSetupKnown: async () => {},
  })

  await assert.rejects(input.interrupt(), /No session is open to interrupt/)
  await assert.rejects(input.resume(), /No session is open to resume/)
  opened.push("child-1")
  await assert.rejects(input.interrupt(), /details have not loaded yet, so Flywheel cannot interrupt it/)
  await assert.rejects(input.resume(), /details have not loaded yet, so Flywheel cannot resume it/)
})

/** A connection that records what it dispatches and answers each detail
 *  read with the child's row. */
function deliveryConnection(providers: readonly Provider[] = []) {
  const dispatched: FrontendMutation[] = []
  const detailReads: string[] = []
  const plainReads: string[] = []
  const base = fakeConnection(providers)
  const query = runtimeQuery({
    sessionDetail: async (request) => {
      plainReads.push(request.sessionId)
      return { view: detailView({ ...CHILD, id: request.sessionId }) }
    },
    sessionDetailSnapshot: async (request) => {
      detailReads.push(...request.sessionIds)
      return { snapshotPosition: 0, views: request.sessionIds.map((sessionId) => ({ sessionId, view: detailView({ ...CHILD, id: sessionId }) })) }
    },
  }, base.query)
  const connection: RuntimeConnection = { ...base, query, dispatch: accepting(dispatched) }
  return { connection, dispatched, detailReads, plainReads }
}

/** A dispatch that records each message, interrupt, and resume in
 *  `dispatched` and accepts it. */
function accepting(dispatched: FrontendMutation[]): RuntimeConnection["dispatch"] {
  const accept = async (command: FrontendMutation) => {
    dispatched.push(command)
    return { ok: true as const }
  }
  return runtimeDispatch({ "session.send": accept, "chat.interrupt": accept, "chat.resume": accept })
}

/** A dispatch that refuses every message with `refusal` and accepts the
 *  release of a held detail that disposal sends. */
function refusingSends(refusal: MutationResult<Extract<FrontendMutation, { type: "session.send" }>>): RuntimeConnection["dispatch"] {
  return runtimeDispatch({ "session.send": async () => refusal, "session_detail.release": async () => ({ ok: true }) })
}

/** The text a `session.send` command carries, or nothing for any other command. */
const sentText = (command: FrontendMutation | undefined): string | undefined =>
  command?.type !== "session.send" ? undefined : typeof command.input === "string" ? command.input : command.input.text

const sessionIdOf = (command: FrontendMutation | undefined): string | undefined =>
  command !== undefined && "sessionId" in command ? command.sessionId : undefined

const CHILD: ChildSessionRow = {
  id: "child", kind: "subagent", title: "Child", lifecycleState: "active", notices: [], lastUpdated: "2026-01-01T00:00:00.000Z",
  executionCwd: "/project", inputMode: { kind: "message" }, admittedActions: ["session.send"], totalsLoading: true,
}
const MEMBER: ChildSessionRow = {
  id: "member-json", kind: "workflow-agent", title: "json", lifecycleState: "active", notices: [], lastUpdated: "2026-01-01T00:00:00.000Z",
  executionCwd: "/project", inputMode: { kind: "message" }, workflowMembership: { kind: "attempt", workflowId: "run", attemptId: "attempt-json" },
  admittedActions: ["session.send", "chat.interrupt", "chat.resume"], totalsLoading: true,
}

test("the first message to a created chat goes to it at once, without a read of its detail", async () => {
  const { connection, dispatched } = deliveryConnection()
  const holds: string[] = []
  const input = createSessionInput({
    connection, selected: () => undefined, row: () => undefined, refreshStatus: async () => {},
    hold: async (id) => { holds.push(id); return { kind: "missing" } },
    newChat: async () => "created", created: () => false, position: () => undefined, transcript: () => undefined, providerSetup: () => "usable", providerSetupKnown: async () => {},
  })
  await input.send("hello")
  assert.deepEqual(dispatched.map((command) => ({ type: command.type, sessionId: sessionIdOf(command) })), [{ type: "session.send", sessionId: "created" }])
  assert.deepEqual(holds, [])
})

test("queued recall returns the file even when there are no words", async () => {
  const base = fakeConnection([CONNECTED_PROVIDER])
  const attachment = { marker: "[File #1 a.txt]", mediaType: "text/plain", name: "a.txt", data: "YQ==" }
  const query = runtimeQuery({ recallQueuedMessage: async () => ({ text: "", attachments: [attachment] }) }, base.query)
  const input = createSessionInput({
    connection: { ...base, query }, selected: () => "chat", row: () => undefined, refreshStatus: () => {},
    hold: async () => ({ kind: "held" }), newChat: async () => "created", created: () => false,
    position: () => undefined, transcript: () => undefined, providerSetup: () => "usable", providerSetupKnown: async () => {},
  })
  try {
    assert.deepEqual(await input.recallQueued(), { kind: "input", input: { text: "", attachments: [attachment] } })
  } finally { input.submissions.dispose() }
})

test("messages to one session go out in the order they were sent, though the first waits for the session's detail", async () => {
  const { connection, dispatched } = deliveryConnection()
  const detail = Promise.withResolvers<HoldOutcome>()
  let known = false
  const input = createSessionInput({
    connection, selected: () => "child", row: () => (known ? CHILD : undefined), refreshStatus: async () => {},
    hold: () => detail.promise, newChat: async () => "created", created: () => false, position: () => undefined, transcript: () => undefined, providerSetup: () => "usable", providerSetupKnown: async () => {},
  })
  const first = input.send("first")
  // The session's row arrives by another way before the first read answers.
  known = true
  const second = input.send("second")
  detail.resolve({ kind: "held" })
  await Promise.all([first, second])
  assert.deepEqual(dispatched.map(sentText), ["first", "second"])
})

test("a message to a session the pane has left reads its admission once and keeps no reading of it", async () => {
  const { connection, dispatched, detailReads, plainReads } = deliveryConnection()
  const holds: string[] = []
  const input = createSessionInput({
    connection, selected: () => "child", row: () => undefined, refreshStatus: async () => {},
    // The pane moved on while the detail read, so its hold was released.
    hold: async (id) => { holds.push(id); return { kind: "released" } },
    newChat: async () => "created", created: () => false, position: () => undefined, transcript: () => undefined, providerSetup: () => "usable", providerSetupKnown: async () => {},
  })
  await input.send("focus on tests")
  assert.deepEqual(holds, ["child"])
  // A plain detail read, which the runtime holds nothing for.
  assert.deepEqual(detailReads, [])
  assert.deepEqual(plainReads, ["child"])
  assert.deepEqual(dispatched.map((command) => ({ type: command.type, sessionId: sessionIdOf(command) })), [{ type: "session.send", sessionId: "child" }])
})

test("handoff refusal returns false with one warning and no failed-delivery row", async () => {
  const warning = "This agent has started its handoff and cannot read another message. Your draft was kept."
  const delivery = deliveryConnection([CONNECTED_PROVIDER])
  const connection: RuntimeConnection = { ...delivery.connection, dispatch: refusingSends({ ok: false, kind: "handing_off", error: warning }) }
  const session = createRuntimeSession({ connection, initialSessionId: "child" })
  await settle()
  const reports: { severity: string; message: string }[] = []
  const actions = createClientActions({
    session, connection, capabilities: {},
    report: (severity, message) => { reports.push({ severity, message }) }, captureSurfaceOpener: () => () => {},
  })
  try {
    assert.equal(session.sessionId, "child")
    assert.equal(await actions.send("late guidance"), false)
    assert.deepEqual(reports, [{ severity: "warning", message: warning }])
    assert.deepEqual(session.localSubmissions, [])
    assert.equal(session.recallLocal(), undefined)
  } finally { actions.dispose(); session.dispose() }
})

test("an empty Resume is a notice, while refused controls reach the action boundary with the runtime's words", async () => {
  const refuse = (error: string) => async () => ({ ok: false as const, error })
  const reply = Promise.withResolvers<{ ok: true }>()
  const lateSkip = Promise.withResolvers<{ ok: false; error: string }>()
  const connection: RuntimeConnection = {
    ...deliveryConnection([CONNECTED_PROVIDER]).connection,
    dispatch: runtimeDispatch({
      "subagent.resume": async () => ({ ok: true, nothingToResume: true }),
      "question.cancel": command => command.toolUseId === "late" ? lateSkip.promise : refuse("This question was already answered.")(),
      "question.answer": command => command.toolUseId === "slow" ? reply.promise : refuse("This question was already skipped.")(),
      "chat.compact": refuse("No active context to compact yet"),
      "session_detail.release": async () => ({ ok: true }),
    }),
  }
  const session = createRuntimeSession({ connection, initialSessionId: "child" })
  await settle()
  const reports: string[] = []
  const actions = createClientActions({
    session, connection, capabilities: {},
    report: (_severity, message) => { reports.push(message) }, captureSurfaceOpener: () => () => {},
  })
  try {
    actions.resume()
    await settle()
    assert.deepEqual(reports.splice(0), ["Nothing to resume."])
    actions.answer("slow", { "Pace?": { kind: "freeform", text: "Fast" } })
    await settle()
    assert.equal(actions.takeQuestionReturn(), true, "Back can show Needs you before the reply arrives")
    reply.resolve({ ok: true })
    await settle()
    assert.equal(actions.takeQuestionReturn(), false, "the late reply does not redirect another opening")
    actions.cancelQuestion("late")
    await settle()
    assert.equal(actions.takeQuestionReturn(), true)
    actions.selectSession("other")
    await settle()
    assert.equal(session.sessionId, "other")
    actions.answer("slow", { "Pace?": { kind: "freeform", text: "Fast" } })
    await settle()
    lateSkip.resolve({ ok: false, error: "The previous question expired." })
    await settle()
    assert.deepEqual(reports.splice(0), ["Flywheel could not complete that action: The previous question expired."])
    assert.equal(actions.takeQuestionReturn(), true, "the previous session's refusal keeps the new answer's return")
    assert.equal(actions.takeQuestionReturn(), false, "the new answer redirects only one opening")
    actions.cancelQuestion("ask-1")
    actions.answer("ask-1", { "Pace?": { kind: "freeform", text: "Fast" } })
    actions.compact()
    await settle()
    assert.equal(actions.takeQuestionReturn(), false, "a refusal does not move the next session list")
    assert.deepEqual(reports, [
      "Flywheel could not complete that action: This question was already answered.",
      "Flywheel could not complete that action: This question was already skipped.",
      "Flywheel could not complete that action: No active context to compact yet",
    ])
  } finally { actions.dispose(); session.dispose() }
})

test("a member's ordinary controls address only that member", async () => {
  const dispatched: FrontendMutation[] = []
  const connection: RuntimeConnection = { ...fakeConnection([]), dispatch: accepting(dispatched) }
  const input = createSessionInput({
    connection, selected: () => "member", row: () => ({ ...MEMBER, id: "member" }),
    refreshStatus: () => {}, hold: async () => ({ kind: "held" }), newChat: async () => "created",
    created: () => false, position: () => undefined, transcript: () => undefined, providerSetup: () => "usable", providerSetupKnown: async () => {},
  })
  await input.interrupt()
  await input.resume()
  assert.deepEqual(dispatched, [
    { type: "chat.interrupt", sessionId: "member" },
    { type: "chat.resume", sessionId: "member" },
  ])
})

/** A Resume that the runtime accepted at its one-minute deadline is starting,
 *  and the person hears so (PI-AGENT-140); an ordinary Resume says nothing. */
test("Resume answers the starting notice only when the runtime answered that the work is starting", async () => {
  let starting = true
  const connection: RuntimeConnection = { ...fakeConnection([]), dispatch: runtimeDispatch({ "subagent.resume": async () => starting ? { ok: true as const, starting: true as const } : { ok: true as const } }) }
  const input = createSessionInput({
    connection, selected: () => "child", row: () => ({ ...CHILD, admittedActions: ["subagent.resume"] }),
    refreshStatus: () => {}, hold: async () => ({ kind: "held" }), newChat: async () => "created",
    created: () => false, position: () => undefined, transcript: () => undefined, providerSetup: () => "usable", providerSetupKnown: async () => {},
  })
  assert.equal(await input.resume(), "Resume was accepted. The work is starting.")
  starting = false
  assert.equal(await input.resume(), undefined)
})
