import { describe, expect, test } from "bun:test"
import { createEffect, createMemo, createRoot, createSignal } from "solid-js"
import type { ReadTimers } from "../../../../src/protocol/client/runtime/background-reads.js"
import { RuntimeLaneLost, RuntimeSilent } from "../../../../src/protocol/client/runtime/connection-failures.js"
import { currentOf, DELAYED, hold, IDLE, READING, readingOf, shownOf, type Held, type Reading } from "../../../../src/protocol/runtime/reading.js"
import { createReading as terminalReader } from "../../../../src/tui/hooks/state/domains/create-reading.js"
import { createReading as webReader } from "../../../../webview/src/client/reading/create-reading.js"
import { RuntimeCallTimeout } from "../../../../src/protocol/rpc/runtime-client-deadlines.js"
import { fakeLanes } from "../../../helpers/fake-lanes.js"
import { runtimeQuery } from "../../../helpers/runtime-dispatch.js"

type Value = string | null
const ready = (value: Value): Reading<Value> => ({ kind: "ready", value })
const failed = { kind: "failed", cause: "offline" } as const
const A = { kind: "ready", value: "A", scope: "a" } as const

describe("the one rule for a value whose scope changes", () => {
  const table: readonly [string, readonly [string | undefined, Reading<Value>][], Held<Value>][] = [
    ["a first read", [["a", READING]], { kind: "reading", scope: "a" }],
    ["a first read that waits for the connection", [["a", DELAYED]], { kind: "delayed", scope: "a" }],
    ["a first read that failed", [["a", failed]], { ...failed, scope: "a" }],
    ["another scope that is being read", [["a", ready("A")], ["b", READING]], { ...A, current: false, newer: READING }],
    ["another scope that waits for the connection", [["a", ready("A")], ["b", DELAYED]], { ...A, current: false, newer: DELAYED }],
    ["another scope that failed", [["a", ready("A")], ["b", READING], ["b", failed]], { ...failed, scope: "b" }],
    ["another scope that answered", [["a", ready("A")], ["b", READING], ["b", ready("B")]], { kind: "ready", value: "B", scope: "b", current: true }],
    ["another scope that has none", [["a", ready("A")], ["b", ready(null)]], { kind: "ready", value: null, scope: "b", current: true }],
    ["a second change before the first answer", [["a", ready("A")], ["b", READING], ["c", READING]], { ...A, current: false, newer: READING }],
    ["a return before the other scope answered", [["a", ready("A")], ["b", READING], ["a", READING]], { ...A, current: true, newer: READING }],
    ["a reread that failed", [["a", ready("A")], ["a", failed]], { ...A, current: true, newer: failed }],
    ["a reread that waits for the connection", [["a", ready("A")], ["a", DELAYED]], { ...A, current: true, newer: DELAYED }],
    ["a return to a scope whose last reread failed", [["a", ready("A")], ["b", ready("B")], ["a", { kind: "ready", value: "A", newer: failed }]], { ...A, current: true, newer: failed }],
    ["a return to a scope that never answered", [["a", ready("A")], ["b", ready("B")], ["c", failed]], { ...failed, scope: "c" }],
    ["a cleared choice", [["a", ready("A")], [undefined, READING]], IDLE],
    ["a choice after a cleared one", [["a", ready("A")], [undefined, READING], ["b", READING]], { kind: "reading", scope: "b" }],
  ]
  test.each(table)("%s", (_name, steps, expected) => {
    const held = steps.reduce<Held<Value>>((previous, [scope, reading]) => hold<Value>(previous, scope, reading), IDLE)
    expect(held).toEqual(expected)
    const isCurrent = held.kind === "ready" && held.current
    expect(currentOf(held)?.value).toBe(isCurrent ? held.value : undefined)
    // What the wanted scope answered never carries another scope's value.
    expect(readingOf(held).kind === "ready").toBe(isCurrent)
  })

  test("an equal step keeps the reference", () => {
    const value = { rows: [1] }
    const first = hold<typeof value>(IDLE, "a", { kind: "ready", value })
    expect(hold(first, "a", { kind: "ready", value })).toBe(first)
    const waiting = hold(first, "b", READING)
    expect(hold(waiting, "b", READING)).toBe(waiting)
    const unread = hold<typeof value>(IDLE, "a", failed)
    expect(hold(unread, "a", { ...failed })).toBe(unread)
    expect(hold(unread, "b", failed)).not.toBe(unread)
  })
})

