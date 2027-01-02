import { expect, spyOn, test } from "bun:test"
import { deliverSessionInput, deliverWorkflowInput } from "../../../../src/orchestration/session/control/messaging/session-input-delivery"
import { QUEUED_USER_INPUT_IN_FLIGHT_KIND } from "../../../../src/orchestration/session/conversation/queued-user-inputs"
import type { ChatInputLike } from "../../../../src/infra/substrate/events/chat-input"
import { liveSessionControl, onLiveWorkChanged } from "../../../../src/orchestration/session/control/live-session-control"
import { messageDisposition } from "../../../../src/orchestration/session/message-disposition"
import { EARLIER_AGENT_SESSION_REFUSAL, resolveWorkflowDeliveryAddress } from "../../../../src/orchestration/session/control/messaging/workflow-addressing"
import { ADDRESSED_WORKFLOW_MESSAGE_IN_FLIGHT_KIND, holdAddressedWorkflowMessage, WHOLE_WORKFLOW } from "../../../../src/orchestration/session/conversation/addressed-workflow-messages"
import { cleanupProjectRoots, createDeps } from "./_workflow-controller-fixtures"
import { createMockWorkflowHosts } from "./_workflow-host-fixtures"
import { createWorkflowController } from "../../../../src/orchestration/workflow-host/lifecycle/controller"
import { PERSON_INTERRUPT_REFUSAL } from "../../../../src/orchestration/session/control/child-continuation"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { workflowMembershipReader } from "../../../../src/orchestration/session/metadata/workflow-membership"
import { isRecord } from "../../../../src/infra/guards/record"
import { loadQueueSnapshotFromReader } from "../../../../src/workflows/vm/recovery/workflow-view"
import { attemptIdOf, attemptNodeIdOf } from "../../../../src/workflows/control-facts/graph-types"
import { createWorkflowDurationReader } from "../../../../src/orchestration/modules/workflows/runs/duration"
import { workflowRunReader } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { frontendAttempts } from "../../../../src/orchestration/session/metadata/frontend-attempts"
import { readWorkflowLiveView } from "../../../../src/orchestration/modules/workflows/protocol/live-protocol"
import { workflowAgentModel } from "../../../../src/protocol/client/work/workflow/workflow-agent"
import { workflowOutline } from "../../../../src/protocol/client/work/workflow/workflow-outline"
import { activeTimeMs } from "../../../../src/protocol/client/work/session-time"
import { readCapturedFacts } from "../../../../src/infra/substrate/store/event-store-types"
import { replayWorkflowControl } from "../../../../src/workflows/vm/recovery/fact-fold"
import { createWorkflowDetailReader } from "../../../../src/orchestration/modules/workflows/protocol/detail"
import { CONTINUATION_MESSAGES } from "../../../../src/orchestration/session/conversation/turn-end-record"
import { readAttemptStarts } from "../../../../src/workflows/vm/host/attempt-conversations"
import { chatSessionActions } from "../../../../src/orchestration/session/control/chat-session-run-evidence"
import { fixture } from "./_workflow-agent-interruption-fixture"
import type { BackgroundWorkResult } from "../../../../src/orchestration/session/control/background-work/background-work-types"
import { buildSubagentPaused } from "../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers"
import { prepareSessionFactAppend } from "../../../../src/orchestration/session/persistence/session-fact-writer"
import { publishTestSubagent } from "../session/_session-manager-fixtures"
import { projectFolders } from "../../../helpers/directories.js"

test("a person's private message during member initialization releases only that member's opening interrupt", async () => {
  const f = await fixture(false, "before", true)
  try {
    expect([...f.counts.values()]).toEqual([1])
    expect(f.interrupted).toHaveLength(1)
    const active = await f.member([...f.counts.keys()][0]!)
    expect(await liveSessionControl(f.store, active.sessionId)!.state()).toBe("running")
    const parked = await f.member(f.interrupted[0]!)
    expect(await liveSessionControl(f.store, parked.sessionId)!.state()).toBe("interrupted")
  } finally { await f.dispose() }
})

