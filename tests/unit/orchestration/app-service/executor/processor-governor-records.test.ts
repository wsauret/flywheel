import { describe, expect, spyOn, test } from "bun:test"
import { DebugLog } from "../../../../../src/infra/diagnostics/debug-log.js"
import { claim, harness, type ProcessorTurns } from "./_processor-governor-fixture.js"

describe("processor governor records", () => {
  test("the turns go on, in one record pair, when the only container that waits has reached the three-second bound", () => {
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const h = harness({ budget: 4 })
    const { member, turning } = h.executor("p")
    for (const token of ["a", "b", "c", "d"]) h.use(token, 4)
    const all = [claim("a", 1), claim("b", 2), claim("c", 3), claim("d", 4)]
    // a ends in its first turn, and b in its first turn after it. c then runs while the hold of d reaches the bound.
    member.claim(all)
    h.advance()
    h.advance()
    member.claim(all.slice(1))
    h.advance()
    member.claim(all.slice(2))
    h.advance()
    expect([...h.stopped]).toEqual(["d"])
    h.advance()
    expect([...h.stopped]).toEqual(["c"])
    h.advance()
    expect([...h.stopped]).toEqual(["d"])
    expect(turning()).toEqual(["c", "d"])
    const pairOf = (token: string) => record.mock.calls.map(([entry]) => entry).filter(({ payload }) => Bun.deepMatch({ token }, payload)).map(({ type }) => type)
    expect([pairOf("c"), pairOf("d")]).toEqual([["runtime.processor_admission.held"], ["runtime.processor_admission.held"]])
  })

  /** Two jobs that fit the budget of four, beside a chat's own command. While the chat's command has work ready, the jobs
   *  take turns, and once it waits for input, both run. */
  function besideChat() {
    const h = harness({ budget: 4 })
    const executor = h.executor("p")
    const claims = [claim("a", 1), claim("b", 2), claim("chat", 3, true)]
    h.use("a", 2)
    h.use("b", 2)
    executor.member.claim(claims)
    const chatWorks = (works: boolean): void => { h.use("chat", works ? 8 : 0) }
    return { ...h, ...executor, claims, chatWorks }
  }

  test.each([1, 2])("an overload that pauses for %d readings goes on, in one record pair for each container that covers the holds on both sides of the pause", (pause) => {
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const h = besideChat()
    const records = (type: "held" | "released") => record.mock.calls.map(([entry]) => entry).filter((entry) => entry.type === `runtime.processor_admission.${type}`)
    h.chatWorks(true)
    h.advance()
    h.advance()
    // Held in turn: b for a second, a for 1.2 seconds, and b for a second.
    for (const ms of [1_000, 1_200]) h.advance(ms)
    h.chatWorks(false)
    for (let reading = 0; reading < pause; reading += 1) h.advance()
    expect([...h.stopped]).toEqual([])
    h.chatWorks(true)
    h.advance()
    expect(h.stopped.size).toBe(1)
    // After the pause: b for 1.5 seconds, and a for a second.
    h.advance(1_500)
    h.chatWorks(false)
    // The calm readings before the overload went on do not count.
    h.advance()
    h.advance()
    expect(records("released")).toEqual([])
    h.advance()
    expect(records("held")).toMatchObject([{ payload: { token: "b" } }, { payload: { token: "a" } }])
    expect(records("released")).toMatchObject([
      { payload: { token: "a", reason: "overload_ended", holds: 2, heldMs: 2_200, longestHoldMs: 1_200 } },
      { payload: { token: "b", reason: "overload_ended", holds: 3, heldMs: 3_500, longestHoldMs: 1_500 } },
    ])
  })

  test("the turns end at the third calm reading in a row, and until then no container is held and no hold time is added", () => {
    const h = besideChat()
    h.chatWorks(true)
    for (let second = 0; second < 4; second += 1) h.advance()
    expect(h.stopped.size).toBe(1)
    h.chatWorks(false)
    const calm: ProcessorTurns = [{ token: "a", others: 1, held: false, heldMs: 1_000 }, { token: "b", others: 1, held: false, heldMs: 2_000 }]
    h.advance()
    expect([...h.stopped]).toEqual([])
    expect(h.sent.at(-1)).toEqual(calm)
    // A report between two readings is answered with the hold time as it is then.
    h.wait(400)
    h.member.claim(h.claims)
    expect(h.sent.at(-1)).toEqual(calm)
    const sets = h.sent.length
    h.advance()
    expect(h.sent).toHaveLength(sets)
    expect(h.turning()).toEqual(["a", "b"])
    h.advance()
    expect(h.sent.at(-1)).toEqual(calm.map(({ token, held, heldMs }) => ({ token, held, heldMs })))
  })

  test("demand that crosses the budget every second reading is one overload, with one record pair for each container at most", () => {
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const h = besideChat()
    for (let reading = 0; reading < 60; reading += 1) {
      h.chatWorks(reading % 2 === 0)
      h.advance()
    }
    h.chatWorks(false)
    for (let reading = 0; reading < 3; reading += 1) h.advance()
    expect(h.holds.length).toBeGreaterThan(20)
    const written = record.mock.calls.map(([entry]) => entry)
    for (const token of ["a", "b"]) expect(written.filter(({ payload }) => Bun.deepMatch({ token }, payload)).length).toBeLessThanOrEqual(2)
  })

  test("a heavy container that is idle for the one reading after a hold stays heavy and keeps its turns, in one record", () => {
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const h = harness({ budget: 1 })
    const { member, turning } = h.executor("p")
    h.use("a", 1)
    h.use("b", 1)
    member.claim([claim("a", 1), claim("b", 2)])
    for (let second = 0; second < 3; second += 1) h.advance()
    expect([...h.stopped]).toEqual(["a"])
    // b runs its turn. Its thread reads as ready and gets no processor time.
    h.use("b", 1, 0)
    h.advance()
    expect([...h.stopped]).toEqual(["b"])
    expect(turning()).toEqual(["a", "b"])
    h.use("b", 1)
    for (let second = 0; second < 4; second += 1) h.advance()
    expect(record.mock.calls.map(([{ type, payload }]) => [type, payload])).toEqual([
      ["runtime.processor_admission.held", expect.objectContaining({ token: "b" })],
      ["runtime.processor_admission.held", expect.objectContaining({ token: "a" })],
    ])
  })

  test.each([["and has no thread ready", 0], ["although its threads still read as ready", 2]])("a container whose work ended during its hold turns light once its smoothed processor time falls below the exit value, %s", (_name, threads) => {
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const h = harness({ budget: 4 })
    const { member, turning } = h.executor("p")
    for (const token of ["a", "b", "c", "d"]) h.use(token, 2)
    member.claim([claim("a", 1), claim("b", 2), claim("c", 3), claim("d", 4)])
    h.advance()
    h.advance()
    expect([...h.stopped]).toEqual(["c", "d"])
    h.use("c", threads, 0)
    h.advance()
    // Each reading while c runs halves its two cores, and it is light below 0.05 cores.
    const untilLight = Math.floor(Math.log2(2 / 0.05)) + 1
    let idle = 0
    for (let second = 0; second < 4 * untilLight && turning()?.includes("c"); second += 1) {
      if (!h.stopped.has("c")) idle += 1
      h.advance()
    }
    expect(idle).toBe(untilLight)
    expect(turning()).toEqual(["a", "b", "d"])
    const holds = h.holds.filter((token) => token === "c").length
    // With no thread ready it is not held again.
    if (threads === 0) expect(holds).toBe(1)
    for (let second = 0; second < 6; second += 1) h.advance()
    expect(h.holds.filter((token) => token === "c")).toHaveLength(holds)
    expect(record.mock.calls.map(([entry]) => entry).filter(({ payload }) => Bun.deepMatch({ token: "c" }, payload))).toEqual([
      { type: "runtime.processor_admission.held", payload: expect.objectContaining({ cores: 2, used: 2 }) },
      { type: "runtime.processor_admission.released", payload: expect.objectContaining({ reason: "light", holds, used: 0.03 }) },
    ])
  })

  test("records one hold and one release for each container for each overload, with what its turns were", () => {
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const h = harness({ budget: 4 })
    const { member } = h.executor("p")
    h.use("chat", 1)
    h.use("a", 4, 3)
    h.use("b", 3, 2)
    member.claim([claim("chat", 3, true), claim("a", 1), claim("b", 2)])
    // b is held at the readings 2 and 4, and a at 3 and 5.
    for (let second = 0; second < 5; second += 1) h.advance()
    member.claim([claim("chat", 3, true), claim("b", 2)])
    for (let second = 0; second < 3; second += 1) h.advance()
    const container = (token: string) => ({ projectId: "p", generation: 1, token, budget: 4 })
    const exempt = { exempt: 1, exemptCores: 1 }
    expect(record.mock.calls.map(([entry]) => entry)).toEqual([
      { type: "runtime.processor_admission.held", payload: { ...container("b"), cores: 3, used: 2, waiting: 1, admitted: 1, admittedCores: 4, ...exempt } },
      { type: "runtime.processor_admission.held", payload: { ...container("a"), cores: 4, used: 3, waiting: 1, admitted: 1, admittedCores: 3, ...exempt } },
      { type: "runtime.processor_admission.released", payload: { ...container("a"), cores: 4, used: 3, waiting: 0, reason: "claim_ended", holds: 2, heldMs: 1_000, longestHoldMs: 1_000, forced: 0 } },
      { type: "runtime.processor_admission.released", payload: { ...container("b"), cores: 3, used: 2, waiting: 0, admitted: 1, admittedCores: 3, ...exempt, reason: "overload_ended", holds: 2, heldMs: 2_000, longestHoldMs: 1_000, forced: 0 } },
    ])
  })

  test("a release record counts the continues that only the three-second bound forced", () => {
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const h = harness({ budget: 1 })
    const { member } = h.executor("p")
    const tokens = ["a", "b", "c", "d", "e", "f"]
    for (const token of tokens) h.use(token, 1)
    member.claim(tokens.map((token, index) => claim(token, index)))
    // All but a are held at the second reading. b, c, and d take the next three turns, and the bound continues e and f with d.
    for (let second = 0; second < 5; second += 1) h.advance()
    h.governor.dispose()
    // a gave way at the reading after its first turn and was held from then on.
    const release = (token: string, forced: number, longestHoldMs: number) => ({ type: "runtime.processor_admission.released", payload: expect.objectContaining({ token, reason: "service_stopped", forced, longestHoldMs }) })
    expect(record.mock.calls.map(([entry]) => entry).filter(({ type }) => type.endsWith("released"))).toEqual([
      release("a", 0, 2_000), release("b", 0, 1_000), release("c", 0, 2_000), release("d", 0, 3_000), release("e", 1, 3_000), release("f", 1, 3_000),
    ])
  })

  test("a container whose command a chat's own turn takes over is continued and leaves the turns", () => {
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const h = harness({ budget: 2 })
    const { member, sent } = h.executor("p")
    h.use("a", 2)
    h.use("b", 2)
    member.claim([claim("a", 1), claim("b", 2)])
    h.advance()
    h.advance()
    expect([...h.stopped]).toEqual(["b"])
    member.claim([claim("a", 1), claim("b", 2, true)])
    h.advance()
    expect([...h.stopped]).toEqual([])
    expect(sent.at(-1)).toEqual([{ token: "b", held: false, heldMs: 1_000 }])
    // Its departure ends its turns at once, although the overload is not over yet.
    expect(record.mock.calls.at(-1)?.[0]).toMatchObject({ type: "runtime.processor_admission.released", payload: { token: "b", reason: "exempt" } })
  })
})
