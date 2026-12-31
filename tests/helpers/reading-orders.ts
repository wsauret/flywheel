import { spyOn } from "bun:test"
import { RuntimeLaneLost } from "../../src/protocol/client/runtime/connection-failures.js"
import { newestAttempt, type Held } from "../../src/protocol/runtime/reading.js"
import type { AttachedRuntimeClient, FrontendEvent } from "../../src/protocol/runtime/app-service-types.js"
import { takeTimers } from "./fake-clock.js"
import { fakeLanes, LANE_BREAK } from "./fake-lanes.js"

/** The two choices of a person, such as two sessions, two workflows or two searches. */
export type Scope = "A" | "B"

/** What the fake runtime answers to one read. A later read has a higher `n`. */
interface Answer {
  readonly n: number
  /** The scope and `n`, such as "A 3". The adapter puts it where the surface shows it, so what is shown names its read.
   *  "A 0" is content of A from before every read. */
  readonly text: string
}

/** What a reading shows. */
interface Shown {
  /** The `text` of the answer on screen. `current` is false while it stands in for the chosen content. */
  readonly content?: { readonly text: string; readonly current: boolean } | undefined
  readonly failure?: unknown
}

/** What a surface draws of `held`, whose value shows the text that `textOf` finds in it. */
export function shownOfHeld<Value>(held: Held<Value>, textOf: (value: Value) => string): Shown {
  const newest = newestAttempt(held)
  return {
    content: held.kind === "ready" ? { text: textOf(held.value), current: held.current } : undefined,
    failure: newest?.kind === "failed" ? newest.cause : undefined,
  }
}

/** The runtime that a reading reads. The order of events settles each read and ends or opens the lane. */
export interface ReadingRuntime {
  readonly client: Pick<AttachedRuntimeClient, "onLane" | "watchOutput" | "subscribe">
  /** Publishes one event of the runtime to the subscribers. */
  readonly emit: (event: FrontendEvent) => void
  /** One read of `scope`, which `answer` makes the runtime's answer of. A read made without a lane waits for one. */
  readonly read: <Value>(scope: Scope, answer: (answer: Answer) => Value) => Promise<Value>
}

/** One client reading, driven as a person and a surface drive it. */
export interface DrivenReading {
  choose(scope: Scope): void
  /** What Retry does. It runs only while a failure shows. */
  retry(): void
  shown(): Shown
  dispose(): void
}

const EVENTS = [
  "choose A", "choose B", "retry",
  "answer oldest", "answer newest", "fail oldest", "fail newest",
  // The lane ends, or no attach succeeds, so every read that is out or waits is lost.
  "drop", "recover",
  // Long enough for a debounce, and for every backoff.
  "pause", "wait",
] as const
type Event = (typeof EVENTS)[number]

const PAUSE_MS = 250
const WAIT_MS = 20_000
/** Every order up to this length runs, and longer ones are sampled. */
const EVERY_ORDER_TO = 4
const SAMPLES = 300
const SAMPLED_LENGTH = 12

interface PendingRead {
  readonly scope: Scope
  readonly n: number
  settle(outcome: "answer" | Error): void
}

/** Runs the reading that `make` drives through every short order of events, then through longer sampled orders, and
 *  returns the first rule of PI-INTERACTION-298, ARCH-PROTOCOL-086 and PI-INTERACTION-036 that an order breaks, with
 *  the shortest order found. Undefined means that every order kept them. The samples are the same in every run. */