test("targeted Interrupt and Resume leave a streaming sibling untouched and require per-agent parent authority", async () => {
  const f = await fixture()
  try {
    const a = await f.address("a")
    const b = await f.address("b")
    const { first, second } = await f.pair()
    expect(await f.runner.interrupt("person", a)).toBe(true)
    await f.parks.get(first!)!.promise
    expect(f.interrupted).toEqual([first!])
    expect(f.runner.interruption()).toBeUndefined()
    expect(f.aggregate).toEqual([])
    expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: "person" })
    await f.runner.interrupt("agent", a)
    expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: "person" })
    expect(await f.runner.interrupt("agent", b)).toBe(true)
    await f.parks.get(second!)!.promise
    expect(f.runner.interruption()).toBe("person")
    const producer = { kind: "session" as const, sessionId: "parent", conversationId: "parent-conversation", toolUseId: "message", hop: 0, envelope: { name: "Parent", relation: "parent" as const, waits: false } }
    const decide = (state: Parameters<typeof messageDisposition>[0]["state"]) => messageDisposition({ state, origin: "session", hop: 0, self: false, relation: "parent" })
    expect(await f.control.deliver({ text: "do not wake person park", producer }, decide, a)).toEqual({ status: "held", reason: "interrupted" })
    expect(await f.control.deliver({ text: "whole stays held", producer }, decide, WHOLE_WORKFLOW)).toEqual({ status: "held", reason: "interrupted" })
    expect(await f.control.deliver({ text: "resume b only", producer }, decide, b)).toEqual({ status: "delivered", startsTurn: false })
    expect(await f.resumed.get(second!)!.promise).toContain("resume b only")
    expect(f.counts.get(first!)).toBe(1)
    expect(f.runner.interruption()).toBeUndefined()
    expect(await f.runner.handBack(b)).toEqual({ kind: "not_parked" })
    const member = await f.member(first)
    expect(await f.message(member.sessionId)).toMatchObject({ status: "delivered", startsTurn: true })
    await f.resumed.get(first!)!.promise
    expect(f.counts.get(first!)).toBe(2)
    expect(await f.runner.cut(a)).toBeUndefined()
    expect(await liveSessionControl(f.store, member.sessionId)!.state()).toBe("running")
    f.parks.set(first, Promise.withResolvers<void>())
    expect(await f.runner.interrupt("person", a)).toBe(true)
    await f.parks.get(first)!.promise
    expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: "person" })
    f.resumed.set(first, Promise.withResolvers<string>())
    f.setHandBackEnabled(false)
    expect(await f.message(member.sessionId)).toMatchObject({ status: "held", reason: "interrupted" })
    await f.runner.continueHeldMessages()
    expect(f.counts.get(first)).toBe(2)
    f.setHandBackEnabled(true)
    await f.runner.continueHeldMessages()
    await f.resumed.get(first)!.promise
    expect(f.counts.get(first)).toBe(3)
    expect(f.counts.get(second)).toBe(2)
    expect(await f.runner.cut(a)).toBeUndefined()
  } finally { await f.dispose() }
})

test("the parent's whole-run Interrupt after a person's targeted Interrupt leaves the person's agent beyond the parent's Resume", async () => {
  const f = await fixture()
  try {
    const a = await f.address("a")
    const { first, second } = await f.pair()
    expect(await f.runner.interrupt("person", a)).toBe(true)
    await f.parks.get(first)!.promise
    expect(await f.runner.interrupt("agent", WHOLE_WORKFLOW)).toBe(true)
    await f.parks.get(second)!.promise
    const workflowHosts = createMockWorkflowHosts()
    workflowHosts._runners.set("session", f.runner)
    const controller = createWorkflowController(createDeps({ workflowHosts, eventReader: f.store, projectionReader: f.store, eventWriter: f.store }))
    expect(await controller.resumeLaunch("session")).toEqual({ ok: false, error: PERSON_INTERRUPT_REFUSAL })
    expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: "person" })
    expect(f.counts.get(first)).toBe(1)
    expect(f.counts.get(second)).toBe(1)
  } finally {
    await f.dispose()
    cleanupProjectRoots()
  }
})

test("a person's Resume that lands before a re-entered agent reads its durable cut continues that agent", async () => {
  const f = await fixture()
  try {
    const a = await f.address("a")
    const b = await f.address("b")
    const { first, second } = await f.pair()
    await f.runner.interrupt("person", a)
    await f.runner.interrupt("agent", b)
    await Promise.all([...f.parks.values()].map(({ promise }) => promise))
    const member = await f.member(first)
    let answer: unknown
    f.onAttach(async (memberSessionId) => {
      if (memberSessionId !== member.sessionId) return
      answer = await f.runner.handBack(a)
      // An agent that opens interrupted parks instead, which also ends the restart's wait.
      void f.parks.get(first)!.promise.then(() => f.resumed.get(first)!.resolve("parked"))
    })
    await f.restart("exit", [first])
    expect(answer).toEqual({ kind: "continued" })
    expect(f.counts.get(first)).toBe(2)
    expect(await f.runner.cut(a)).toBeUndefined()
    expect(await f.runner.cut(b)).toEqual({ kind: "interrupt", by: "agent" })
    expect(f.counts.get(second)).toBe(1)
  } finally { await f.dispose() }
})

test.each(["whole", "automatic"] as const)("a %s hand-back with a held message releases only its authorized coverage", async (kind) => {
  const f = await fixture()
  try {
    const a = await f.address("a")
    const b = await f.address("b")
    await f.runner.interrupt("person", WHOLE_WORKFLOW)
    await Promise.all([...f.parks.values()].map(({ promise }) => promise))
    await holdAddressedWorkflowMessage(f.store, "session", "held-a", { text: "continue a" }, a)
    if (kind === "whole") expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    else await f.runner.continueHeldMessages()
    expect(await f.runner.cut(a)).toBeUndefined()
    expect(await f.runner.cut(b)).toEqual(kind === "whole" ? undefined : { kind: "interrupt", by: "person" })
  } finally { await f.dispose() }
})

