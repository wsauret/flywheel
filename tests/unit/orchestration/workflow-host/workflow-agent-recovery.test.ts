import { readWorkflowContinuationSequence } from "../../../../src/workflows/vm/recovery/recovery-fold.js"
import { expect, test } from "bun:test"
import { liveSessionControl } from "../../../../src/orchestration/session/control/live-session-control"
import { putCapacityWait, readCapacityWait } from "../../../../src/orchestration/session/control/capacity-wait-cell"
import { putHostedWorkflow } from "../../../../src/orchestration/session/control/hosted-workflow-cell"
import { workCopyEnvironment } from "../../../helpers/work-copy"
import { fixture } from "./_workflow-agent-interruption-fixture"

test("an exit leaves a live member's capacity deadline for its successor", async () => {
  const continuesAt = Date.now() + 60_000
  const f = await fixture(false, undefined, false, { capacityAt: continuesAt })
  try {
    const waiting = f.capacityAttempt!
    const sibling = f.attempts.find((id) => id !== waiting)!
    const member = await f.member(waiting)
    expect(await readCapacityWait(f.store, member.sessionId)).toMatchObject({ continuesAt })
    await f.restart("exit", [sibling], async () => {
      expect(await readCapacityWait(f.store, member.sessionId)).toMatchObject({ continuesAt })
    })
    expect(f.counts.get(waiting)).toBe(1)
    expect(f.counts.get(sibling)).toBe(2)
    expect(await readCapacityWait(f.store, member.sessionId)).toMatchObject({ continuesAt })
  } finally { await f.dispose() }
})

test("the workflow's resumed control commits before its agents reopen after an exit", async () => {
  const f = await fixture()
  try {
    let cutSequence: number | undefined
    const resumedMembers: string[] = []
    f.onAttach(async (sessionId) => {
      expect(await readWorkflowContinuationSequence(f.store, "session")).toBeGreaterThan(cutSequence ?? Infinity)
      resumedMembers.push(sessionId)
    })
    await f.restart("exit", f.attempts, async () => {
      cutSequence = await readWorkflowContinuationSequence(f.store, "session")
      if (cutSequence === undefined) throw new Error("missing workflow cut sequence")
    })
    expect(resumedMembers).toHaveLength(f.attempts.length)
  } finally { await f.dispose() }
})

test("a successor after exit restores person and parent parks independently and targeted Resume leaves its sibling parked", async () => {
  const f = await fixture()
  try {
    const a = await f.address("a")
    const b = await f.address("b")
    const { first, second } = await f.pair()
    await f.runner.interrupt("person", a)
    await f.runner.interrupt("agent", b)
    await Promise.all([...f.parks.values()].map(({ promise }) => promise))
    const kept = workCopyEnvironment()
    const member = await f.member(first)
    const opens: boolean[] = []
    f.onOpen(async ({ sessionId, settles }) => {
      if (sessionId !== member.sessionId) return undefined
      opens.push(settles === true)
      return kept.environment
    })
    await f.restart("exit")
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
    expect(opens).toEqual([])
    await f.runner.abort("person")
    await f.running
    expect(opens).toEqual([true])
    expect(kept.log).toEqual(["land end", "release settled"])
  } finally { await f.dispose() }
})

test.each([
  ["person", "exit"],
  ["agent", "exit"],
  ["capacity", "exit"],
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
      await putCapacityWait(f.store, { sessionId: member.sessionId, continuesAt })
    } else if (park !== "unowned crash") {
      await f.runner.interrupt(park, a)
      await f.parks.get(first)!.promise
    }
    const opened: string[] = []
    f.onOpen(async ({ sessionId }) => { opened.push(sessionId); return undefined })
    await f.restart(wake === "exit" ? wake : b, [second], park === "unowned crash" ? () => f.recordEnd(member, { reason: "crash" }) : undefined)
    expect(f.counts.get(first)).toBe(1)
    expect(f.counts.get(second)).toBe(2)
    expect(opened).toEqual([(await f.member(second)).sessionId])
    expect(await f.runner.cut(a)).toEqual({ kind: "interrupt", by: park === "person" || park === "agent" ? park : "runtime" })
    expect(await f.runner.cut(b)).toBeUndefined()
    expect(f.runner.interruption()).toBeUndefined()
    if (park === "capacity") {
      expect(await readCapacityWait(f.store, member.sessionId)).toMatchObject({ continuesAt })
      const due = new Set([member.conversationId])
      expect(f.runner.continueCapacity(due)).toEqual(due)
      await f.resumed.get(first)!.promise
      expect(opened.at(-1)).toBe(member.sessionId)
      expect(f.counts.get(first)).toBe(2)
      expect(f.counts.get(second)).toBe(2)
    } else if (park === "unowned crash") {
      await f.restart("exit", [second])
      expect(f.counts.get(first)).toBe(1)
      expect(f.counts.get(second)).toBe(3)
    } else {
      expect(await f.message(member.sessionId, { text: "Continue only this member." })).toMatchObject({ status: "delivered" })
      expect(await f.resumed.get(first)!.promise).toContain("Continue only this member.")
      expect(opened.at(-1)).toBe(member.sessionId)
    }
  } finally { await f.dispose() }
})

test("a direct peer message waits for the exact workflow member whose work will continue", async () => {
  const f = await fixture()
  try {
    const { first, second } = await f.pair()
    const member = await f.member(first)
    const sibling = await f.member(second)
    const send = (text: string) => f.message(member.sessionId, {
      text, producer: { kind: "session", sessionId: sibling.sessionId, conversationId: sibling.conversationId, toolUseId: text, hop: 0, envelope: { name: "Sibling", relation: "sibling", waits: false } },
    })
    const checked = Promise.withResolvers<void>()
    f.onAttach(async (sessionId) => {
      if (sessionId !== member.sessionId) return
      try {
        // The workflow committed a running attempt, but no controller owns its input yet.
        await f.deactivateMember(sessionId)
        expect(liveSessionControl(f.store, sessionId)).toBeUndefined()
        await f.recordEnd(member, { reason: "crash", recovery: true })
        expect(await send("not hosted")).toEqual({ status: "refused", reason: "settled" })
        await putHostedWorkflow(f.store, "session")
        await f.recordEnd(member, { reason: "crash" })
        expect(await send("unowned cut")).toEqual({ status: "refused", reason: "settled" })
        await f.recordEnd(member, { reason: "crash", recovery: true })
        expect(await send("private recovery input")).toEqual({ status: "delivered", startsTurn: false })
        expect(f.counts.get(first)).toBe(1)
        checked.resolve()
      } catch (error) { checked.reject(error) }
    })
    await Promise.all([f.restart("exit", [first, second]), checked.promise])
    expect(await f.resumed.get(first)!.promise).toContain("private recovery input")
    expect(await f.resumed.get(second)!.promise).not.toContain("private recovery input")
  } finally { await f.dispose() }
})

