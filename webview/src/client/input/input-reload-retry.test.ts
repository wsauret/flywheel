import { expect, jest, test } from "bun:test"
import { createInputReload, NewChatInputPending } from "./input-reload.js"

/** A replacement whose steps and visibility the test drives on fake timers. */
interface Driven { visible: boolean; prepares: number; commits: number; held: boolean; notice: string | undefined; reports: number }

function drivenReload(overrides: Partial<Parameters<typeof createInputReload>[0]> = {}) {
  const lifetime = new AbortController()
  const state: Driven = { visible: true, prepares: 0, commits: 0, held: false, notice: undefined, reports: 0 }
  const reload = createInputReload({
    signal: lifetime.signal,
    visible: () => state.visible,
    prepare: async () => { state.prepares++ },
    settled: async () => {},
    capture: () => ({ version: 1, scope: "project" }),
    save: async () => {},
    hold: () => { state.held = true; return () => { state.held = false } },
    commit: async () => { state.commits++ },
    report: (message) => { state.notice = message; state.reports++ },
    recovered: () => { state.notice = undefined },
    ...overrides,
  })
  return { state, reload, lifetime }
}

const settle = async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve() }

test("a failed replacement tries again by itself with a growing, bounded wait, under one notice that goes when it works", async () => {
  jest.useFakeTimers()
  let failing = true
  const attempts: number[] = []
  const { state, reload, lifetime } = drivenReload({ prepare: async () => { attempts.push(Date.now()); if (failing) throw new Error("offline") } })
  try {
    await reload.replace()
    expect(state.reports).toBe(1)
    for (let second = 0; second < 180; second++) { jest.advanceTimersByTime(1_000); await settle() }
    const waits = attempts.slice(1).map((at, index) => at - attempts[index]!)
    expect(waits.length).toBeGreaterThan(8)
    expect(waits[0]).toBeLessThan(1_500)
    expect(waits.at(-1)).toBeGreaterThan(10_000)
    expect(Math.max(...waits)).toBeLessThanOrEqual(31_000)
    expect(state).toMatchObject({ reports: 1, commits: 0 })
    failing = false
    jest.advanceTimersByTime(30_000)
    await settle()
    expect(state).toMatchObject({ commits: 1, notice: undefined, held: true })
    const done = attempts.length
    jest.advanceTimersByTime(120_000)
    await settle()
    expect(attempts).toHaveLength(done)
  } finally { lifetime.abort(); jest.useRealTimers() }
})

test("a replacement that failed while hidden waits without a notice and runs again as the page returns", async () => {
  jest.useFakeTimers()
  let failing = true
  let prepares = 0
  const { state, reload, lifetime } = drivenReload({ prepare: async () => { prepares++; if (failing) throw new Error("offline") } })
  try {
    state.visible = false
    await reload.replace()
    jest.advanceTimersByTime(120_000)
    await settle()
    expect(prepares).toBe(1)
    expect(state.reports).toBe(0)
    failing = false
    state.visible = true
    reload.foreground()
    await settle()
    expect(prepares).toBe(2)
    expect(state.commits).toBe(1)
  } finally { lifetime.abort(); jest.useRealTimers() }
})

test("a preparation that shows no life after the return starts afresh, and the old one changes nothing", async () => {
  jest.useFakeTimers()
  const frozen = Promise.withResolvers<void>()
  const signals: AbortSignal[] = []
  const { state, reload, lifetime } = drivenReload({ prepare: (signal) => { signals.push(signal); return signals.length === 1 ? frozen.promise : Promise.resolve() } })
  try {
    const work = reload.replace()
    await settle()
    // Until the replacement saves its own checkpoint, the page keeps its outbox saved.
    expect(reload.replacing).toBe(false)
    reload.foreground()
    jest.advanceTimersByTime(2_999)
    await settle()
    expect(signals).toHaveLength(1)
    jest.advanceTimersByTime(1)
    await work
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false])
    frozen.resolve()
    await settle()
    expect(state).toMatchObject({ commits: 1, reports: 0 })
    expect(reload.replacing).toBe(true)
  } finally { lifetime.abort(); jest.useRealTimers() }
})