test("a person's addressed hand-back that starts its turn before the cut is narrowed leaves the agent parked by the next whole Interrupt", async () => {
  const f = await fixture()
  try {
    const a = await f.address("a")
    const { first } = await f.pair()
    expect(await f.runner.interrupt("person")).toBe(true)
    await Promise.all([...f.parks.values()].map(({ promise }) => promise))
    // A durable append as slow as a live store's: the record that narrows the
    // cut lands only after the woken agent started its hand-back turn.
    const append = f.localStore.appendBatch.bind(f.localStore)
    const handBackTurn = f.resumed.get(first)!.promise
    let narrowedCuts = 0
    f.localStore.appendBatch = async (events) => {
      if (events.some(({ type, payload }) => type === "workflow.run.cut.updated" && isRecord(payload.cut) && payload.cut.scope === "unstarted")) {
        narrowedCuts += 1
        await handBackTurn
      }
      return append(events)
    }
    const person = (state: Parameters<typeof messageDisposition>[0]["state"]) => messageDisposition({ state, origin: "human", hop: 0, self: false })
    await holdAddressedWorkflowMessage(f.store, "session", "agent-view-a", { text: "Continue agent a." }, a)
    await f.control.deliver({ text: "Continue agent a.", dispatchIds: ["agent-view-a"] }, person, a)
    await handBackTurn
    expect(narrowedCuts).toBe(1)
    f.resumed.set(first, Promise.withResolvers<string>())
    f.parks.set(first, Promise.withResolvers<void>())
    expect(await f.runner.interrupt("person")).toBe(true)
    await f.parks.get(first)!.promise
    expect(f.counts.get(first)).toBe(2)
    expect(await f.runner.cut()).toEqual({ kind: "interrupt", by: "person" })
    const member = await f.member(first)
    expect(await liveSessionControl(f.store, member.sessionId)!.state()).toBe("interrupted")
    // The park takes a Resume left in its queue before the person's next
    // message, so the request after the park shows whether one was left.
    expect(await f.message(member.sessionId)).toMatchObject({ status: "delivered", startsTurn: true })
    const next: readonly { kind: string; origin?: string; content: unknown }[] = JSON.parse(await f.resumed.get(first)!.promise)
    // A mode reminder can follow either input. A queued Resume must not win.
    const input = next.findLast(({ kind, origin, content }) => kind === "user" && (origin !== "system" || content === CONTINUATION_MESSAGES.resumed))
    expect(input).toMatchObject({ origin: "human", content: "Continue this agent only." })
  } finally { await f.dispose() }
})

test.each(["grouped", "individual"] as const)("a %s Resume releases whole-cut authority over the agents it continues", async (kind) => {
  const f = await fixture(true)
  try {
    const a = await f.address("a")
    const b = await f.address("b")
    const c = await f.address("c")
    await f.runner.interrupt("person", WHOLE_WORKFLOW)
    await Promise.all([...f.parks.values()].map(({ promise }) => promise))
    if (kind === "grouped") {
      const both = await resolveWorkflowDeliveryAddress(f.store, "session", ["a", "b"])
      if (!both.ok) throw new Error(both.refusal)
      expect(await f.runner.handBack(both.address)).toEqual({ kind: "continued" })
    } else {
      expect(await f.runner.handBack(a)).toEqual({ kind: "continued" })
      expect(await f.runner.handBack(b)).toEqual({ kind: "continued" })
    }
    await Promise.all([...f.resumed.values()].map(({ promise }) => promise))
    expect(await f.runner.cut(a)).toBeUndefined()
    expect(await f.runner.cut(b)).toBeUndefined()
    expect(await f.runner.cut(c)).toBeUndefined()
    expect(await f.runner.cut()).toBeUndefined()
    // The Interrupt still holds the agents of the next phase, which only a Resume of the whole run releases.
    expect((await workflowRunReader(f.store).readCut("session"))?.scope).toBe("unstarted")
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    expect(await workflowRunReader(f.store).readCut("session")).toBeNull()
    expect(await f.runner.handBack()).toEqual({ kind: "not_parked" })
    const producer = { kind: "session" as const, sessionId: "parent", conversationId: "parent-conversation", toolUseId: "message", hop: 0, envelope: { name: "Parent", relation: "parent" as const, waits: false } }
    const decide = (state: Parameters<typeof messageDisposition>[0]["state"]) => messageDisposition({ state, origin: "session", hop: 0, self: false, relation: "parent" })
    expect(await f.control.deliver({ text: "continue the running agents", producer }, decide, WHOLE_WORKFLOW)).toEqual({ status: "delivered", startsTurn: false })
  } finally { await f.dispose() }
})

