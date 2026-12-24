import { describe, expect, spyOn, test } from "bun:test"
import { DebugLog } from "../../../../../src/infra/diagnostics/debug-log.js"
import type { ContainerProcessor } from "../../../../../src/infra/process/container/container-processor.js"
import { createProcessorGovernor, type ProcessorGovernor } from "../../../../../src/orchestration/app-service/executor/processor-governor.js"

type ProcessorHolds = Parameters<Parameters<ProcessorGovernor["join"]>[0]["send"]>[0]
type ProcessorClaims = Parameters<ReturnType<ProcessorGovernor["join"]>["claim"]>[0]

/** Containers with a set number of runnable threads and a set processor use
 *  while they run, and neither while held, and a timer the test fires. */
function harness(options: { readonly budget: number; readonly holdFails?: ReadonlySet<string> }) {
  const running = new Map<string, { readonly threads: number; readonly used: number }>()
  const seconds = new Map<string, number>()
  const stopped = new Set<string>()
  const unanswered = new Set<string>()
  let now = 0
  const holds: string[] = []
  const releases: string[] = []
  const continued: string[] = []
  const sampled: string[][] = []
  let tick: (() => void) | undefined
  let cancels = 0
  const processor: ContainerProcessor = {
    measure(refs) {
      sampled.push(refs.map((ref) => ref.token))
      return new Map(refs.filter((ref) => !unanswered.has(ref.token)).map((ref) => [ref.token, { threads: stopped.has(ref.token) ? 0 : running.get(ref.token)?.threads ?? 0, seconds: seconds.get(ref.token) ?? 0 }]))
    },
    hold(ref) {
      if (options.holdFails?.has(ref.token)) return false
      holds.push(ref.token)
      stopped.add(ref.token)
      return true
    },
    release(ref) {
      continued.push(ref.token)
      if (stopped.delete(ref.token)) releases.push(ref.token)
    },
  }
  const governor = createProcessorGovernor({
    processor,
    budget: options.budget,
    clock: {
      now: () => now,
      every(run) {
        tick = run
        return () => { cancels += 1; tick = undefined }
      },
    },
  })
  const executor = (projectId: string, generation = 1) => {
    const sent: ProcessorHolds[] = []
    const member = governor.join({ projectId, generation, send: (held) => sent.push(held) })
    return { member, sent }
  }
  return {
    governor, executor, holds, releases, continued, sampled, stopped,
    /** The containers that the kernel does not answer for. */
    unanswered,
    /** What the container does from now on while it runs: its threads that
     *  read as ready, and the cores of processor time it gets, which are the
     *  same on a machine with processors to spare. */
    use(token: string, threads: number, used = threads) { running.set(token, { threads, used }) },
    /** A member of the container ended and no other member collected it, so
     *  the container's processor time falls by what that member had used. */
    lose(token: string, used: number) { seconds.set(token, (seconds.get(token) ?? 0) - used) },
    /** Time passes, one second unless stated, and the governor ticks. A
     *  container counts from its first full interval. */
    advance(ms = 1_000) {
      now += ms
      for (const [token, { used }] of running) if (!stopped.has(token)) seconds.set(token, (seconds.get(token) ?? 0) + used * ms / 1_000)
      tick?.()
    },
    ticking: () => tick !== undefined,
    cancels: () => cancels,
  }
}

const claim = (token: string, order: number, exempt = false): ProcessorClaims[number] => ({ token, pid: 100 + order, order, exempt })

