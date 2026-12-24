import { expect, spyOn, test } from "bun:test"
import { CONTINUATION_MESSAGES, interruptedTurnEnd, turnEndOfEntry } from "../../../../src/orchestration/session/conversation/turn-end-record"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { readOwedWork } from "../../../../src/orchestration/session/control/owed-work"
import { readPendingTurnEnd } from "../../../../src/orchestration/session/control/chat-session-run-evidence"
import { loadQueueSnapshotFromReader } from "../../../../src/workflows/vm/recovery/workflow-view"
import { fixture } from "./_workflow-agent-interruption-fixture"
import { publishTestSubagent } from "../session/_session-manager-fixtures"

// An exit that begins right after the person's Interrupt keeps that
// interrupt's own turn end, so the next start leaves the agent interrupted
// (PI-INTERACTION-102, ARCH-SESSIONS-018).
test("an exit right after a person's Interrupt of one agent keeps that agent interrupted while its cut turn ends after its sibling's, and shows no interrupt on the sibling", async () => {
  const f = await fixture()
  const unwind = Promise.withResolvers<void>()
  try {
    const { first, second } = await f.pair()
    f.unwinds.set(first, unwind.promise)
    const siblingParked = f.parks.get(second)!.promise
    const interrupted = f.runner.interrupt("person", await f.address("a"))
    const restarted = f.restart("exit", [second])
    await siblingParked
    // Time for an exit that does not wait for the agent to abort it.
    await Bun.sleep(20)
    unwind.resolve()
    expect(await interrupted).toBe(true)
    await restarted
    expect(f.shownInterrupts).toEqual([(await f.member(first)).sessionId])
    expect(f.counts.get(first)).toBe(1)
    expect(await f.runner.cut(await f.address("a"))).toEqual({ kind: "interrupt", by: "person" })
  } finally { unwind.resolve(); await f.dispose() }
})

test.each([
  ["exit", "running"],
  ["person", "running"],
  ["exit", "parked"],
] as const)("a newer %s cut wins over a queued Resume at shutdown with a %s sibling", async (by, sibling) => {
  const f = await fixture()
  try {
    const { first, second } = await f.pair()
    const a = await f.address("a")
    if (sibling === "parked") {
      expect(await f.runner.interrupt("person", await f.address("b"))).toBe(true)
      await f.parks.get(second)!.promise
    }
    expect(await f.runner.interrupt("person", a)).toBe(true)
    await f.parks.get(first)!.promise
    expect(await f.runner.handBack(a)).toEqual({ kind: "continued" })
    if (by === "person") expect(await f.runner.interrupt("person", a)).toBe(true)
    const continued = by === "person" ? [second] : sibling === "parked" ? [first] : [first, second]
    await f.restart("exit", continued, async () => {
      expect(f.counts.get(first)).toBe(1)
    })
    if (by === "person") {
      expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: "person" })
      expect(await f.runner.handBack(a)).toEqual({ kind: "continued" })
    }
    const request = await f.resumed.get(first)!.promise
    expect(request.split("Do the work.")).toHaveLength(2)
    expect(request).toContain(CONTINUATION_MESSAGES.resumed)
  } finally { await f.dispose() }
})

test("an Interrupt after a Resume queued during unwind prevents a stale request before exit", async () => {
  const f = await fixture()
  const unwind = Promise.withResolvers<void>()
  try {
    const { first, second } = await f.pair()
    const a = await f.address("a")
    f.unwinds.set(first, unwind.promise)
    const interrupted = [f.runner.interrupt("person", a)]
    expect(await f.runner.handBack(a)).toEqual({ kind: "continued" })
    interrupted.push(f.runner.interrupt("person", a))
    unwind.resolve()
    expect(await Promise.all(interrupted)).toEqual([true, true])
    await f.parks.get(first)!.promise
    const parkedAgain = Promise.withResolvers<void>()
    f.parks.set(first, parkedAgain)
    expect(await Promise.race([parkedAgain.promise.then(() => "parked"), f.resumed.get(first)!.promise.then(() => "requested")])).toBe("parked")
    await f.restart("exit", [second])
    expect(f.counts.get(first)).toBe(1)
    expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: "person" })
  } finally { unwind.resolve(); await f.dispose() }
})

test("a run that the runtime ends while an interrupted agent still unwinds saves that agent's interrupt before the record of its sibling's Resume", async () => {
  const f = await fixture()
  const unwind = Promise.withResolvers<void>()
  try {
    const { first, second } = await f.pair()
    const { conversationId } = await f.member(second)
    f.unwinds.set(second, unwind.promise)
    const savedAtNarrowing: unknown[] = []
    const append = f.localStore.appendBatch.bind(f.localStore)
    f.localStore.appendBatch = async (events) => {
      if (events.some(({ type, payload }) => type === "workflow.run.cut.updated" && JSON.stringify(payload).includes("unstarted"))) savedAtNarrowing.push(await readPendingTurnEnd(f.store, conversationId))
      return append(events)
    }
    expect(await f.runner.interrupt("person")).toBe(true)
    await f.parks.get(first)!.promise
    const resumed = f.runner.handBack(await f.address("a"))
    await f.resumed.get(first)!.promise
    const ended = f.runner.abort("runtime")
    unwind.resolve()
    await ended
    await f.running
    await resumed
    await f.runner.dispose()
    expect(savedAtNarrowing).toEqual([interruptedTurnEnd("person")])
  } finally { unwind.resolve(); await f.dispose() }
})