test("a queued target refuses Interrupt without changing the running agents' authority", async () => {
  const f = await fixture(true)
  try {
    const a = await f.address("a")
    const b = await f.address("b")
    const c = await f.address("c")
    expect(await f.runner.interrupt("person", c)).toBe(false)
    expect(await f.runner.interrupt("person", { addressedTo: [...a.addressedTo, ...c.addressedTo], label: "a and c" })).toBe(false)
    expect(await f.runner.cut(a)).toBeUndefined()
    await f.runner.interrupt("agent", a)
    await f.runner.interrupt("agent", b)
    await Promise.all([...f.parks.values()].map(({ promise }) => promise))
    expect(await f.runner.cut(c)).toBeUndefined()
    expect(await f.runner.cut()).toEqual({ kind: "interrupt", by: "agent" })
    expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: "agent" })
    expect(await f.runner.cut(b)).toEqual({ kind: "interrupt", by: "agent" })
  } finally { await f.dispose() }
})

test.each(["before", "assembling", "running"] as const)("a whole person Interrupt %s generation survives an exit and restart without cutting queued successors", async (when) => {
  const f = await fixture(true, when === "running" ? undefined : when)
  try {
    const a = await f.address("a")
    const b = await f.address("b")
    const c = await f.address("c")
    if (when === "running") expect(await f.runner.interrupt("person")).toBe(true)
    await Promise.all([...f.parks.values()].map(({ promise }) => promise))
    await f.restart("exit")
    expect([...f.counts.values()]).toEqual(when === "running" ? [1, 1] : [])
    expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: "person" })
    expect(await f.runner.cut(b)).toEqual({ kind: "interrupt", by: "person" })
    expect(await f.runner.cut(c)).toBeUndefined()
  } finally { await f.dispose() }
})

test("only current attempts address agents, and Resume of the parked agent finishes the workflow after its sibling completes", async () => {
  const f = await fixture()
  try {
    const { first, second } = await f.pair()
    const replaced = attemptIdOf(attemptNodeIdOf(first)!, 99)
    expect(await resolveWorkflowDeliveryAddress(f.store, "session", { attemptId: replaced })).toEqual({ ok: false, refusal: EARLIER_AGENT_SESSION_REFUSAL })
    const current = await resolveWorkflowDeliveryAddress(f.store, "session", { attemptId: first })
    if (!current.ok) throw new Error(current.refusal)
    const a = current.address
    expect(a).toEqual(await f.address("a"))
    expect(a.label).toBe("agent a")
    const sibling = await resolveWorkflowDeliveryAddress(f.store, "session", { attemptId: second })
    expect(sibling).toEqual({ ok: true, address: await f.address("b") })
    expect(sibling).toMatchObject({ address: { label: "agent b" } })
    await f.runner.interrupt("person", a)
    await f.parks.get(first)!.promise
    f.finishes.get(second)!.resolve()
    await Promise.race([f.completed.get(second)!.promise, f.running.then((result) => { throw new Error(`Workflow ended before sibling completed: ${JSON.stringify(result)}`) })])
    expect((await loadQueueSnapshotFromReader(f.store, "session"))?.attempts.find(({ id }) => id === second)?.status).toBe("completed")
    await f.allInterrupted
    expect(f.runner.interruption()).toBe("person")
    expect(await f.runner.handBack(a)).toEqual({ kind: "continued" })
    await f.resumed.get(first)!.promise
    f.finishes.get(first)!.resolve()
    expect(await f.running).toMatchObject({ completed: true, attemptsCompleted: 2 })
  } finally { await f.dispose() }
})

async function times(f: Awaited<ReturnType<typeof fixture>>, now: number) {
  const run = await createWorkflowDurationReader(f.store)("session", true)
  const queue = await loadQueueSnapshotFromReader(f.store, "session")
  if (queue === null) throw new Error("expected the run's queue")
  const [phase] = workflowOutline({ attempts: frontendAttempts(queue), tree: queue.tree }, undefined, undefined, run).phases
  return {
    run: activeTimeMs(run.durationMs, run.streamingStartedAt, now),
    phase: activeTimeMs(phase?.activeMs ?? 0, phase?.activeStartedAt, now),
    ticking: run.streamingStartedAt !== null && phase?.activeStartedAt !== undefined,
  }
}

const HOUR = 3_600_000

test.each(["Resume", "hand-back"] as const)("a whole-run Interrupt stops the run's and its phase's time for an hour-long wait, and a %s continues them", async (release) => {
  const realNow = Date.now
  let offset = 0
  const clock = spyOn(Date, "now").mockImplementation(() => realNow() + offset)
  const f = await fixture()
  try {
    expect((await times(f, Date.now())).ticking).toBe(true)
    expect(await f.runner.interrupt("person")).toBe(true)
    await Promise.all([...f.parks.values()].map(({ promise }) => promise))
    const interrupted = await times(f, Date.now())
    expect(interrupted.ticking).toBe(false)
    expect((await workflowRunReader(f.store).readCut("session"))?.by).toBe("person")
    offset += HOUR
    expect(await times(f, Date.now())).toEqual(interrupted)
    const [first] = f.attempts
    if (release === "Resume") {
      expect(await f.runner.resume()).toBe(true)
    } else {
      // A person's message to one agent continues it as a Resume does.
      expect(await f.message((await f.member(first!)).sessionId)).toMatchObject({ status: "delivered", startsTurn: true })
    }
    await f.resumed.get(first!)!.promise
    expect((await workflowRunReader(f.store).readCut("session"))?.scope).toBe(release === "Resume" ? undefined : "unstarted")
    const resumed = await times(f, Date.now())
    expect(resumed.ticking).toBe(true)
    // The times go on from where the Interrupt stopped them, with none of the hour.
    expect(resumed.run - interrupted.run).toBeLessThan(60_000)
    expect(resumed.phase - interrupted.phase).toBeLessThan(60_000)
    expect(resumed.phase).toBeGreaterThanOrEqual(interrupted.phase)
  } finally {
    await f.dispose()
    clock.mockRestore()
  }
})