describe.each([["the terminal", terminalReader], ["the web client", webReader]] as const)("a one-shot reading in %s", (_client, createReading) => {
  interface Call { readonly scope: string; readonly answer: PromiseWithResolvers<unknown> }
  const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve() }
  function mount(run: (made: ReturnType<typeof rig>) => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => { createRoot((dispose) => { void run(rig()).then(resolve, reject).finally(dispose) }) })
  }
  function rig() {
    const [scope, setScope] = createSignal<string | undefined>("a")
    const [revision, setRevision] = createSignal(0)
    const [readable, setReadable] = createSignal(true)
    const calls: Call[] = []
    const lanes = fakeLanes()
    const waits = new Map<ReturnType<typeof setTimeout>, () => void>()
    const timers: ReadTimers = {
      setTimeout(fire) { const timer = setTimeout(() => {}, 0); clearTimeout(timer); waits.set(timer, fire); return timer },
      clearTimeout(timer) { waits.delete(timer) },
    }
    /** Ends every wait before a reread. */
    const elapse = async () => { const due = [...waits.values()]; waits.clear(); for (const fire of due) fire(); await settle() }
    const reading = createReading<unknown>({ onLane: lanes.onLane, query: runtimeQuery({}) }, () => {
      const key = scope()
      return key === undefined ? undefined : { key, revision: revision(), read: readable() ? () => { const answer = Promise.withResolvers<unknown>(); calls.push({ scope: key, answer }); return answer.promise } : undefined }
    }, timers)
    const answer = async (index: number, value: string | readonly { readonly id: string; readonly parts: readonly number[] }[]) => { calls[index]!.answer.resolve(value); await settle() }
    const fail = async (index: number, cause: unknown = new Error("offline")) => { calls[index]!.answer.reject(cause); await settle() }
    return { ...reading, scope, setScope, setRevision, setReadable, calls, lanes, waits, elapse, answer, fail }
  }

  test("holds the old value over a change, drops a late answer, and shows only the last scope's", () => mount(async ({ held, setScope, answer, fail, calls, refresh, scope }) => {
    await answer(0, "A")
    const pairs: unknown[] = []
    createMemo(() => { pairs.push([scope(), currentOf(held())?.value]) })
    createEffect(() => { pairs.push([scope(), currentOf(held())?.value]) })
    await settle()
    pairs.length = 0
    setScope("b")
    setScope("c")
    await answer(1, "late")
    expect(held()).toMatchObject({ value: "A", current: false, newer: READING })
    expect(pairs.flatMap((pair) => Array.isArray(pair) && pair[1] !== undefined ? [pair] : [])).toEqual([])
    await answer(2, "C")
    expect(held()).toEqual({ kind: "ready", value: "C", scope: "c", current: true })
    void refresh()
    await settle()
    expect(held()).toMatchObject({ value: "C", current: true, newer: READING })
    await fail(3)
    expect(held()).toMatchObject({ value: "C", current: true, newer: { kind: "failed" } })
    setScope("d")
    await fail(4)
    expect(held()).toMatchObject({ kind: "failed" })
    void refresh()
    await settle()
    expect(held()).toEqual({ kind: "reading", scope: "d" })
    await answer(5, "D")
    setScope(undefined)
    expect(held()).toEqual(IDLE)
    expect(calls.map((call) => call.scope)).toEqual(["a", "b", "c", "c", "d", "d"])
  }))

  test("keeps the value while the wanted scope cannot be read yet, and reads a new revision in place", () => mount(async ({ held, setScope, setReadable, setRevision, answer, calls }) => {
    await answer(0, "A")
    setReadable(false)
    setScope("b")
    await settle()
    expect(calls).toHaveLength(1)
    expect(held()).toMatchObject({ value: "A", current: false, newer: READING })
    setReadable(true)
    await answer(1, "B")
    setRevision(1)
    await settle()
    expect(held()).toMatchObject({ value: "B", current: true, newer: READING })
    await answer(2, "B2")
    expect(held()).toEqual({ kind: "ready", value: "B2", scope: "b", current: true })
  }))

  test("is delayed while the connection explains the failure, and the next lane reads again", () => mount(async ({ held, answer, fail, refresh, lanes, calls }) => {
    await fail(0, new RuntimeLaneLost(new Error("closed")))
    expect(held()).toEqual({ kind: "delayed", scope: "a" })
    lanes.open()
    await answer(1, "A")
    void refresh()
    await fail(2, new RuntimeLaneLost(new Error("closed")))
    expect(held()).toMatchObject({ value: "A", current: true, newer: DELAYED })
    lanes.open()
    await answer(3, "A2")
    expect(shownOf(held())).toBe("A2")
    expect(calls).toHaveLength(4)
  }))

  test("reads again on the same lane after the runtime was silent, and drops that wait for any newer read", () => mount(async ({ held, answer, fail, refresh, setScope, lanes, calls, waits, elapse }) => {
    const silent = () => new RuntimeSilent(RuntimeCallTimeout.forDeadline(12_000))
    await fail(0, silent())
    expect(held()).toEqual({ kind: "delayed", scope: "a" })
    await elapse()
    await fail(1, silent())
    await elapse()
    await answer(2, "A")
    expect(held()).toEqual({ kind: "ready", value: "A", scope: "a", current: true })
    expect(waits.size).toBe(0)
    // A person's reread and a new lane each take the place of the wait.
    void refresh()
    await fail(3, silent())
    expect(held()).toMatchObject({ value: "A", current: true, newer: DELAYED })
    void refresh()
    expect(waits.size).toBe(0)
    await fail(4, silent())
    lanes.open()
    expect(waits.size).toBe(0)
    await settle()
    // A late failure of an older read starts no wait behind the newer answer.
    void refresh()
    await answer(6, "A2")
    await fail(5, silent())
    expect([shownOf(held()), waits.size]).toEqual(["A2", 0])
    // Another scope, a cleared choice and a failure of the read's own leave no wait behind.
    void refresh()
    await fail(7, silent())
    setScope("b")
    expect(waits.size).toBe(0)
    await fail(8, silent())
    setScope(undefined)
    expect(waits.size).toBe(0)
    setScope("c")
    await fail(9)
    expect(held()).toMatchObject({ kind: "failed" })
    expect(waits.size).toBe(0)
    expect(calls).toHaveLength(10)
  }))

  test("an equal answer keeps the value that shows", () => mount(async ({ held, answer, refresh }) => {
    const rows = [{ id: "one", parts: [1, 2] }]
    await answer(0, rows)
    void refresh()
    await answer(1, structuredClone(rows))
    expect(held()).toEqual({ kind: "ready", value: rows, scope: "a", current: true })
    expect(shownOf(held())).toBe(rows)
    void refresh()
    await answer(2, [{ id: "one", parts: [1, 3] }])
    expect(shownOf(held())).toEqual([{ id: "one", parts: [1, 3] }])
  }))
})