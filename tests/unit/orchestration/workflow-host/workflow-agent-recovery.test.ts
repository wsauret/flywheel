import { readWorkflowContinuationSequence } from "../../../../src/workflows/vm/recovery/recovery-fold.js"
import { expect, test } from "bun:test"
import { liveSessionControl } from "../../../../src/orchestration/session/control/live-session-control"
import { authorizePlannedSessionContinuation } from "../../../../src/orchestration/session/control/planned-session-continuation"
import { readPlannedSessionContinuationAsync, plannedContinuationSwap, readPlannedContinuationCell } from "../../../../src/orchestration/session/conversation/tree/planned-continuation-cell"
import { fixture } from "./_workflow-agent-interruption-fixture"

test("a planned handover leaves a live member's capacity deadline for its successor", async () => {
  const continuesAt = Date.now() + 60_000
  const f = await fixture(false, undefined, false, { capacityAt: continuesAt })
  try {
    const waiting = f.capacityAttempt!
    const sibling = f.attempts.find((id) => id !== waiting)!
    const member = await f.member(waiting)
    expect(await readPlannedSessionContinuationAsync(f.store, member.sessionId)).toMatchObject({ continuesAt })
    expect(await f.runner.interruptForReplacement()).toBe(true)
    expect(await readPlannedSessionContinuationAsync(f.store, member.sessionId)).toMatchObject({ continuesAt })
    f.closeCapacity()
    await f.restart("planned", [sibling])
    expect(f.counts.get(waiting)).toBe(1)
    expect(f.counts.get(sibling)).toBe(2)
    expect(await readPlannedSessionContinuationAsync(f.store, member.sessionId)).toMatchObject({ continuesAt })
  } finally { await f.dispose() }
})

test("the workflow's resumed control commits before its authority disappears and its agents reopen", async () => {
  const f = await fixture()
  try {
    expect(await f.runner.interruptForReplacement()).toBe(true)
    let cutSequence: number | undefined
    const resumedMembers: string[] = []
    f.onAttach(async (sessionId) => {
      expect(await readPlannedSessionContinuationAsync(f.store, "session")).toBeNull()
      expect(await readWorkflowContinuationSequence(f.store, "session")).toBeGreaterThan(cutSequence ?? Infinity)
      resumedMembers.push(sessionId)
    })
    await f.restart("planned", f.attempts, async () => {
      cutSequence = await readWorkflowContinuationSequence(f.store, "session")
      if (cutSequence === undefined) throw new Error("missing workflow cut sequence")
      await authorizePlannedSessionContinuation({ reader: f.store, writer: f.store, continuation: {
        target: { kind: "workflow", workflowId: "session" }, handoffId: "recovery", boundary: { kind: "workflow", sequence: cutSequence },
      } })
      const cell = await readPlannedContinuationCell(f.store, "session")
      if (!cell) throw new Error("missing workflow continuation")
      return plannedContinuationSwap(cell.row, null)
    })
    expect(resumedMembers).toHaveLength(f.attempts.length)
  } finally { await f.dispose() }
})

test("a planned successor restores person and parent parks independently and targeted Resume leaves its sibling parked", async () => {
  const f = await fixture()
  try {
    const a = await f.address("a")
    const b = await f.address("b")
    const { first, second } = await f.pair()
    await f.runner.interrupt("person", a)
    await f.runner.interrupt("agent", b)
    await Promise.all([...f.parks.values()].map(({ promise }) => promise))
    await f.restart("planned")
    expect(f.counts.get(first)).toBe(1)
    expect(f.counts.get(second)).toBe(1)
    expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: "person" })
    expect(await f.runner.cut(b)).toEqual({ kind: "interrupt", by: "agent" })
    expect(await f.runner.cut()).toEqual({ kind: "interrupt", by: "person" })
    expect(await f.runner.handBack(b)).toEqual({ kind: "continued" })
    await f.resumed.get(second)!.promise
    expect(f.counts.get(first)).toBe(1)
    expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: "person" })
    expect(await f.runner.cut(b)).toBeUndefined()
  } finally { await f.dispose() }
})