test("a preparation that still delivers after the return goes on to its end, however long that takes", async () => {
  jest.useFakeTimers()
  const download = Promise.withResolvers<void>()
  let arrive = () => {}
  const signals: AbortSignal[] = []
  const { state, reload, lifetime } = drivenReload({ prepare: (signal, progress) => { signals.push(signal); arrive = progress; return download.promise } })
  try {
    const work = reload.replace()
    reload.foreground()
    jest.advanceTimersByTime(2_000)
    arrive()
    jest.advanceTimersByTime(60_000)
    await settle()
    download.resolve()
    await work
    expect(signals.map((signal) => signal.aborted)).toEqual([false])
    expect(state).toMatchObject({ commits: 1, reports: 0 })
  } finally { lifetime.abort(); jest.useRealTimers() }
})

test("a preparation that the suspension broke starts again on the return without a notice", async () => {
  jest.useFakeTimers()
  const broken = Promise.withResolvers<void>()
  let prepares = 0
  const { state, reload, lifetime } = drivenReload({ prepare: () => ++prepares === 1 ? broken.promise : Promise.resolve() })
  try {
    const work = reload.replace()
    reload.foreground()
    broken.reject(new TypeError("Load failed"))
    await work
    expect(prepares).toBe(2)
    expect(state).toMatchObject({ commits: 1, reports: 0 })
  } finally { lifetime.abort(); jest.useRealTimers() }
})
test("a retry never reloads past input that is not saved", async () => {
  jest.useFakeTimers()
  let refusal: Error | undefined = new NewChatInputPending()
  const { state, reload, lifetime } = drivenReload({ save: async () => { if (refusal) throw refusal } })
  try {
    await reload.replace()
    for (let turn = 0; turn < 4; turn++) { jest.advanceTimersByTime(30_000); await settle() }
    expect(state.prepares).toBeGreaterThan(3)
    expect(state).toMatchObject({ commits: 0, held: false, reports: 1 })
    refusal = undefined
    jest.advanceTimersByTime(30_000)
    await settle()
    expect(state).toMatchObject({ commits: 1, notice: undefined })
  } finally { lifetime.abort(); jest.useRealTimers() }
})

test("a retry that only the person can unblock says so after an earlier notice", async () => {
  jest.useFakeTimers()
  let offline = true
  const { state, reload, lifetime } = drivenReload({
    prepare: async () => { if (offline) throw new Error("offline") },
    capture: () => { throw new NewChatInputPending() },
  })
  try {
    await reload.replace()
    offline = false
    for (let turn = 0; turn < 4; turn++) { jest.advanceTimersByTime(30_000); await settle() }
    expect(state.notice).toContain("take back its failed message")
    expect(state).toMatchObject({ commits: 0, reports: 2 })
  } finally { lifetime.abort(); jest.useRealTimers() }
})

test("a failed Exit is not tried again, and a page let go stops its retries", async () => {
  jest.useFakeTimers()
  let exits = 0
  const { state, reload, lifetime } = drivenReload({ save: async () => { throw new Error("full") } })
  try {
    await reload.replace(() => { exits++ })
    reload.foreground()
    jest.advanceTimersByTime(60_000)
    await settle()
    expect(state).toMatchObject({ prepares: 0, reports: 1 })
    expect(exits).toBe(0)
    await reload.replace()
    lifetime.abort()
    jest.advanceTimersByTime(60_000)
    reload.foreground()
    await settle()
    expect(state.prepares).toBe(1)
  } finally { lifetime.abort(); jest.useRealTimers() }
})

test("the latest request to leave takes the place of one that still saves, and a cancelled one leaves nothing held", async () => {
  const saved = Promise.withResolvers<void>()
  const { state, reload, lifetime } = drivenReload({ save: () => saved.promise })
  const left: string[] = []
  const first = new AbortController()
  try {
    const leaving = [reload.replace(() => { left.push("first") }, first.signal)]
    await settle()
    first.abort()
    leaving.push(reload.replace(() => { left.push("second") }))
    saved.resolve()
    await Promise.all(leaving)
    expect(left).toEqual(["second"])
    const other = drivenReload({ save: () => saved.promise })
    await other.reload.replace(() => { left.push("cancelled") }, first.signal)
    expect([left, other.state.held, other.reload.replacing]).toEqual([["second"], false, false])
    expect(state.held).toBe(true)
  } finally { lifetime.abort() }
})