describe("processor governor", () => {
  test("holds newer heavy containers after one full interval, then releases the oldest held first", () => {
    const h = harness({ budget: 4 })
    const { member, sent } = h.executor("p")
    for (const token of ["a", "b", "c", "d"]) h.use(token, 2)
    member.claim([claim("a", 1), claim("b", 2), claim("c", 3), claim("d", 4)])
    h.advance()
    expect(h.holds).toEqual([])
    h.advance()
    expect(h.holds).toEqual(["c", "d"])
    expect(sent).toEqual([[{ token: "c", ahead: 0 }, { token: "d", ahead: 1 }]])
    // Held containers measure zero for as long as they are held, yet the
    // load from before their hold keeps them heavy and held.
    for (let second = 0; second < 8; second += 1) h.advance()
    expect(h.releases).toEqual([])
    // The oldest exits: its budget goes to the oldest held container only.
    member.claim([claim("b", 2), claim("c", 3), claim("d", 4)])
    h.advance()
    expect(h.releases).toEqual(["c"])
    member.resend()
    expect(sent.slice(1)).toEqual([[{ token: "d", ahead: 0 }], [{ token: "d", ahead: 0 }]])
  })

  test("on a saturated machine, holds the newer heavy container and never one whose thread waits for a processor", () => {
    const h = harness({ budget: 4 })
    const { member } = h.executor("p")
    // Every thread reads as ready, and none gets a whole core.
    h.use("a", 4, 1.6)
    h.use("b", 4, 1.6)
    h.use("light", 1, 0.05)
    member.claim([claim("a", 1), claim("b", 2), claim("light", 3)])
    for (let second = 0; second < 6; second += 1) h.advance()
    expect(h.holds).toEqual(["b"])
  })

  test.each([["alone", false], ["with a light container beside them", true]])("on a saturated machine, holds busy single-thread containers down to the budget however little processor time they get, %s", (_name, withLight) => {
    const h = harness({ budget: 4 })
    const { member } = h.executor("p")
    const busy = Array.from({ length: 12 }, (_, index) => `busy${index}`)
    // Each command always has work ready, and the machine gives it 0.1 to
    // 0.3 cores, which changes from second to second.
    const starve = (second: number): void => {
      for (const [index, token] of busy.entries()) h.use(token, 1, [0.3, 0.1, 0.2][(index + second) % 3])
    }
    // The light command's thread reads as ready while it waits for a processor.
    if (withLight) h.use("light", 1, 0.05)
    member.claim([...busy.map((token, index) => claim(token, index)), ...(withLight ? [claim("light", 12)] : [])])
    for (let second = 0; second < 8; second += 1) {
      starve(second)
      h.advance()
    }
    expect([...h.stopped].toSorted()).toEqual(busy.slice(4).toSorted())
    // The holds free the processors, and each container that runs gets a
    // core. What the held ones got before their hold never makes them light.
    for (const token of busy) h.use(token, 1)
    for (let second = 0; second < 4; second += 1) h.advance()
    expect([...h.stopped].toSorted()).toEqual(busy.slice(4).toSorted())
    expect(h.holds).not.toContain("light")
    expect(h.releases).toEqual([])
  })

  test("a busy container stays heavy while its share of a saturated machine falls under what made it heavy, so the held one behind it never flips", () => {
    const h = harness({ budget: 2 })
    const { member } = h.executor("p")
    for (const token of ["a", "b", "c"]) h.use(token, 1, 0.3)
    member.claim([claim("a", 1), claim("b", 2), claim("c", 3)])
    h.advance()
    h.advance()
    expect(h.holds).toEqual(["c"])
    // Other programs take the machine: each command still always has work
    // ready, and gets less than a light command may use.
    for (const token of ["a", "b"]) h.use(token, 1, 0.07)
    for (let second = 0; second < 8; second += 1) h.advance()
    expect(h.holds).toEqual(["c"])
    expect(h.releases).toEqual([])
  })

  test("a container that turns from light to heavy is counted, and frees its budget for the held one once it is light again", () => {
    const h = harness({ budget: 4 })
    const { member } = h.executor("p")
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
    expect(h.holds).toEqual(["b"])
    h.use("x", 3, 0.03)
    for (let second = 0; second < 12; second += 1) h.advance()
    expect(h.releases).toEqual(["b"])
    expect(h.holds).toEqual(["b"])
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
    expect(h.holds).toEqual(["busy"])
    expect(h.releases).toEqual([])
  })

  test("a tick at an instant already read measures nothing and changes no load", () => {
    const h = harness({ budget: 2 })
    const { member } = h.executor("p")
    h.use("a", 2)
    h.use("b", 2)
    member.claim([claim("a", 1), claim("b", 2)])
    h.advance()
    h.advance()
    expect(h.holds).toEqual(["b"])
    h.advance(0)
    for (let second = 0; second < 3; second += 1) h.advance()
    expect(h.holds).toEqual(["b"])
    expect(h.releases).toEqual([])
  })

  test("processor time that falls, because a member ended uncollected, counts as none for that interval and is measured again from the next one", () => {
    const h = harness({ budget: 2 })
    const { member } = h.executor("p")
    h.use("a", 2)
    h.use("b", 2)
    member.claim([claim("a", 1), claim("b", 2)])
    h.advance()
    h.advance()
    expect(h.holds).toEqual(["b"])
    // The container still works: it stays heavy, so the held one stays held.
    h.lose("a", 20)
    for (let second = 0; second < 8; second += 1) h.advance()
    expect(h.holds).toEqual(["b"])
    expect(h.releases).toEqual([])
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

  test("measures a released container again, so what it asked for before its hold never holds it again", () => {
    const h = harness({ budget: 4 })
    const { member } = h.executor("p")
    for (const token of ["a", "x", "b", "c"]) h.use(token, 2)
    member.claim([claim("a", 1), claim("x", 2), claim("b", 3), claim("c", 4)])
    h.advance()
    h.advance()
    expect(h.holds).toEqual(["b", "c"])
    // One running container exits, which frees the budget for the oldest held one.
    member.claim([claim("a", 1), claim("b", 3), claim("c", 4)])
    // Once released, b has nothing left that is ready to run.
    h.use("b", 0)
    h.advance()
    expect(h.releases).toEqual(["b"])
    // The oldest container grows and fills the budget alone. Only c, which is
    // still held, waits.
    h.use("a", 6)
    for (let second = 0; second < 3; second += 1) h.advance()
    expect(h.holds).toEqual(["b", "c"])
    expect(h.releases).toEqual(["b"])
  })

  test("a released container that still works counts at once, so the next held one is not released with it", () => {
    const h = harness({ budget: 2 })
    const { member } = h.executor("p")
    for (const token of ["a", "b", "c"]) h.use(token, 2)
    member.claim([claim("a", 1), claim("b", 2), claim("c", 3)])
    h.advance()
    h.advance()
    member.claim([claim("b", 2), claim("c", 3)])
    for (let second = 0; second < 4; second += 1) h.advance()
    expect(h.releases).toEqual(["b"])
    expect(h.holds).toEqual(["b", "c"])
  })

  test("measures a released container from its release on, also when the kernel did not answer for it at that tick", () => {
    const h = harness({ budget: 1 })
    const { member } = h.executor("p")
    for (const token of ["a", "b", "c"]) h.use(token, 1)
    member.claim([claim("a", 1), claim("b", 2), claim("c", 3)])
    h.advance()
    h.advance()
    expect(h.holds).toEqual(["b", "c"])
    member.claim([claim("b", 2), claim("c", 3)])
    h.unanswered.add("b")
    h.advance()
    expect(h.releases).toEqual(["b"])
    // The machine gives the released command little, and it always has work
    // ready: it stays heavy and fills the budget, so the next one stays held.
    h.unanswered.delete("b")
    h.use("b", 1, 0.08)
    for (let second = 0; second < 3; second += 1) h.advance()
    expect(h.releases).toEqual(["b"])
  })

  test("each held and released record states the demand that filled the budget", () => {
    using record = spyOn(DebugLog, "record").mockImplementation(() => {})
    const h = harness({ budget: 4 })
    const { member } = h.executor("p")
    h.use("chat", 1)
    h.use("a", 4, 3)
    h.use("b", 2)
    member.claim([claim("chat", 3, true), claim("a", 1), claim("b", 2)])
    h.advance()
    h.advance()
    member.claim([claim("chat", 3, true), claim("b", 2)])
    h.advance()
    expect(record.mock.calls.map(([entry]) => entry)).toEqual([
      { type: "runtime.processor_admission.held", payload: { projectId: "p", generation: 1, token: "b", cores: 2, used: 2, budget: 4, waiting: 1, admitted: 1, admittedCores: 4, exempt: 1, exemptCores: 1 } },
      { type: "runtime.processor_admission.released", payload: { projectId: "p", generation: 1, token: "b", cores: 2, used: 2, budget: 4, waiting: 0, admitted: 1, admittedCores: 2, exempt: 1, exemptCores: 1, reason: "budget" } },
    ])
  })

  test("never holds an exempt container, and the oldest heavy container runs even when exempt use fills the budget", () => {
    const h = harness({ budget: 2 })
    const { member, sent } = h.executor("p")
    h.use("chat", 6)
    h.use("a", 2)
    h.use("b", 2)
    member.claim([claim("chat", 3, true), claim("a", 1), claim("b", 2)])
    h.advance()
    h.advance()
    expect(h.holds).toEqual(["b"])
    expect(sent.at(-1)).toEqual([{ token: "b", ahead: 0 }])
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

  test("a container that another generation still claims stays held when one generation drops it", () => {
    const h = harness({ budget: 2 })
    const old = h.executor("p", 1)
    const next = h.executor("p", 2)
    h.use("a", 2)
    h.use("b", 2)
    old.member.claim([claim("a", 1), claim("b", 2)])
    h.advance()
    h.advance()
    next.member.claim([claim("b", 2)])
    expect(next.sent.at(-1)).toEqual([{ token: "b", ahead: 0 }])
    old.member.leave()
    // The old generation's own container is continued; the handed-over one is not.
    expect(h.releases).toEqual([])
    expect(next.sent.at(-1)).toEqual([{ token: "b", ahead: 0 }])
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

  test("each generation hears its position across projects and disposal releases all remaining holds", () => {
    const h = harness({ budget: 2 })
    const p = h.executor("p")
    const q = h.executor("q")
    for (const token of ["p1", "q1", "p2", "q2"]) h.use(token, 2)
    p.member.claim([claim("p1", 1), claim("p2", 3)])
    q.member.claim([claim("q1", 2), claim("q2", 4)])
    h.advance()
    h.advance()
    expect(p.sent.at(-1)).toEqual([{ token: "p2", ahead: 1 }])
    expect(q.sent.at(-1)).toEqual([{ token: "q1", ahead: 0 }, { token: "q2", ahead: 2 }])
    // p1 exits: q1 is released, and p2 and q2 each have one fewer ahead.
    p.member.claim([claim("p2", 3)])
    h.advance()
    expect(h.releases).toEqual(["q1"])
    expect(p.sent.at(-1)).toEqual([{ token: "p2", ahead: 0 }])
    expect(q.sent.at(-1)).toEqual([{ token: "q2", ahead: 1 }])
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
    expect(h.holds).toEqual([])
    expect(sent).toEqual([])
    // Ends the failure episode, whose window timer would otherwise outlive the test.
    h.governor.dispose()
  })

  test("one tick samples every claimed container once, however many generations report and however long they have run", () => {
    const h = harness({ budget: 4 })
    const generations = Array.from({ length: 8 }, (_, index) => h.executor(`p${index}`))
    for (const [index, { member }] of generations.entries()) {
      h.use(`c${index}`, 2)
      h.use(`d${index}`, 2)
      member.claim([claim(`c${index}`, index), claim(`d${index}`, index + 100)])
    }
    // Ticks that hold, keep held, and release read no more than the first one.
    for (let second = 0; second < 3; second += 1) h.advance()
    generations[0]?.member.claim([])
    for (let second = 0; second < 3; second += 1) h.advance()
    expect(h.holds.length).toBeGreaterThan(0)
    expect(h.releases.length).toBeGreaterThan(0)
    expect(h.sampled.map((tokens) => tokens.length)).toEqual([16, 16, 16, 14, 14, 14])
    expect(h.sampled.every((tokens) => new Set(tokens).size === tokens.length)).toBe(true)
  })
})