test.each([
  ["person", "planned"],
  ["agent", "planned"],
  ["capacity", "planned"],
  ["capacity", "addressed"],
  ["unowned crash", "addressed"],
] as const)("a %s park survives a %s wake of its sibling", async (park, wake) => {
  const f = await fixture()
  try {
    const a = await f.address("a")
    const b = await f.address("b")
    const { first, second } = await f.pair()
    const member = await f.member(first)
    const continuesAt = Date.now() + 60_000
    if (park === "capacity") {
      await authorizePlannedSessionContinuation({ reader: f.store, writer: f.store, continuation: { target: { kind: "workflow-agent", sessionId: member.sessionId }, continuesAt } })
    } else if (park !== "unowned crash") {
      await f.runner.interrupt(park, a)
      await f.parks.get(first)!.promise
    }
    expect(await f.runner.interruptForReplacement()).toBe(true)
    await f.restart(wake === "planned" ? "planned" : b, [second], park === "unowned crash" ? () => f.recordEnd(member, { reason: "crash" }) : undefined)
    expect(f.counts.get(first)).toBe(1)
    expect(f.counts.get(second)).toBe(2)
    expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: park === "person" || park === "agent" ? park : "runtime" })
    expect(await f.runner.cut(b)).toBeUndefined()
    expect(f.runner.interruption()).toBeUndefined()
    if (park === "capacity") {
      expect(await readPlannedSessionContinuationAsync(f.store, member.sessionId)).toMatchObject({ continuesAt })
      const due = new Set([member.conversationId])
      expect(f.runner.continueCapacity(due)).toEqual(due)
      await f.resumed.get(first)!.promise
      expect(f.counts.get(first)).toBe(2)
      expect(f.counts.get(second)).toBe(2)
    } else if (park === "unowned crash") {
      expect(await f.runner.interruptForReplacement()).toBe(true)
      await f.restart("planned", [second])
      expect(f.counts.get(first)).toBe(1)
      expect(f.counts.get(second)).toBe(3)
    }
  } finally { await f.dispose() }
})

test("a direct peer message waits for the exact workflow member's authorized recovery", async () => {
  const f = await fixture()
  try {
    const { first, second } = await f.pair()
    const member = await f.member(first)
    const sibling = await f.member(second)
    const send = (text: string) => f.message(member.sessionId, {
      text, producer: { kind: "session", sessionId: sibling.sessionId, conversationId: sibling.conversationId, toolUseId: text, hop: 0 },
    })
    const checked = Promise.withResolvers<void>()
    f.onAttach(async (sessionId) => {
      if (sessionId !== member.sessionId) return
      try {
        // The workflow committed a running attempt, but no controller owns its input yet.
        await f.deactivateMember(sessionId)
        expect(liveSessionControl(f.store, sessionId)).toBeUndefined()
        await f.recordEnd(member, { reason: "crash", recovery: true })
        expect(await send("no owner")).toEqual({ status: "refused", reason: "settled" })
        await authorizePlannedSessionContinuation({ reader: f.store, writer: f.store, continuation: {
          target: { kind: "workflow", workflowId: "session" }, handoffId: "recovery",
        } })
        await f.recordEnd(member, { reason: "crash" })
        expect(await send("unowned cut")).toEqual({ status: "refused", reason: "settled" })
        await f.recordEnd(member, { reason: "crash", recovery: true })
        expect(await send("private recovery input")).toEqual({ status: "delivered", startsTurn: false })
        expect(f.counts.get(first)).toBe(1)
        checked.resolve()
      } catch (error) { checked.reject(error) }
    })
    await f.runner.interruptForReplacement()
    await Promise.all([f.restart("planned", [first, second]), checked.promise])
    expect(await f.resumed.get(first)!.promise).toContain("private recovery input")
    expect(await f.resumed.get(second)!.promise).not.toContain("private recovery input")
  } finally { await f.dispose() }
})

