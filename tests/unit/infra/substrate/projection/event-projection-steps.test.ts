import { Database } from "bun:sqlite"
import { afterEach, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { HashMap } from "effect"
import { createEventProjection } from "../../../../../src/infra/substrate/projection/event-projection.js"
import { attachProjectionFoldCache, openProjectionFoldCache, type ProjectionFoldCache } from "../../../../../src/infra/substrate/projection/projection-fold-cache.js"
import { heldProjection } from "../../../../../src/infra/substrate/projection/projection-registry.js"
import { asAsyncEventReadSurface, MAX_STATE_PAGE_ROWS, type StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { inMemoryEventReader } from "../../../../helpers/in-memory-event-reader.js"
import { countStateRequests, factsRead } from "../../../../helpers/state-requests.js"

const fact = (position: number, type = "counted"): StoredFact => ({
  position, id: `evt_${position}`, aggregateId: "tally", seq: position - 1,
  type, version: 1, timestamp: 1, actor: "test", sessionId: "s", payload: {},
})

/** A fold over `count` facts whose draft copies its whole state, as a fold of keyed maps does. */
function fixture(count: number) {
  const facts = Array.from({ length: count }, (_, index) => fact(index + 1))
  const counter = countStateRequests(asAsyncEventReadSurface(inMemoryEventReader(facts)))
  let copies = 0
  const definition = {
    initialState: () => ({ positions: new Array<number>() }),
    draft: (state: { positions: number[] }) => { copies += 1; return { positions: [...state.positions] } },
    reduce: (state: { positions: number[] }, event: StoredFact) => { state.positions.push(event.position); return state },
  }
  return {
    facts, counter, copies: () => copies,
    projection: createEventProjection(counter.reader, definition),
    rebuilt: () => createEventProjection(asAsyncEventReadSurface(inMemoryEventReader(facts)), definition).replay(),
  }
}

test("each step folds at most one page, answers the state when the fold is current, and copies the state once", async () => {
  const { facts, counter, projection, copies, rebuilt } = fixture(2 * MAX_STATE_PAGE_ROWS + 10)
  const steps: { current: boolean; readPosition: number; facts: number; requests: number }[] = []
  for (let current = false; !current;) {
    const { state } = await projection.foldPage()
    current = state !== undefined
    if (state) expect(state).toBe(projection.getState())
    const requests = counter.take()
    steps.push({ current, readPosition: projection.getReadPosition(), facts: factsRead(requests), requests: requests.length })
  }
  expect(steps).toEqual([
    { current: false, readPosition: MAX_STATE_PAGE_ROWS, facts: MAX_STATE_PAGE_ROWS, requests: 1 },
    { current: false, readPosition: 2 * MAX_STATE_PAGE_ROWS, facts: MAX_STATE_PAGE_ROWS, requests: 1 },
    { current: true, readPosition: 2 * MAX_STATE_PAGE_ROWS + 10, facts: 10, requests: 1 },
  ])
  expect(copies()).toBe(1)
  expect(projection.getState()).toEqual(await rebuilt())

  facts.push(fact(facts.length + 1))
  expect(await projection.foldPage()).toEqual({ work: "page", state: await rebuilt() })
  expect(factsRead(counter.take())).toBe(1)
  expect(projection.getState()).toEqual(await rebuilt())
})

test("a replay after some steps reads only the pages that are left and equals a full rebuild", async () => {
  const { counter, projection, rebuilt } = fixture(3 * MAX_STATE_PAGE_ROWS)
  expect(await projection.foldPage()).toEqual({ work: "page", state: undefined })
  counter.take()
  const state = await projection.replay()
  expect(factsRead(counter.take())).toBe(2 * MAX_STATE_PAGE_ROWS)
  expect(state).toEqual(await rebuilt())
})

test("a step never changes a state that a reader holds", async () => {
  const { facts, projection } = fixture(3 * MAX_STATE_PAGE_ROWS)
  await projection.foldPage()
  const early = projection.getState()
  await projection.foldPage()
  // The push of a fact that a step already folded answers the state without a read.
  const pushed = await projection.apply(facts[0]!)
  await projection.foldPage()
  expect(early.positions).toHaveLength(MAX_STATE_PAGE_ROWS)
  expect(pushed.positions).toHaveLength(2 * MAX_STATE_PAGE_ROWS)
  const replayed = await projection.replay()
  facts.push(fact(facts.length + 1))
  const { state: stepped } = await projection.foldPage()
  facts.push(fact(facts.length + 1))
  await projection.foldPage()
  expect(replayed.positions).toHaveLength(3 * MAX_STATE_PAGE_ROWS)
  expect(stepped?.positions).toHaveLength(3 * MAX_STATE_PAGE_ROWS + 1)
  expect(projection.getState().positions).toHaveLength(3 * MAX_STATE_PAGE_ROWS + 2)
})

test("a step that resets past its own page leaves the next read to the next step and never reads a position again", async () => {
  // The first page fails, and the newest root lies beyond that page.
  const root = 2 * MAX_STATE_PAGE_ROWS
  const facts = Array.from({ length: root + 5 }, (_, index) => fact(index + 1, index + 1 === root ? "root" : "counted"))
  let probes = 0
  const counter = countStateRequests(asAsyncEventReadSurface(inMemoryEventReader(facts)))
  const projection = createEventProjection(counter.reader, {
    factTypes: ["counted"],
    // The root is not known yet when the fold starts, as when it commits meanwhile.
    resetBoundary: { types: ["root"], read: () => ++probes === 1 ? undefined : root, within: (page) => page.findLast((entry) => "type" in entry && entry.type === "root")?.position },
    initialState: () => ({ positions: new Array<number>() }),
    reduce: (state, event) => {
      if (event.position === 3) throw new Error("superseded history")
      return { positions: [...state.positions, event.position] }
    },
  })
  expect(await projection.foldPage()).toEqual({ work: "page", state: undefined })
  expect(counter.take()).toHaveLength(1)
  expect(projection.getReadPosition()).toBe(root)
  expect(await projection.foldPage()).toEqual({ work: "page", state: { positions: [1, 2, 3, 4, 5].map((offset) => root + offset) } })
  expect(factsRead(counter.take())).toBe(5)
})

const directory = temporaryDirectories()
const caches: ProjectionFoldCache[] = []
afterEach(async () => { for (const cache of caches.splice(0)) await cache.close() })

const KEY = "tally"
/** The entries that one unit of a restore puts in a hash map at most. */
const UNIT_ENTRIES = 2_000

/** The slices of a saved state, each prefixed by its length. */
function slicesOf(bytes: Uint8Array): number {
  const stream = Bun.zstdDecompressSync(bytes)
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength)
  let slices = 0
  for (let at = 0; at < stream.byteLength; at += 4 + view.getUint32(at, true)) slices += 1
  return slices
}

/** `count` facts, and the fold of the first `through` of them as an earlier process saved it: one hash map with
 *  `entriesPerFact` entries for each fact. */
async function savedFold({ count = 12, through = 10, entriesPerFact = 700 } = {}) {
  const facts = Array.from({ length: count }, (_, index) => fact(index + 1))
  const path = join(directory("fold-steps-"), "folds.sqlite")
  const reduced: number[] = []
  const definition = {
    initialState: () => ({ entries: HashMap.empty<string, { id: string; index: number }>() }),
    reduce: (state: { entries: HashMap.HashMap<string, { id: string; index: number }> }, event: StoredFact) => {
      reduced.push(event.position)
      let { entries } = state
      for (let index = 0; index < entriesPerFact; index += 1) entries = HashMap.set(entries, `${event.position}:${index}`, { id: event.id, index })
      return { entries }
    },
  }
  const open = () => {
    const cache = openProjectionFoldCache(path, "build-a")
    caches.push(cache)
    return { cache, slot: cache.slot("state", KEY) }
  }
  const saved = inMemoryEventReader(facts.slice(0, through))
  const state = await createEventProjection(asAsyncEventReadSurface(saved), definition).replay()
  expect(await open().slot.save({ state, position: through, readPosition: through, generation: 0, evidence: saved.foldEvidence({}, through), contended: () => false })).toBe(true)
  const counter = countStateRequests(asAsyncEventReadSurface(inMemoryEventReader(facts)))
  const { cache } = open()
  attachProjectionFoldCache([counter.reader], cache, "state")
  const projection = heldProjection(counter.reader, KEY, () => createEventProjection(counter.reader, definition))
  reduced.length = 0
  return {
    facts, path, reduced, projection, counter,
    /** The entry as a later process finds it, after every write of this one. */
    async stored() {
      await cache.close()
      return open().slot.load()
    },
    entry: open().slot.load()!,
    /** Runs steps until the fold is current. */
    async steps() {
      const steps: { work: string; requests: number; facts: number }[] = []
      for (;;) {
        const { work, state: current } = await projection.foldPage()
        const requests = counter.take()
        steps.push({ work, requests: requests.length, facts: factsRead(requests) })
        if (current) return { steps, entries: Object.fromEntries(current.entries) }
      }
    },
    rebuilt: async () => Object.fromEntries((await createEventProjection(asAsyncEventReadSurface(inMemoryEventReader(facts)), definition).replay()).entries),
  }
}

const RESTORED = { work: "restore", requests: 0, facts: 0 }

test("steps restore a saved fold one slice or one bounded run of entries at a time without a read, and then read the page that proves it", async () => {
  const { steps, rebuilt, reduced, entry } = await savedFold()
  const slices = slicesOf(entry.bytes)
  expect(slices).toBeGreaterThan(2)
  const run = await steps()
  // The decompression, each slice, and each further run of the 7,000 entries of the map.
  const units = 1 + slices + Math.ceil(7_000 / UNIT_ENTRIES) - 1
  expect(run.steps).toEqual([...Array.from({ length: units }, () => RESTORED), { work: "page", requests: 1, facts: 2 }])
  expect(reduced).toEqual([11, 12])
  expect(run.entries).toEqual(await rebuilt())
})

test.each(["a replay", "a pushed fact"])("%s between two steps of a restore finishes the units that are left and decodes nothing twice", async (arrival) => {
  const { projection, facts, reduced, rebuilt } = await savedFold()
  using decompress = spyOn(Bun, "zstdDecompressSync")
  for (let step = 0; step < 3; step += 1) expect(await projection.foldPage()).toEqual({ work: "restore", state: undefined })
  const state = await (arrival === "a replay" ? projection.replay() : projection.apply(facts.at(-1)!))
  expect(await projection.foldPage()).toEqual({ work: "page", state })
  expect(decompress).toHaveBeenCalledTimes(1)
  expect(reduced).toEqual([11, 12])
  expect(Object.fromEntries(state.entries)).toEqual(await rebuilt())
})

test.each([
  { through: 300, page: "a page with more behind it" },
  { through: 2 * MAX_STATE_PAGE_ROWS + 100, page: "the last page" },
])("a stale saved fold that $page refuses is never used, and the next step reads the first page", async ({ through }) => {
  const count = 3 * MAX_STATE_PAGE_ROWS
  const { facts, steps, rebuilt, stored } = await savedFold({ count, through, entriesPerFact: 1 })
  facts[through - 1] = { ...facts[through - 1]!, id: "evt_rewritten" }
  const run = await steps()
  const [refused, ...pages] = run.steps.filter(({ work }) => work === "page")
  expect(refused).toEqual({ work: "page", requests: 1, facts: Math.min(MAX_STATE_PAGE_ROWS, count - through) })
  expect(pages).toEqual(Array.from({ length: 3 }, () => ({ work: "page", requests: 1, facts: MAX_STATE_PAGE_ROWS })))
  expect(run.entries).toEqual(await rebuilt())
  expect(await stored()).toBeUndefined()
})

test("a replay refuses a stale saved fold before it decodes any of it", async () => {
  const { facts, projection, rebuilt } = await savedFold()
  facts[9] = { ...facts[9]!, id: "evt_rewritten" }
  using decompress = spyOn(Bun, "zstdDecompressSync")
  expect(Object.fromEntries((await projection.replay()).entries)).toEqual(await rebuilt())
  expect(decompress).not.toHaveBeenCalled()
})

test("a saved fold whose last slice does not decode is discarded by its step, and the next step reads the first page", async () => {
  const { path, entry, steps, rebuilt, stored } = await savedFold()
  const damaged = Bun.zstdCompressSync(new Uint8Array([4, 0, 0, 0, 1, 2, 3, 4]))
  const file = new Database(path)
  try { file.query("update fold set state = ?").run(Buffer.concat([entry.bytes, damaged])) } finally { file.close() }
  const run = await steps()
  expect(run.steps.length).toBeGreaterThan(slicesOf(entry.bytes))
  expect(run.steps.slice(0, -1).every(({ work, requests }) => work === "restore" && requests === 0)).toBe(true)
  expect(run.steps.at(-1)).toEqual({ work: "page", requests: 1, facts: 12 })
  expect(run.entries).toEqual(await rebuilt())
  expect(await stored()).toBeUndefined()
})
