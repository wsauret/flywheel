import type { ReviewSource } from "../facts.js"
import { output, type Git } from "./git-run.js"
import { HISTORY_MAX_BYTES } from "./replay.js"

/** How the segments of a session lie in the history. It follows from their commits alone, which never change. */
export interface Ancestry {
  /** The newest upstream that the segments build on, one after another from the start. */
  readonly tip: string
  /** One for each source. */
  readonly segments: readonly {
    /** Its upstream is part of `tip`. */
    readonly related: boolean
    /** `tip` contains its head. */
    readonly incorporated: boolean
    /** Falls from the oldest head to the newest. */
    readonly place: number
    /** The same for its upstream. */
    readonly start: number
  }[]
}

/** How long a walk runs before the process can do other work. */
const STEP_MS = 8

function pacer() {
  let started = performance.now()
  let count = 0
  return async () => {
    if (++count % 256 || performance.now() - started < STEP_MS) return
    await new Promise<void>(resolve => { setImmediate(resolve) })
    started = performance.now()
  }
}

const UNKNOWN = 0
/** The tip contains the commit. */
const CONTAINED = 1
/** The commit does not contain the tip, and so contains no later tip either. */
const BESIDE = 2

/** Reads the commits between the endpoints once, and visits each a fixed number of times. The search for the tip starts at
 *  `start`, or at the first upstream. */
export async function ancestryOf(git: Git, sources: readonly Pick<ReviewSource, "upstream" | "head">[], start?: string): Promise<Ancestry> {
  // SAFETY: a comparison without a start has at least one source.
  let tip = start ?? sources[0]!.upstream
  const ids = new Set([tip, ...sources.flatMap(({ upstream, head }) => [upstream, head])])
  if (ids.size === 1) return { tip, segments: sources.map(() => ({ related: true, incorporated: true, place: 0, start: 0 })) }
  const turn = pacer()
  const before = (await output(git, ["rev-parse", `${tip}^@`])).split("\n").filter(Boolean)
  const revisions = [...ids, ...before.map(id => `^${id}`)].join("\n") + "\n"
  // A commit comes before its parents.
  const rows = (await output(git, ["rev-list", "--topo-order", "--parents", "--stdin"], revisions, HISTORY_MAX_BYTES)).split("\n")
  const places = new Map<string, number>()
  for (const [place, row] of rows.entries()) {
    const end = row.indexOf(" ")
    places.set(end < 0 ? row : row.slice(0, end), place)
    await turn()
  }
  const parentsOf = (place: number) => (rows[place] ?? "").split(" ").slice(1).flatMap(id => places.get(id) ?? [])
  const states = new Uint8Array(rows.length)

  /** Visits the commits that `from` contains, except below one that `enter` refuses. */
  async function walk(from: number, enter: (place: number) => boolean) {
    const pending = enter(from) ? [from] : []
    for (let place = pending.pop(); place !== undefined; place = pending.pop()) {
      for (const parent of parentsOf(place)) if (enter(parent)) pending.push(parent)
      await turn()
    }
  }

  const contain = (from: number) => walk(from, place => {
    if (states[place] === CONTAINED) return false
    states[place] = CONTAINED
    return true
  })
  // Git leaves out what the start contains, so every tip contains a commit without a place.
  let tipPlace = places.get(tip)
  if (tipPlace === undefined) throw new Error("Incomplete Git result")
  await contain(tipPlace)
  async function containsTip(from: number) {
    let found = false
    await walk(from, place => {
      if (place === tipPlace) found = true
      if (states[place] !== UNKNOWN) return false
      states[place] = BESIDE
      return true
    })
    return found
  }
  for (const { upstream } of sources) {
    const place = places.get(upstream)
    if (place === undefined || states[place] !== UNKNOWN) continue
    if (!await containsTip(place)) continue
    tip = upstream
    tipPlace = place
    await contain(place)
  }

  const inTip = (id: string) => {
    const place = places.get(id)
    return place === undefined || states[place] === CONTAINED
  }
  return { tip, segments: sources.map(({ upstream, head }) => ({ related: inTip(upstream), incorporated: inTip(head), place: places.get(head) ?? Infinity, start: places.get(upstream) ?? Infinity })) }
}