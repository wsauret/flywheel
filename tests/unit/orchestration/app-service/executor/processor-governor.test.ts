import { describe, expect, spyOn, test } from "bun:test"
import { DebugLog } from "../../../../../src/infra/diagnostics/debug-log.js"
import { claim, harness, type ProcessorTurns } from "./_processor-governor-fixture.js"

describe("processor governor", () => {
  test("samples claimed memory every quarter second, counting handovers once and stopping only the largest under pressure", () => {
    const samples: string[][] = []
    const stops: unknown[] = []
    const bytes = new Map([["a", 45], ["b", 50]])
    let critical = false
    const h = harness({ budget: 2, memory: {
      limitBytes: 100,
      measure(refs) {
        samples.push(refs.map(({ token }) => token))
        return { bytes, critical }
      },
      stop(ref, figures) { stops.push([ref.token, figures]); return true },
    } })
    const first = h.executor("first").member
    const second = h.executor("second").member
    first.claim([claim("a", 1), claim("b", 2, true)])
    second.claim([claim("b", 2, true)])
    critical = true
    h.sampleMemory()
    expect(samples).toEqual([["a", "b"]])
    expect(stops).toEqual([])
    bytes.set("b", 60)
    critical = false
    h.sampleMemory()
    expect(stops).toEqual([])
    critical = true
    h.sampleMemory()
    expect(stops).toEqual([["b", { bytes: 60, combinedBytes: 105, limitBytes: 100 }]])
    bytes.set("a", 100)
    h.sampleMemory()
    expect(stops).toHaveLength(1)
    bytes.set("a", 101)
    critical = false
    h.sampleMemory()
    expect(stops.at(-1)).toEqual(["a", { bytes: 101, limitBytes: 100 }])
    expect(h.sampled).toEqual([])
    const recovering = h.executor("recovering")
    const settling = [{ ...claim("b", 2, true), settling: true }, { ...claim("unseen", 3), settling: true }]
    recovering.member.claim(settling)
    first.leave()
    second.claim([])
    // The original answer was lost. The retry must not claim a dead pid.
    recovering.member.claim(settling)
    expect(recovering.sent.at(-1)).toEqual([
      { token: "b", held: false, heldMs: 0, memoryStop: { bytes: 60, combinedBytes: 105, limitBytes: 100 } },
      { token: "unseen", held: false, heldMs: 0, memoryStop: null },
    ])
    expect(h.continued).toEqual(["a", "b"])
    recovering.member.claim([])
    h.sampleMemory()
    expect(samples).toHaveLength(5)
    expect(h.ticking()).toBe(false)
  })

  test("holds the newer heavy containers after one full interval, then the two halves take turns", () => {
    const h = harness({ budget: 4 })
    const { member, sent } = h.executor("p")
    for (const token of ["a", "b", "c", "d"]) h.use(token, 2)
    member.claim([claim("a", 1), claim("b", 2), claim("c", 3), claim("d", 4)])
    h.advance()
    expect(h.holds).toEqual([])
    h.advance()
    expect([...h.stopped]).toEqual(["c", "d"])
    expect(sent).toEqual([[], [{ token: "c", others: 3, held: true, heldMs: 0 }, { token: "d", others: 3, held: true, heldMs: 0 }]])
    h.advance()
    expect([...h.stopped]).toEqual(["a", "b"])
    // A container that runs its turn still takes turns.
    const halves = (firstMs: number, secondMs: number): ProcessorTurns => [
      { token: "a", others: 3, held: true, heldMs: firstMs }, { token: "b", others: 3, held: true, heldMs: firstMs },
      { token: "c", others: 3, held: false, heldMs: secondMs }, { token: "d", others: 3, held: false, heldMs: secondMs },
    ]
    expect(sent.at(-1)).toEqual(halves(0, 1_000))
    h.advance()
    expect([...h.stopped]).toEqual(["c", "d"])
    h.advance()
    // A report in the middle of a hold is answered with how long that hold has lasted by then.
    h.wait(400)
    member.claim([claim("a", 1), claim("b", 2), claim("c", 3), claim("d", 4)])
    expect(sent.slice(-2)).toEqual([halves(1_000, 2_000), halves(1_400, 2_000)])
    // Two of them exit, and the others fit the budget: both run on, every turn ends once that lasted, and the set that
    // says so states the whole hold.
    member.claim([claim("a", 1), claim("c", 3)])
    h.advance()
    expect([...h.stopped]).toEqual([])
    h.advance()
    h.advance()
    expect(sent.at(-1)).toEqual([{ token: "a", held: false, heldMs: 2_000 }, { token: "c", held: false, heldMs: 2_000 }])
    // Nothing but time passes from here on, which sends no set.
    const sets = sent.length
    for (let second = 0; second < 3; second += 1) h.advance()
    expect(sent).toHaveLength(sets)
  })

  /** What jobs with the same number of ready threads went through under turns: how long each hold lasted, when each job
   *  ended, and the shortest time any of them ran in any four readings in a row while it took turns. */
  function simulate(jobs: number, budget: number, workSeconds: number, threads = 2) {
    const h = harness({ budget })
    const { member } = h.executor("p")
    const tokens = Array.from({ length: jobs }, (_, index) => `job${index}`)
    for (const token of tokens) h.use(token, threads)
    let live = tokens.map((token, index) => claim(token, index))
    member.claim(live)
    const ran = new Map<string, boolean[]>(tokens.map((token) => [token, []]))
    const ended: number[] = []
    let longestHold = 0
    let shortestShare = Number.POSITIVE_INFINITY
    for (let second = 1; live.length > 0; second += 1) {
      for (const { token } of live) ran.get(token)?.push(!h.stopped.has(token))
      h.advance()
      for (const { token } of live) {
        const seconds = ran.get(token) ?? []
        const lastRan = seconds.lastIndexOf(true)
        longestHold = Math.max(longestHold, seconds.length - 1 - lastRan)
        if (seconds.length >= 4) shortestShare = Math.min(shortestShare, seconds.slice(-4).filter(Boolean).length)
      }
      const working = live.filter(({ token }) => (ran.get(token) ?? []).filter(Boolean).length < workSeconds)
      if (working.length === live.length) continue
      for (let done = working.length; done < live.length; done += 1) ended.push(second)
      live = working
      member.claim(live)
    }
    return { longestHold, shortestShare, spread: Math.max(...ended) - Math.min(...ended), ended: ended.length }
  }

  test.each([2, 3, 4, 5])("equal jobs that need %d times the budget each run a second in every four, wait three seconds at most, and end together", (factor) => {
    const { longestHold, shortestShare, spread, ended } = simulate(factor * 2, 4, 6)
    expect(ended).toBe(factor * 2)
    // One cycle is as many seconds as the budget is exceeded, and the bound ends it after four.
    expect(longestHold).toBe(Math.min(factor - 1, 3))
    expect(shortestShare).toBeGreaterThanOrEqual(1)
    expect(spread).toBeLessThanOrEqual(Math.min(factor, 4))
  })

  test.each([[5, 2], [7, 5], [8, 3], [25, 11]])("%d equal jobs on a budget of %d end within one cycle, although the number that runs does not divide them", (jobs, budget) => {
    const { longestHold, spread, ended } = simulate(jobs, budget, 60, 1)
    expect(ended).toBe(jobs)
    expect(longestHold).toBeLessThanOrEqual(3)
    expect(spread).toBeLessThanOrEqual(Math.ceil(jobs / budget))
  })

  test("the time that a listing of processes takes shortens no turn and lengthens no hold", () => {
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const h = harness({ budget: 1, listingMs: 40 })
    const { member } = h.executor("p")
    const tokens = ["a", "b", "c", "d", "e"]
    for (const token of tokens) h.use(token, 1)
    member.claim(tokens.map((token, index) => claim(token, index)))
    for (let second = 0; second < 20; second += 1) h.advance()
    const lasted = { held: new Set<number>(), ran: new Set<number>() }
    for (const token of tokens) {
      const own = h.changes.filter((change) => change.token === token)
      for (const [index, { held, at }] of own.entries()) {
        const next = own[index + 1]
        if (next !== undefined) lasted[held ? "held" : "ran"].add(next.at - at)
      }
    }
    expect(Math.max(...lasted.held)).toBe(3_000)
    expect(Math.min(...lasted.ran)).toBe(1_000)
    h.governor.dispose()
    // A record states how long the holds really were.
    expect(record.mock.calls.map(([entry]) => entry)).toContainEqual({ type: "runtime.processor_admission.released", payload: expect.objectContaining({ token: "e", longestHoldMs: 3_000 }) })
  })

  test("a container that blocks frees the budget at the same reading, so work that fits keeps running", () => {
    const h = harness({ budget: 11 })
    const { member } = h.executor("p")
    h.use("blocks", 40, 9)
    h.use("chat", 40, 9)
    h.use("job", 4)
    member.claim([claim("blocks", 1), claim("chat", 2, true)])
    for (let second = 0; second < 3; second += 1) h.advance()
    // Both wait for input from now on, while their smoothed demand is still over the budget.
    h.use("blocks", 0, 0)
    h.use("chat", 0, 0)
    h.use("job2", 4)
    member.claim([claim("blocks", 1), claim("chat", 2, true), claim("job", 3), claim("job2", 4)])
    for (let second = 0; second < 5; second += 1) h.advance()
    expect(h.holds).toEqual([])
  })

  test("a job that is launched while others take turns gets its turn within three seconds and delays none past them", () => {
    const h = harness({ budget: 4 })
    const { member } = h.executor("p")
    const claims = ["a", "b", "c", "d", "e", "f"].map((token, index) => claim(token, index))
    for (const { token } of claims) h.use(token, 2)
    member.claim(claims)
    for (let second = 0; second < 5; second += 1) h.advance()
    for (let index = 0; index < 10; index += 1) {
      const token = `new${index}`
      h.use(token, 2)
      claims.push(claim(token, 5_000 + index))
    }
    member.claim(claims)
    const heldFor = new Map<string, number>()
    for (let second = 0; second < 20; second += 1) {
      h.advance()
      for (const { token } of claims) heldFor.set(token, h.stopped.has(token) ? (heldFor.get(token) ?? 0) + 1 : 0)
      expect(Math.max(...heldFor.values())).toBeLessThanOrEqual(3)
    }
  })

  test("on a saturated machine, two heavy containers take turns and one whose thread waits for a processor is never held", () => {
    const h = harness({ budget: 4 })
    const { member } = h.executor("p")
    // Every thread reads as ready, and none gets a whole core.
    h.use("a", 4, 1.6)
    h.use("b", 4, 1.6)
    h.use("light", 1, 0.05)
    member.claim([claim("a", 1), claim("b", 2), claim("light", 3)])
    for (let second = 0; second < 6; second += 1) h.advance()
    expect(h.holds).toEqual(["b", "a", "b", "a", "b"])
  })

  test.each([["alone", false], ["with a light container beside them", true]])("on a saturated machine, holds busy single-thread containers down to the budget however little processor time they get, %s", (_name, withLight) => {
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const h = harness({ budget: 4 })
    const { member } = h.executor("p")
    const busy = Array.from({ length: 12 }, (_, index) => `busy${index}`)
    // Each command always has work ready, and the machine gives it 0.12 to
    // 0.3 cores, which changes from second to second.
    const starve = (second: number): void => {
      for (const [index, token] of busy.entries()) h.use(token, 1, [0.3, 0.12, 0.2][(index + second) % 3])
    }
    // The light command's thread reads as ready while it waits for a processor.
    if (withLight) h.use("light", 1, 0.05)
    member.claim([...busy.map((token, index) => claim(token, index)), ...(withLight ? [claim("light", 12)] : [])])
    for (let second = 0; second < 12; second += 1) {
      starve(second)
      h.advance()
      if (second > 0) expect(h.stopped.size).toBe(8)
    }
    expect(new Set(h.holds)).toEqual(new Set(busy))
    // Each container's turns are one record, whatever the number of its holds.
    expect(record.mock.calls.map(([{ type }]) => type)).toEqual(busy.map(() => "runtime.processor_admission.held"))
  })

  test("a busy container stays heavy while its share of a saturated machine falls under what made it heavy, so the turns go on", () => {
    const h = harness({ budget: 2 })
    const { member } = h.executor("p")
    for (const token of ["a", "b", "c"]) h.use(token, 1, 0.3)
    member.claim([claim("a", 1), claim("b", 2), claim("c", 3)])
    h.advance()
    h.advance()
    expect(h.stopped.size).toBe(1)
    // Other programs take the machine: each command still always has work
    // ready, and gets less than a light command may use.
    for (const token of ["a", "b", "c"]) h.use(token, 1, 0.07)
    for (let second = 0; second < 8; second += 1) {
      h.advance()
      expect(h.stopped.size).toBe(1)
    }
  })

  test("a container that turns from light to heavy is counted and takes turns, and every turn ends once it is light again", () => {
    const h = harness({ budget: 4 })
    const { member, turning } = h.executor("p")
    h.use("a", 2)
    h.use("b", 2)
    // Its threads read as ready throughout, as on a saturated machine.
    h.use("x", 3, 0.03)
    member.claim([claim("a", 1), claim("x", 2), claim("b", 3)])
    for (let second = 0; second < 3; second += 1) h.advance()
    expect(h.holds).toEqual([])
    h.use("x", 3)
    h.advance()
    h.advance()
    expect(h.stopped.size).toBe(1)
    h.use("x", 3, 0.03)
    // x runs in seven of the next ten readings, after which its smoothed processor time is under what a heavy container
    // uses. The three calm readings that end the turns follow.
    for (let second = 0; second < 13; second += 1) h.advance()
    expect([...h.stopped]).toEqual([])
    expect(turning()).toEqual([])
    const holds = h.holds.length
    for (let second = 0; second < 4; second += 1) h.advance()
    expect(h.holds).toHaveLength(holds)
  })

  test("measures processor time over the real interval between two ticks, however far apart they are", () => {
    const h = harness({ budget: 1 })
    const { member } = h.executor("p")
    h.use("a", 1)
    // Over a second, the busy command uses more than a light one may and the
    // polling one less. Over a quarter of a second or two seconds, their
    // processor seconds alone would class them the other way.
    h.use("busy", 1, 0.3)
    h.use("poll", 1, 0.08)
    member.claim([claim("a", 1), claim("busy", 2), claim("poll", 3)])
    for (const ms of [250, 250, 1_900, 1_900, 250, 1_900]) h.advance(ms)
    expect(h.holds).toEqual(["busy", "a", "busy", "a", "busy"])
  })

  test("a tick at an instant already read measures nothing and changes no load", () => {
    const h = harness({ budget: 2 })
    const { member } = h.executor("p")
    h.use("a", 2)
    h.use("b", 2)
    member.claim([claim("a", 1), claim("b", 2)])
    h.advance()
    h.advance()
    expect(h.stopped.size).toBe(1)
    h.advance(0)
    for (let second = 0; second < 3; second += 1) {
      h.advance()
      expect(h.stopped.size).toBe(1)
    }
  })

  test("processor time that falls, because a member ended uncollected, counts as none for that interval and is measured again from the next one", () => {
    const h = harness({ budget: 2 })
    const { member } = h.executor("p")
    h.use("a", 2)
    h.use("b", 2)
    member.claim([claim("a", 1), claim("b", 2)])
    h.advance()
    h.advance()
    expect([...h.stopped]).toEqual(["b"])
    // The container still works: it stays heavy, so the two still take turns.
    h.lose("a", 20)
    for (let second = 0; second < 8; second += 1) {
      h.advance()
      expect(h.stopped.size).toBe(1)
    }
  })

  test("never holds a new container before it has used processor time, and holds it once it has", () => {
    const h = harness({ budget: 4 })
    const { member } = h.executor("p")
    h.use("a", 4)
    // The new command's threads wait for a processor from its launch on.
    h.use("new", 4, 0)
    member.claim([claim("a", 1), claim("new", 2)])
    for (let second = 0; second < 4; second += 1) h.advance()
    expect(h.holds).toEqual([])
    h.use("new", 4, 2)
    h.advance()
    expect(h.holds).toEqual(["new"])
  })

  test("a continued container counts what it asked for before its hold, so the containers behind it wait", () => {
    const h = harness({ budget: 2 })
    const { member } = h.executor("p")
    for (const token of ["a", "b", "c"]) h.use(token, 2)
    member.claim([claim("a", 1), claim("b", 2), claim("c", 3)])
    h.advance()
    // One of three runs at each reading: the one that waited longest.
    const ran: string[] = []
    for (let second = 0; second < 6; second += 1) {
      h.advance()
      ran.push(["a", "b", "c"].filter((token) => !h.stopped.has(token)).join(","))
    }
    expect(ran).toEqual(["a", "b", "c", "a", "b", "c"])
  })

  test("measures a continued container from its release on, also when the kernel did not answer for it at that tick", () => {
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const h = harness({ budget: 1 })
    const { member } = h.executor("p")
    for (const token of ["a", "b", "c"]) h.use(token, 1)
    member.claim([claim("a", 1), claim("b", 2), claim("c", 3)])
    h.advance()
    h.advance()
    expect([...h.stopped]).toEqual(["b", "c"])
    member.claim([claim("b", 2), claim("c", 3)])
    h.unanswered.add("b")
    h.advance()
    expect([...h.stopped]).toEqual(["c"])
    // The machine gives the continued command little, and it always has work
    // ready: it stays heavy, so the two take turns.
    h.unanswered.delete("b")
    h.use("b", 1, 0.08)
    h.advance()
    expect([...h.stopped]).toEqual(["b"])
    // Half of the whole core it used before its hold, and half of 0.08 cores over the one second since its release.
    h.governor.dispose()
    expect(record.mock.calls.map(([entry]) => entry)).toContainEqual({ type: "runtime.processor_admission.released", payload: expect.objectContaining({ token: "b", used: 0.54 }) })
  })

  test("never holds an exempt container, and the heavy ones take turns even when exempt use fills the budget", () => {
    const h = harness({ budget: 2 })
    const { member, sent } = h.executor("p")
    h.use("chat", 6)
    h.use("a", 2)
    h.use("b", 2)
    member.claim([claim("chat", 3, true), claim("a", 1), claim("b", 2)])
    for (let second = 0; second < 5; second += 1) h.advance()
    expect(h.holds).toEqual(["b", "a", "b", "a"])
    expect(sent.at(-1)).toEqual([{ token: "a", others: 1, held: true, heldMs: 1_000 }, { token: "b", others: 1, held: false, heldMs: 2_000 }])
  })

  test("ignores light demand and a short command seen only once", () => {
    const h = harness({ budget: 1 })
    const { member } = h.executor("p")
    h.use("a", 2)
    h.use("grep", 0.1)
    h.use("rg", 1)
    const steady = [claim("a", 1), claim("grep", 2)]
    member.claim([...steady, claim("rg", 3)])
    h.advance()
    member.claim(steady)
    h.advance()
    expect(h.holds).toEqual([])
  })

  test("continues new claims once and releases a held container as soon as its claim disappears", () => {
    const h = harness({ budget: 2 })
    const { member, sent } = h.executor("p")
    h.use("a", 2)
    h.use("b", 2)
    member.claim([claim("a", 1)])
    member.claim([claim("a", 1), claim("b", 2)])
    expect(h.continued).toEqual(["a", "b"])
    h.advance()
    h.advance()
    expect(h.holds).toEqual(["b"])
    member.claim([claim("a", 1)])
    expect(h.releases).toEqual(["b"])
    expect(sent.at(-1)).toEqual([])
  })

  test("a container that another generation still claims keeps its turns when one generation drops it, and each counts its hold from its own claim", () => {
    const h = harness({ budget: 2 })
    const old = h.executor("p", 1)
    const next = h.executor("p", 2)
    h.use("a", 2)
    h.use("b", 2)
    old.member.claim([claim("a", 1), claim("b", 2)])
    for (let second = 0; second < 4; second += 1) h.advance()
    h.wait(300)
    next.member.claim([claim("b", 2)])
    expect(old.sent.at(-1)).toEqual([{ token: "a", others: 1, held: false, heldMs: 1_000 }, { token: "b", others: 1, held: true, heldMs: 1_000 }])
    expect(next.sent.at(-1)).toEqual([{ token: "b", others: 1, held: true, heldMs: 0 }])
    const releases = h.releases.length
    old.member.leave()
    // The old generation's own container is continued; the handed-over one is not.
    expect(h.releases).toHaveLength(releases)
    expect(h.stopped).toEqual(new Set(["b"]))
    // It runs alone now, and until the overload ends it states with how many it took turns.
    h.advance()
    expect(next.sent.at(-1)).toEqual([{ token: "b", others: 1, held: false, heldMs: 700 }])
    h.advance()
    h.advance()
    expect(next.sent.at(-1)).toEqual([{ token: "b", held: false, heldMs: 700 }])
  })

  test("a closed generation's containers are continued and the timer stops", () => {
    const h = harness({ budget: 2 })
    const { member } = h.executor("p")
    for (const token of ["a", "b", "c"]) h.use(token, 2)
    member.claim([claim("a", 1), claim("b", 2), claim("c", 3)])
    h.advance()
    h.advance()
    member.leave()
    expect(h.releases.toSorted()).toEqual(["b", "c"])
    expect(h.ticking()).toBe(false)
    // A late report from the ended generation changes nothing.
    member.claim([claim("d", 4)])
    expect(h.ticking()).toBe(false)
  })

  test("each generation hears of its own containers with the count of every project, and disposal releases all remaining holds", () => {
    const h = harness({ budget: 2 })
    const p = h.executor("p")
    const q = h.executor("q")
    for (const token of ["p1", "q1", "p2", "q2"]) h.use(token, 2)
    p.member.claim([claim("p1", 1), claim("p2", 3)])
    q.member.claim([claim("q1", 2), claim("q2", 4)])
    h.advance()
    h.advance()
    expect(p.sent.at(-1)).toEqual([{ token: "p2", others: 3, held: true, heldMs: 0 }])
    expect(q.sent.at(-1)).toEqual([{ token: "q1", others: 3, held: true, heldMs: 0 }, { token: "q2", others: 3, held: true, heldMs: 0 }])
    // p1 exits and q1 runs its turn: each of the rest takes turns with two others.
    p.member.claim([claim("p2", 3)])
    h.advance()
    expect(h.releases).toEqual(["q1"])
    expect(p.sent.at(-1)).toEqual([{ token: "p2", others: 2, held: true, heldMs: 1_000 }])
    expect(q.sent.at(-1)).toEqual([{ token: "q1", others: 2, held: false, heldMs: 1_000 }, { token: "q2", others: 2, held: true, heldMs: 1_000 }])
    h.governor.dispose()
    expect(h.releases.toSorted()).toEqual(["p2", "q1", "q2"])
    expect(h.ticking()).toBe(false)
  })

  test("a failed hold leaves the container running and unreported", () => {
    const h = harness({ budget: 2, holdFails: new Set(["b"]) })
    const { member, sent } = h.executor("p")
    h.use("a", 2)
    h.use("b", 2)
    member.claim([claim("a", 1), claim("b", 2)])
    h.advance()
    h.advance()
    h.advance()
    expect(h.stopped.has("b")).toBe(false)
    expect(sent.flat().map(({ token }) => token)).not.toContain("b")
    // Ends the failure episode, whose window timer would otherwise outlive the test.
    h.governor.dispose()
  })

  test("one tick samples every claimed container once and asks for all its holds at once, however many generations report", () => {
    const h = harness({ budget: 4 })
    const generations = Array.from({ length: 8 }, (_, index) => h.executor(`p${index}`))
    for (const [index, { member }] of generations.entries()) {
      h.use(`c${index}`, 2)
      h.use(`d${index}`, 2)
      member.claim([claim(`c${index}`, index), claim(`d${index}`, index + 100)])
    }
    // Ticks that hold and release read no more than the first one.
    for (let second = 0; second < 3; second += 1) h.advance()
    generations[0]?.member.claim([])
    for (let second = 0; second < 3; second += 1) h.advance()
    expect(h.holds.length).toBeGreaterThan(0)
    expect(h.releases.length).toBeGreaterThan(0)
    expect(h.holdCalls()).toBe(6)
    expect(h.sampled.map((tokens) => tokens.length)).toEqual([16, 16, 16, 14, 14, 14])
    expect(h.sampled.every((tokens) => new Set(tokens).size === tokens.length)).toBe(true)
  })
})