// An agent that failed while its sibling still runs admits Resume, whatever
// its failure (PI-AGENT-072). The Resume reaches the live runner through the
// controller and continues the failed agent's conversation in the same run.
test("a person's Resume of an agent that failed while its sibling runs continues it in the live run, and the run completes", async () => {
  const f = await fixture(false, undefined, false, "no handoff")
  try {
    const [failedAttempt] = f.failed
    const [sibling] = f.attempts
    if (failedAttempt === undefined || sibling === undefined) throw new Error("The fixture runs one failing agent and one sibling")
    const control = async () => replayWorkflowControl(await readCapturedFacts(f.store, { aggregateId: "workflow:session" }))
    const nodeOf = attemptNodeIdOf(failedAttempt)
    for (let tries = 0; !(await control()).attempts.some(({ id, state }) => id === failedAttempt && state._tag === "failed"); tries += 1) {
      if (tries > 400) throw new Error("The failing agent did not fail")
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect((await control()).status).toBe("executing")
    const detail = await createWorkflowDetailReader({ projectRoot: f.root, manager: { read: async () => null }, reader: f.store })("session")
    expect(detail?.admittedActions).toEqual(expect.arrayContaining(["workflow.interrupt", "workflow.resume"]))

    const workflowHosts = createMockWorkflowHosts()
    workflowHosts._runners.set("session", f.runner)
    const controller = createWorkflowController(createDeps({ workflowHosts, eventReader: f.store, projectionReader: f.store, eventWriter: f.store }))
    expect(await controller.resumeWorkflow("session")).toEqual({ kind: "resumed", sessionId: "session" })
    expect(workflowHosts._startCalls).toEqual([])

    // The failed agent continues while its sibling still runs, and the run
    // does not fail meanwhile.
    for (let tries = 0; f.counts.size < 2; tries += 1) {
      if (tries > 400) throw new Error("The failed agent did not continue")
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect((await control()).status).toBe("executing")
    // Each reader that maps the agent's attempts to sessions finds its one
    // session, which serves the reopened attempt: its rows, its agent view,
    // its live line, and a person's message to it.
    const reopenedAttempt = (await control()).attempts.findLast(({ logicalNodeId }) => logicalNodeId === nodeOf)!
    const member = (await workflowMembershipReader(f.store).conversation("session", reopenedAttempt.conversationId!))!
    const queue = (await loadQueueSnapshotFromReader(f.store, "session"))!
    const rows = frontendAttempts(queue, undefined, await workflowMembershipReader(f.store).list("session"), await readAttemptStarts(f.store, "session"))
    expect(rows.filter(({ agentNodeId }) => agentNodeId === nodeOf).map(({ sessionId }) => sessionId)).toEqual([member.sessionId, member.sessionId])
    // Its session is active again while it runs, so a person can interrupt it.
    const lifecycle = (await createSessionManager({ ...projectFolders(f.root), executionCwd: f.root, projectionReader: f.store, writer: f.store }).read(member.sessionId))!.lifecycleState
    expect(chatSessionActions("workflow-agent", lifecycle)).toContain("chat.interrupt")
    expect(workflowAgentModel({ attempts: rows, tree: queue.tree }, { agentNodeId: nodeOf!, follow: false })).toMatchObject({ sessionId: member.sessionId, attemptId: reopenedAttempt.id, history: [] })
    expect((await readWorkflowLiveView(f.store, "session"))?.agents.find(({ sessionId }) => sessionId === member.sessionId)?.attemptId).toBe(reopenedAttempt.id)
    expect(await f.message(member.sessionId)).toMatchObject({ status: "delivered" })
    for (const finish of f.finishes.values()) finish.resolve()
    expect(await f.running).toMatchObject({ completed: true })
    const attempts = (await control()).attempts.filter(({ logicalNodeId }) => logicalNodeId === nodeOf)
    expect(attempts.map(({ state }) => state._tag)).toEqual(["failed", "completed"])
    expect(attempts[1]).toMatchObject({ parentAttemptId: failedAttempt, provenance: { _tag: "continuation", reason: "reopen" } })
    // The continued conversation states the recorded failure that the Resume
    // continues from, and no process exit, because none happened.
    const failure = attempts[0]!.state._tag === "failed" ? attempts[0]!.state.reason : ""
    expect(failure).not.toBe("")
    const reopened = f.opened.get(attempts[1]!.id) ?? ""
    const occurrences = (text: string) => reopened.split(text).length - 1
    expect(occurrences("Your previous attempt at this work failed")).toBe(1)
    expect(reopened).toContain(JSON.stringify(failure).slice(1, -1))
    expect(reopened).not.toContain(CONTINUATION_MESSAGES.unexpected_exit)
    // The agent continues in its own session and conversation, which hold
    // its earlier turns once, and the Resume opens no session of its own.
    expect(attempts[1]!.conversationId).toBe(attempts[0]!.conversationId)
    const members = await workflowMembershipReader(f.store).list("session")
    const conversations = new Set((await control()).attempts.flatMap(({ conversationId }) => conversationId === null ? [] : [conversationId]))
    expect(members.map(({ conversationId }) => conversationId).toSorted()).toEqual([...conversations].toSorted())
    expect(occurrences("I stopped before the handoff.")).toBe(1)
    expect(occurrences("Do the work.")).toBe(1)
  } finally {
    await f.dispose()
    cleanupProjectRoots()
  }
})

/** Runs one command and one subagent in the background of an agent. Each
 *  records what stopped it. */
function backgroundWork(f: Awaited<ReturnType<typeof fixture>>, attemptId: string): string[] {
  const kills: string[] = []
  for (const type of ["background_command", "subagent"]) {
    const done = Promise.withResolvers<BackgroundWorkResult>()
    f.backgrounds.get(attemptId)!.tasks.track({ done: done.promise, meta: { id: type, type, description: type, toolUseId: `${type}-call` }, kill: { run: (source) => {
      kills.push(`${type} ${source}`)
      done.resolve(type === "subagent" ? { status: "interrupted", content: "", interruptedBy: "runtime" } : { status: "failed", content: "ended", exit: { signal: "SIGTERM" } })
    } } })
  }
  return kills
}

test("an Interrupt of one agent pauses its background work and leaves its sibling's, and the runtime's stop pauses none", async () => {
  const f = await fixture()
  try {
    const { first, second } = await f.pair()
    const interrupted = backgroundWork(f, first)
    const sibling = backgroundWork(f, second)
    expect(await f.runner.interrupt("person", await f.address("a"))).toBe(true)
    expect(interrupted).toEqual(["background_command pause", "subagent pause"])
    expect(sibling).toEqual([])
    await f.parks.get(first)!.promise
    await f.restart("exit", [second])
    expect(sibling).toEqual(["background_command runtime", "subagent runtime"])
  } finally { await f.dispose() }
})

const TEXT = "Use the blue palette."

test.each(["agent's own view", "workflow"] as const)("a person's interrupt of one agent with their message queued, from the %s, cuts only its turn, and its next request reads the message", async (from) => {
  const f = await fixture()
  try {
    const { first, second } = await f.pair()
    const member = await f.member(first)
    const control = liveSessionControl(f.store, member.sessionId)!
    const kills = backgroundWork(f, first)
    expect(await f.message(member.sessionId, { text: TEXT })).toEqual({ status: "delivered", startsTurn: false })
    // The agent was admitted and works on, so the cut asks for no new grant.
    f.setHandBackEnabled(false)
    const a = await f.address("a")
    const interrupt = () => from === "workflow" ? f.runner.interrupt("person", a) : control.member!.interrupt("person")
    // A double press before the message is read is one cut.
    const pressed = Promise.all([interrupt(), interrupt()])
    expect([await control.state(), control.member!.interruptedAt, await f.runner.cut(a)]).toEqual(["running", undefined, undefined])
    expect(await pressed).toEqual([true, true])
    expect((await f.resumed.get(first)!.promise).split(TEXT)).toHaveLength(2)
    expect(await f.saved(member)).toEqual(["interrupted by person", JSON.stringify(TEXT)])
    expect({ parked: f.interrupted, rows: f.shownRows, kills, requests: [f.counts.get(first), f.counts.get(second)], state: await control.state(), aggregate: f.aggregate })
      .toEqual({ parked: [], rows: [`${member.sessionId} Interrupted`], kills: [], requests: [2, 1], state: "running", aggregate: [] })
    // The message is read, so the next interrupt holds the agent.
    expect(await interrupt()).toBe(true)
    await f.parks.get(first)!.promise
    expect([await control.state(), kills, f.counts.get(first)]).toEqual(["interrupted", ["background_command pause", "subagent pause"], 2])
    expect(await f.saved(member)).toEqual(["interrupted by person", JSON.stringify(TEXT), "interrupted by person"])
  } finally { await f.dispose() }
})

test.each(["whole workflow", "parent agent"] as const)("an interrupt by or of the %s still holds the agent that has the person's unread message", async (kind) => {
  const f = await fixture()
  try {
    const { first, second } = await f.pair()
    const member = await f.member(first)
    await f.message(member.sessionId, { text: TEXT })
    expect(await (kind === "whole workflow" ? f.runner.interrupt("person") : f.runner.interrupt("agent", await f.address("a")))).toBe(true)
    await f.parks.get(first)!.promise
    if (kind === "whole workflow") await f.parks.get(second)!.promise
    await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
    expect([f.counts.get(first), f.counts.get(second), await liveSessionControl(f.store, member.sessionId)!.state()]).toEqual([1, 1, "interrupted"])
    expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    expect(await f.resumed.get(first)!.promise).toContain(TEXT)
  } finally { await f.dispose() }
})

test.each((["agent", "workflow"] as const).flatMap((to) => (["person", "parent"] as const).flatMap((from) => (["turn", "work"] as const).map((cuts) => [from, to, cuts] as const))))("an interrupt of one agent that overtakes the save of a message from the %s through the %s cuts its %s at once and then follows who sent it", async (from, to, cuts) => {
  const f = await fixture()
  const holding = Promise.withResolvers<void>()
  const save = Promise.withResolvers<void>()
  try {
    const { first } = await f.pair()
    const member = await f.member(first)
    const control = liveSessionControl(f.store, member.sessionId)!
    const kills = backgroundWork(f, first)
    if (cuts === "work") {
      f.waitOnWork(first)
      while (await control.state() !== "waiting_on_work") await Bun.sleep(1)
    }
    const gated = async (kind: string) => { if (kind === (to === "agent" ? QUEUED_USER_INPUT_IN_FLIGHT_KIND : ADDRESSED_WORKFLOW_MESSAGE_IN_FLIGHT_KIND)) { holding.resolve(); await save.promise } }
    const writer = { ...f.store, swapInFlight: async (...args: Parameters<typeof f.store.swapInFlight>) => { if (args[4] !== null) await gated(args[1]); return f.store.swapInFlight(...args) }, putInFlight: async (...args: Parameters<typeof f.store.putInFlight>) => { await gated(args[1]); return f.store.putInFlight(...args) } }
    const deps = { manager: f.manager, projectionReader: f.store, eventWriter: writer }
    const message: ChatInputLike = { text: TEXT, producer: from === "person" ? { kind: "human" } : { kind: "session", sessionId: "parent", conversationId: "parent-conversation", toolUseId: "message", hop: 0, envelope: { name: "Parent", relation: "parent", waits: false } } }
    const sending = to === "agent" ? deliverSessionInput(deps, member.sessionId, message) : deliverWorkflowInput(deps, "session", message, await f.address("a"))
    await holding.promise
    const interrupting = control.member!.interrupt("person")
    expect(kills).toEqual([])
    save.resolve()
    expect(await sending).toMatchObject({ status: "delivered" })
    expect(await interrupting).toBe(true)
    if (from === "person") {
      expect(await f.resumed.get(first)!.promise).toContain(TEXT)
      expect([await control.state(), kills, await f.saved(member)]).toEqual(["running", [], ["interrupted by person", JSON.stringify(TEXT)]])
    } else {
      await f.parks.get(first)!.promise
      expect([await control.state(), kills, f.counts.get(first), (await f.saved(member)).filter((entry) => entry === "interrupted by person")]).toEqual(["interrupted", ["background_command pause", "subagent pause"], 1, ["interrupted by person"]])
    }
  } finally { save.resolve(); await f.dispose() }
})

test.each((["an exit left unread", "was sent while the run was down", "it read before the exit"] as const).flatMap((message) => (["before its environment opens", "while it opens its environment"] as const).map((when) => [message, when] as const)))("a person's interrupt of one re-entered agent with a message that %s, %s, keeps the wait only for an unread message", async (message, when) => {
  const f = await fixture()
  const gate = Promise.withResolvers<void>()
  try {
    const { first } = await f.pair()
    const member = await f.member(first)
    const a = await f.address("a")
    const send = async () => { expect((await deliverWorkflowInput({ manager: f.manager, projectionReader: f.store, eventWriter: f.store }, "session", { text: TEXT }, a)).status).not.toBe("refused") }
    const down = message === "was sent while the run was down"
    if (down) { await f.runner.interrupt("person", a); await f.parks.get(first)!.promise } else await send()
    if (message === "it read before the exit") { await f.runner.interrupt("person", a); await f.resumed.get(first)!.promise }
    await f.stop()
    if (down) await send()
    const before = { requests: f.counts.get(first)!, cuts: (await f.saved(member)).filter((entry) => entry === "interrupted by person").length }
    const opening = Promise.withResolvers<void>()
    f.onOpen(async ({ sessionId }) => {
      if (sessionId === member.sessionId) { opening.resolve(); await gate.promise }
      return undefined
    })
    let pressed: Promise<boolean> | undefined
    // The registration of the agent's control is the first moment a surface can interrupt it.
    const unsubscribe = onLiveWorkChanged(f.store, (key) => {
      if (when === "before its environment opens" && key === `session:${member.sessionId}`) queueMicrotask(() => { pressed ??= f.runner.interrupt("person", a) })
    })
    await f.start(down ? a : "exit")
    await opening.promise
    unsubscribe()
    pressed ??= f.runner.interrupt("person", a)
    const unread = message !== "it read before the exit"
    if (unread) expect([await f.runner.cut(a), await liveSessionControl(f.store, member.sessionId)!.state()]).toEqual([undefined, "running"])
    gate.resolve()
    expect(await pressed).toBe(true)
    if (unread) expect((await f.resumed.get(first)!.promise).split(TEXT)).toHaveLength(2)
    else await f.parks.get(first)!.promise
    const saved = await f.saved(member)
    expect({
      state: await liveSessionControl(f.store, member.sessionId)!.state(), requests: f.counts.get(first)! - before.requests, parks: f.interrupted.filter((id) => id === first).length,
      messages: saved.filter((entry) => entry === JSON.stringify(TEXT)).length, cuts: saved.filter((entry) => entry === "interrupted by person").length - before.cuts,
    }).toEqual(unread ? { state: "running", requests: 1, parks: 1, messages: 1, cuts: 0 } : { state: "interrupted", requests: 0, parks: 2, messages: 1, cuts: 1 })
  } finally { gate.resolve(); await f.dispose() }
})

test.each(["Resume", "message", "Resume after a restart"] as const)("a %s of an interrupted agent continues the subagent that the interrupt paused before the agent's next request, and no other", async (handBack) => {
  const requestsAtResume: number[] = []
  const continued: string[] = []
  const f = await fixture(false, undefined, false, undefined, async (parentSessionId, childSessionId) => {
    continued.push(`${parentSessionId} ${childSessionId}`)
    requestsAtResume.push(f.counts.get(first)!)
    return { ok: true }
  })
  const { first } = await f.pair()
  try {
    const member = await f.member(first)
    for (const [id, end] of [
      ["paused-child", { reason: "paused", pausedBy: "runtime", withParent: true }],
      ["agent-child", { reason: "paused", pausedBy: "agent" }],
      ["person-child", { reason: "paused", pausedBy: "person" }],
    ] as const) {
      await publishTestSubagent(f.manager, f.root, id, member.sessionId, member.conversationId)
      await f.recordEnd({ sessionId: id, conversationId: `${id}-conversation` }, end)
      await f.store.append(prepareSessionFactAppend(id, buildSubagentPaused({ childRunId: `${id}-run`, pausedBy: end.pausedBy === "agent" ? "person" : end.pausedBy })))
    }
    expect(await f.runner.interrupt("person")).toBe(true)
    await Promise.all([...f.parks.values()].map(({ promise }) => promise))
    if (handBack === "Resume after a restart") await f.restart("exit")
    expect(continued).toEqual([])
    const requests = f.counts.get(first)!
    if (handBack === "message") expect(await f.message(member.sessionId)).toMatchObject({ status: "delivered", startsTurn: true })
    else expect(await f.runner.handBack()).toEqual({ kind: "continued" })
    await f.resumed.get(first)!.promise
    expect(continued).toEqual([`${member.sessionId} paused-child`])
    expect(requestsAtResume).toEqual([requests])
  } finally { await f.dispose() }
})

test("a Resume that overtakes a subagent's pause waits for the subagent to stop and then continues it", async () => {
  const continued: string[] = []
  const f = await fixture(false, undefined, false, undefined, async (_parentSessionId, childSessionId) => {
    continued.push(childSessionId)
    return { ok: true }
  })
  try {
    const { first } = await f.pair()
    const member = await f.member(first)
    await publishTestSubagent(f.manager, f.root, "slow-child", member.sessionId, member.conversationId)
    const stopping = Promise.withResolvers<void>()
    const done = Promise.withResolvers<BackgroundWorkResult>()
    f.backgrounds.get(first)!.tasks.track({ done: done.promise, meta: { id: "slow-child-run", type: "subagent", description: "slow", toolUseId: "slow-call" }, kill: { run: () => { stopping.resolve() } } })
    expect(await f.runner.interrupt("person", await f.address("a"))).toBe(true)
    await stopping.promise
    await f.parks.get(first)!.promise
    expect(await f.runner.handBack(await f.address("a"))).toEqual({ kind: "continued" })
    await new Promise<void>((resolve) => { setTimeout(resolve, 20) })
    expect(continued).toEqual([])
    // The subagent records its turn end only after its own commands ended.
    await f.recordEnd({ sessionId: "slow-child", conversationId: "slow-child-conversation" }, { reason: "paused", pausedBy: "runtime", withParent: true })
    await f.store.append(prepareSessionFactAppend("slow-child", buildSubagentPaused({ childRunId: "slow-child-run", pausedBy: "runtime" })))
    done.resolve({ status: "interrupted", content: "", interruptedBy: "runtime" })
    await f.resumed.get(first)!.promise
    expect(continued).toEqual(["slow-child"])
  } finally { await f.dispose() }
})