export async function brokenReadingRule(make: (runtime: ReadingRuntime) => DrivenReading): Promise<string | undefined> {
  using timers = takeTimers()
  // The longest backoff, so an order gives the same result in every run.
  using _random = spyOn(Math, "random").mockReturnValue(1)
  const run = async (order: readonly Event[]) => {
    const { broken, idle } = await runOrder(make, timers.advance, order)
    timers.clear()
    return { broken: broken && `${broken}: [${order.join(", ")}]`, idle }
  }

  // Shortest first, so the first order that breaks a rule is already the shortest. An order whose last event did
  // nothing is the order without it, so nothing extends it.
  let orders: readonly (readonly Event[])[] = [[]]
  for (let length = 0; length <= EVERY_ORDER_TO; length++) {
    const longer: Event[][] = []
    for (const order of orders) {
      const { broken, idle } = await run(order)
      if (broken) return broken
      if (!idle && length < EVERY_ORDER_TO) for (const event of EVENTS) longer.push([...order, event])
    }
    orders = longer
  }

  const next = seeded(1)
  for (let sample = 0; sample < SAMPLES; sample++) {
    let order = Array.from({ length: EVERY_ORDER_TO + 1 + next(SAMPLED_LENGTH - EVERY_ORDER_TO) }, () => EVENTS[next(EVENTS.length)]!)
    let { broken } = await run(order)
    if (!broken) continue
    // Drop each event that the failure does not need.
    for (let at = 0; at < order.length;) {
      const fewer = order.toSpliced(at, 1)
      const still = (await run(fewer)).broken
      if (still) { order = fewer; broken = still; at = 0 } else at++
    }
    return broken
  }
  return undefined
}

/** A generator of whole numbers below a bound, which gives the same numbers for one seed. */
function seeded(seed: number): (below: number) => number {
  let state = seed
  return (below) => {
    state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9 | 0
    return (state >>> 8) % below
  }
}

function contentOf({ content }: Shown): { readonly from: string; readonly n: number; readonly current: boolean } | undefined {
  if (content === undefined) return undefined
  const [from = "", n] = content.text.split(" ")
  return { from, n: Number(n), current: content.current }
}