test("an exit right after a person's Interrupt of each agent keeps every agent interrupted", async () => {
  const f = await fixture()
  try {
    expect(await f.runner.interrupt("person", await f.address("a"))).toBe(true)
    expect(await f.runner.interrupt("person", await f.address("b"))).toBe(true)
    await f.restart("exit")
    expect([...f.counts.values()]).toEqual([1, 1])
    expect(await f.runner.cut()).toEqual({ kind: "interrupt", by: "person" })
  } finally { await f.dispose() }
})

// No loop of the agent runs yet, so none saves the interrupt.
test.each([
  ["whose new start is not committed yet", "before the exit's cut"],
  ["that still opens", "before the exit's cut"],
  ["that still opens", "after the exit's cut"],
  ["that still opens", "in a run that started too late for the exit's cut"],
] as const)("an exit keeps a person's Interrupt of an agent %s, made %s", async (state, made) => {
  const f = await fixture()
  const release = Promise.withResolvers<void>()
  try {
    const { first, second } = await f.pair()
    const a = await f.address("a")
    const { sessionId } = await f.member(first)
    await f.stop()
    const reached = Promise.withResolvers<void>()
    const hold = async (): Promise<void> => { reached.resolve(); await release.promise }
    const commit = f.manager.commitWorkflow
    using _commit = spyOn(f.manager, "commitWorkflow").mockImplementation(async (input) => {
      if (state === "whose new start is not committed yet" && input.events.some(({ type }) => type === "attempt.started")) await hold()
      return commit(input)
    })
    f.onAttach(async (memberSessionId) => { if (state === "that still opens" && memberSessionId === sessionId) await hold() })
    await f.start("exit")
    await reached.promise
    if (made === "after the exit's cut") await f.runner.interruptForExit()
    const interrupted = f.runner.interrupt("person", a)
    if (made === "before the exit's cut") await f.runner.interruptForExit()
    const ended = f.endRun()
    release.resolve()
    expect(await interrupted).toBe(true)
    await ended
    await f.reopen("exit", [second])
    expect(f.counts.get(first)).toBe(1)
    expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: "person" })
  } finally { release.resolve(); await f.dispose() }
})

test("an exit keeps a person's Interrupt of an agent whose brief is not committed yet, and its Resume starts it on that brief", async () => {
  const f = await fixture(true)
  const release = Promise.withResolvers<void>()
  try {
    const reached = Promise.withResolvers<void>()
    const { sessionId: earlier } = await f.member((await f.pair()).first)
    const update = f.manager.updateLifecycleState
    using _update = spyOn(f.manager, "updateLifecycleState").mockImplementation(async (id, state) => {
      if (state === "active" && id !== earlier) { reached.resolve(); await release.promise }
      return update(id, state)
    })
    for (const { resolve } of f.finishes.values()) resolve()
    await reached.promise
    const c = await f.address("c")
    const attempt = (await loadQueueSnapshotFromReader(f.store, "session"))!.attempts.find(({ definitionId }) => definitionId === "c")!.id
    const { conversationId } = await f.member(attempt)
    await f.runner.interruptForExit()
    const interrupted = f.runner.interrupt("person", c)
    const ended = f.endRun()
    release.resolve()
    expect(await interrupted).toBe(true)
    await ended
    expect(await readPendingTurnEnd(f.store, conversationId)).toEqual(interruptedTurnEnd("person"))

    const parked = Promise.withResolvers<void>()
    f.parks.set(attempt, parked)
    await f.start("exit")
    await parked.promise
    expect(f.counts.get(attempt)).toBeUndefined()
    const requested = Promise.withResolvers<void>()
    f.onRequest((id) => { if (id === attempt) requested.resolve() })
    expect(await f.runner.handBack(c)).toEqual({ kind: "continued" })
    await requested.promise
    expect(f.opened.get(attempt)!.split("Do the work.")).toHaveLength(2)
  } finally { release.resolve(); await f.dispose() }
})

// The supervisor cuts children first. An already admitted Interrupt can
// reach the workflow on either side of the agent's own exit cut.
test.each(["before", "after"] as const)("a person's Interrupt %s the agent's exit cut also pauses the subagent already cut by exit", async (order) => {
  const f = await fixture()
  try {
    const { first, second } = await f.pair()
    const a = await f.address("a")
    const member = await f.member(first)
    await publishTestSubagent(f.manager, f.root, "cut-child", member.sessionId, member.conversationId)
    await f.recordEnd({ sessionId: "cut-child", conversationId: "cut-child-conversation" }, interruptedTurnEnd("exit"))
    if (order === "after") await f.runner.interruptForExit()
    expect(await f.runner.interrupt("person", a)).toBe(true)
    await f.parks.get(first)!.promise
    await f.restart("exit", [second], async () => {
      expect(await readPendingTurnEnd(f.store, member.conversationId)).toEqual(interruptedTurnEnd("person"))
      const tree = (await tryOpenConversationTree({ store: f.store, sessionId: member.sessionId, conversationId: member.conversationId }))!
      try {
        expect((await tree.getBranch()).map(turnEndOfEntry).filter((end) => end?.reason === "paused" && end.pausedBy === "person")).toHaveLength(1)
      } finally { tree.dispose() }
      expect(await readPendingTurnEnd(f.store, "cut-child-conversation")).toEqual(interruptedTurnEnd("with-parent"))
      expect(await readOwedWork(f.store, "cut-child")).toBeUndefined()
    })
    expect(f.counts.get(first)).toBe(1)
  } finally { await f.dispose() }
})