/** Applies `order` and then lets the runtime answer everything. `idle` says that the last event did nothing. */
async function runOrder(make: (runtime: ReadingRuntime) => DrivenReading, advance: (ms: number) => Promise<boolean>, order: readonly Event[]): Promise<{ readonly broken: string | undefined; readonly idle: boolean }> {
  const lanes = fakeLanes()
  const listeners = new Set<(event: FrontendEvent) => void>()
  const emit = (event: FrontendEvent): void => { for (const listener of [...listeners]) listener(event) }
  let pending: PendingRead[] = []
  let count = 0
  /** The newest read of each scope, and how it ended. */
  const newest = new Map<Scope, { readonly n: number; outcome?: "answer" | Error }>()
  /** Every reason that the runtime gave for each scope. */
  const reasons: Record<Scope, Error[]> = { A: [], B: [] }

  const reading = make({
    client: { ...lanes.client, subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } } },
    emit,
    read: (scope, answer) => new Promise((resolve, reject) => {
      const n = ++count
      const read: { n: number; outcome?: "answer" | Error } = { n }
      newest.set(scope, read)
      pending.push({ scope, n, settle(outcome) {
        pending = pending.filter((other) => other.n !== n)
        read.outcome = outcome
        if (outcome === "answer") { resolve(answer({ n, text: `${scope} ${n}` })); return }
        if (!(outcome instanceof RuntimeLaneLost)) reasons[scope].push(outcome)
        reject(outcome)
      } })
    }),
  })

  let chosen: Scope = "A"
  let before: ReturnType<typeof contentOf>
  /** The last read before the current choice. Its failure can leave the read of the choice to come. */
  let lastBeforeChoice = 0

  function brokenRule(choseNow: boolean): string | undefined {
    const now = reading.shown()
    const content = contentOf(now)
    const was = before
    before = content
    if (content?.current && content.from !== chosen) return `label: the content of ${content.from} is marked as that of ${chosen}`
    if (content && was && content.from === was.from && content.n < was.n) return "late: an older answer replaced a newer one"
    if (content && was?.current && !choseNow && content.from !== was.from) return "late: the answer to another choice replaced the chosen content"
    if (now.failure !== undefined && !reasons[chosen].some((reason) => reason === now.failure)) return `reason: the runtime gave no such reason for ${chosen}, but the reading says "${String(now.failure)}"`
    if (was && !content && now.failure === undefined) return "stay: the content left before its replacement"
    const last = newest.get(chosen)
    const refused = last !== undefined && last.n > lastBeforeChoice && last.outcome instanceof Error && !(last.outcome instanceof RuntimeLaneLost)
    if (refused && !content?.current) {
      if (now.failure === undefined) return "reason: the chosen content could not be read, and the reading does not say why"
      if (content && content.from !== chosen) return "leave: the content of another choice stayed after the failure"
    }
    return undefined
  }

  /** Whether the event did anything, or the rule that its own step broke. */
  async function apply(event: Event): Promise<boolean | string> {
    const settle = (read: PendingRead | undefined, outcome: (n: number) => "answer" | Error): boolean => {
      // Without a lane no read reached the runtime.
      if (read === undefined || lanes.lane === 0) return false
      read.settle(outcome(read.n))
      return true
    }
    const refusal = (n: number) => new Error(`refused ${n}`)
    switch (event) {
      case "choose A":
      case "choose B": {
        const scope = event === "choose A" ? "A" : "B"
        if (scope === chosen) return false
        chosen = scope
        lastBeforeChoice = count
        reading.choose(scope)
        return true
      }
      case "retry": {
        if (reading.shown().failure === undefined) return false
        const last = count
        reading.retry()
        await advance(PAUSE_MS)
        // Without a lane, the next one reads again.
        return lanes.lane === 0 || count > last || pending.some(({ scope }) => scope === chosen) || "retry: Retry read nothing"
      }
      case "answer oldest": return settle(pending[0], () => "answer")
      // With one read out, the newest is the oldest.
      case "answer newest": return pending.length > 1 && settle(pending.at(-1), () => "answer")
      case "fail oldest": return settle(pending[0], refusal)
      case "fail newest": return pending.length > 1 && settle(pending.at(-1), refusal)
      case "drop": {
        const lose = (): void => { for (const read of [...pending]) read.settle(new RuntimeLaneLost(new Error("the lane ended"))) }
        if (lanes.lane !== 0) {
          lanes.end()
          lose()
          await advance(0)
          emit(LANE_BREAK)
          return true
        }
        if (!await advance(WAIT_MS) && pending.length === 0) return false
        // The first failed attach can let a read run that waited for its turn. After the second, only a loop still reads.
        for (let attach = 0; attach < 2; attach++) { lose(); await advance(WAIT_MS) }
        return pending.length === 0 || "loop: a lost read runs again and again with no connection"
      }
      case "recover":
        if (lanes.lane !== 0) return false
        lanes.open()
        return true
      case "pause": return await advance(PAUSE_MS)
      case "wait": return await advance(WAIT_MS)
    }
  }

  /** Applies one event and checks every rule after it. */
  async function step(event: Event): Promise<{ readonly broken: string | undefined; readonly idle: boolean }> {
    const chosenBefore = chosen
    const effect = await apply(event)
    if (typeof effect === "string") return { broken: effect, idle: false }
    await advance(0)
    return { broken: brokenRule(chosen !== chosenBefore), idle: !effect }
  }

  try {
    reading.choose(chosen)
    // Past a debounce, so the first read is out and no event of the order goes to it.
    await advance(PAUSE_MS)
    let idle = false
    for (const event of order) {
      const result = await step(event)
      if (result.broken) return result
      idle = result.idle
    }
    // The runtime answers everything from now on, so the chosen content arrives. Only a failure needs a person's Retry.
    for (const event of ["recover", ...Array.from({ length: 6 }, () => ["answer oldest", "retry", "wait"] as const).flat()] as const) {
      do {
        const { broken } = await step(event)
        if (broken) return { broken: `${broken}, once the runtime answers again`, idle }
      } while (event === "answer oldest" && pending.length > 0)
    }
    const content = contentOf(reading.shown())
    return { broken: content?.current && content.from === chosen ? undefined : "arrive: the chosen content never arrived", idle }
  } finally {
    reading.dispose()
  }
}
