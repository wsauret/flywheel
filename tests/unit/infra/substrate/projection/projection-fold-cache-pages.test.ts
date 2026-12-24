import { Database } from "bun:sqlite"
import { afterEach, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { Log } from "../../../../../src/infra/diagnostics/log.js"
import { attachProjectionFoldCache, foldCacheSlot, openProjectionFoldCache, writesOnWorker } from "../../../../../src/infra/substrate/projection/projection-fold-cache.js"
import { createEventProjection } from "../../../../../src/infra/substrate/projection/event-projection.js"
import { createFoldCacheFile } from "../../../../../src/infra/substrate/projection/projection-fold-file.js"
import { openProjectionPages, ProjectionPageError, recoverProjectionPages } from "../../../../../src/infra/substrate/projection/projection-pages.js"
import { heldProjection } from "../../../../../src/infra/substrate/projection/projection-registry.js"
import { processHolders } from "../../../../../src/infra/process/process-holder.js"
import { hostedHere } from "../../../../../src/infra/process/workers/worker-methods.js"
import { asAsyncEventReadSurface, type EventStoreAppend, type FoldScope } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { endableWorkerHost, holdingHost, type FoldFileHost } from "../../../../helpers/fold-cache-hosts.js"
import { countStateRequests } from "../../../../helpers/state-requests.js"

const directory = temporaryDirectories()
const opened: { close(): void | Promise<void> }[] = []
afterEach(async () => {
  for (const owned of opened.splice(0).toReversed()) await owned.close()
})

const KEY = "tally"
const SCOPE: FoldScope = { aggregateId: "tally:a" }

type Store = ReturnType<typeof createSqliteEventStore>

function fact(value: number): EventStoreAppend {
  return { aggregateId: "tally:a", sessionId: "s", type: "tally.counted", version: 1, timestamp: value, actor: "flywheel", payload: { value } }
}

function storeAt(path: string): Store {
  const store = createSqliteEventStore(path)
  opened.push(store)
  store.appendBatch(Array.from({ length: 20 }, (_, index) => fact(index)))
  return store
}

function fixture() {
  const root = directory("fold-cache-pages-")
  const storePath = join(root, "events.sqlite")
  return { root, storePath, store: storeAt(storePath), cachePath: join(root, "folds.sqlite") }
}

/** One process: its own counted reader and cache, attached through a spread
 *  of the cache as a composition that wraps it attaches it. */
function processOver(store: Store, path: string, build: string | null = "build-a", role = "executor", host?: FoldFileHost) {
  const counted = countStateRequests(asAsyncEventReadSurface(store))
  const io = { read: 0, write: 0, bytes: 0 }
  let published = Promise.withResolvers<void>()
  const cache = openProjectionFoldCache(path, build, {
    quietMs: 0,
    onPageSave: () => published.resolve(),
    onPageIO(operation, bytes) {
      io[operation] += 1
      io.bytes += bytes
    },
  }, host)
  opened.push(cache)
  attachProjectionFoldCache([counted.reader], { ...cache }, role)
  return {
    io,
    reader: counted.reader,
    requests: counted.take,
    cache,
    async published() {
      await published.promise
      published = Promise.withResolvers<void>()
    },
    async open(version = 1, placement?: string) {
      const pages = await openProjectionPages(counted.reader, KEY, version, SCOPE, placement)
      if (!pages) throw new Error("the reader reads fold evidence")
      return pages
    },
  }
}

test("pages restore order, records, sets, and the manifest of the last save, for every build of their version and placement", async () => {
  const { store, cachePath } = fixture()
  const first = processOver(store, cachePath)
  const pages = await first.open()
  expect([pages.position, pages.readPosition, pages.manifest()]).toEqual([0, 0, undefined])
  const byId = pages.map<number>("byId")
  expect(pages.map("byId")).toBe(byId)
  byId.set("a", 1).set("b", 2).set("c", 3)
  byId.delete("a")
  byId.set("a", 4)
  const names = pages.record<string>("names")
  expect(pages.record("names")).toBe(names)
  Object.assign(names, { b: "before", a: "second", 4: "fourth", 1: "first", ["__proto__"]: "owned" })
  const draft: { [key: string]: string } = Object.create(names)
  Object.assign(draft, { b: "after", c: "new" })
  expect(Object.keys(draft)).toEqual(["b", "c"])
  expect([names.b, draft.a, Object.hasOwn(names, "c"), "c" in names]).toEqual(["before", "second", false, false])
  pages.set("runs").add("r1").add("r2").add("r1")
  pages.save(1, 1, { round: 1 })
  byId.set("b", 5)
  pages.save(2, 3, { round: 2 })
  // Edits after the last save are not saved.
  byId.clear()
  delete names.a
  await first.published()
  expect(first.requests().map((request) => request.facts)).toEqual([0, 0])
  await first.cache.close()

  const next = processOver(store, cachePath, "build-b", "state")
  expect((await next.open()).position).toBe(0)
  expect((await next.open(2, "executor")).manifest()).toBeUndefined()
  const restored = await next.open(1, "executor")
  expect([restored.position, restored.readPosition, restored.manifest()]).toEqual([2, 3, { round: 2 }])
  expect(Array.from(restored.map("byId"))).toEqual([["b", 5], ["c", 3], ["a", 4]])
  const record = restored.record<string>("names")
  expect(Object.keys(record)).toEqual(["1", "4", "b", "a", "__proto__"])
  expect(Object.getOwnPropertyDescriptor(record, "__proto__")?.value).toBe("owned")
  expect([...restored.set("runs")]).toEqual(["r1", "r2"])
  expect(() => restored.set("byId")).toThrow("not a set")
})

test("a replaced record starts empty, an earlier record keeps its content, and a save keeps collections that were never opened", async () => {
  const { store, cachePath } = fixture()
  const first = processOver(store, cachePath)
  const pages = await first.open()
  pages.record<number>("entries").a = 1
  pages.map<number>("other").set("x", 1)
  pages.save(1, 1, {})
  await first.published()

  const second = await first.open()
  const before = second.record<number>("entries")
  const after = second.replaceRecord<number>("entries")
  expect(second.record("entries")).toBe(after)
  after.b = 2
  expect([{ ...before }, { ...after }]).toEqual([{ a: 1 }, { b: 2 }])
  second.save(2, 2, {})
  await first.published()

  const third = await first.open()
  expect([{ ...third.record("entries") }, Array.from(third.map("other"))]).toEqual([{ b: 2 }, [["x", 1]]])
})

for (const size of [100, 10_000]) {
  test(`one edit of ${size} entries reads and writes only its path, and a reader of the replaced pages still reads them`, async () => {
    const { store, cachePath } = fixture()
    const first = processOver(store, cachePath)
    const pages = await first.open()
    const values = pages.map<{ readonly at: number }>("entries")
    for (let at = 0; at < size; at += 1) values.set(String(at), { at })
    pages.save(1, 1, {})
    await first.published()
    await first.cache.close()

    const reader = processOver(store, cachePath)
    const old = await reader.open()
    const writer = processOver(store, cachePath)
    const next = await writer.open()
    const map = next.map<{ readonly at: number }>("entries")
    expect(map.size).toBe(size)
    expect(map.get("50")).toEqual({ at: 50 })
    expect(map.get("50")).toBe(map.get("50"))
    map.set("50", { at: -1 })
    next.save(2, 2, {})
    await writer.published()
    expect(writer.requests().map((request) => request.facts)).toEqual([0, 0])
    expect(writer.io.read).toBeLessThanOrEqual(6)
    expect(writer.io.write).toBeLessThanOrEqual(6)
    expect(writer.io.bytes).toBeLessThan(24_000)
    await writer.cache.close()

    // Only the reader's pin keeps the replaced path once another save collects.
    const third = processOver(store, cachePath)
    const latest = await third.open()
    expect(latest.map("entries").get("50")).toEqual({ at: -1 })
    latest.map("entries").set("51", { at: -2 })
    latest.save(3, 3, {})
    await third.published()
    expect(old.map("entries").get("50")).toEqual({ at: 50 })
  })
}

test("a miss fills a collection without key digests, its first save packs it in the background, and edits during that save reach only later saves", async () => {
  const { store, cachePath } = fixture()
  const first = processOver(store, cachePath)
  const pages = await first.open()
  const values = pages.map<number>("entries")
  const mirror = new Map<string, number>()
  const edit = (change: (map: Map<string, number>) => void) => {
    change(values)
    change(mirror)
  }
  // Key digests are the per-entry work of a trie, so their count is the work of the fill and of the save request.
  const digests = spyOn(Bun.SHA256, "hash")
  try {
    for (let at = 0; at < 2000; at += 1) edit((map) => map.set(String(at), at))
    edit((map) => map.delete("7"))
    edit((map) => map.set("7", -7))
    pages.save(1, 1, {})
    expect(digests).toHaveBeenCalledTimes(0)
  } finally { digests.mockRestore() }
  const saved = Array.from(mirror)

  const saving = { done: false, steps: 0 }
  const published = first.published().then(() => { saving.done = true })
  for (let at = 0; !saving.done; at += 1) {
    // A deleted key that is set again moves to the end, as in a Map.
    edit((map) => {
      map.set(`during-${at}`, at).set(String(at * 3 + 1), -1)
      map.delete(String(at * 3))
      if (at % 2 === 0 && map.delete("7")) map.set("7", at)
    })
    expect(Array.from(values.keys()).slice(-2)).toEqual(Array.from(mirror.keys()).slice(-2))
    saving.steps = at + 1
    await Bun.sleep(0)
  }
  await published
  expect(saving.steps).toBeGreaterThan(2)
  expect([values.size, values.get("1"), values.has("0")]).toEqual([mirror.size, mirror.get("1"), mirror.has("0")])
  expect(Array.from(values)).toEqual(Array.from(mirror))
  expect(Array.from((await processOver(store, cachePath).open()).map("entries"))).toEqual(saved)

  // After the first save, a save writes only the changed path.
  pages.save(2, 2, {})
  await first.published()
  edit((map) => map.set("1500", 0))
  Object.assign(first.io, { read: 0, write: 0, bytes: 0 })
  pages.save(3, 3, {})
  await first.published()
  expect(first.io.write).toBeLessThanOrEqual(6)
  expect(first.io.bytes).toBeLessThan(24_000)
  expect(Array.from((await processOver(store, cachePath).open()).map("entries"))).toEqual(Array.from(mirror))
})

test("a lookup reads its own large value only, never the large values that share its leaf", async () => {
  const { store, cachePath } = fixture()
  const first = processOver(store, cachePath)
  const pages = await first.open()
  const entries = pages.record<{ readonly body: string }>("entries")
  const body = (at: number) => `${at}:`.padEnd(64 * 1024, "x")
  for (let at = 0; at < 64; at += 1) entries[`large-${at}`] = { body: body(at) }
  for (let at = 0; at < 64; at += 1) entries[`small-${at}`] = { body: String(at) }
  pages.save(1, 1, {})
  await first.published()
  await first.cache.close()

  const reader = processOver(store, cachePath)
  const restored = (await reader.open()).record<{ readonly body: string }>("entries")
  const read = () => {
    const bytes = reader.io.bytes
    reader.io.bytes = 0
    return bytes
  }
  read()
  expect(restored["small-7"]).toEqual({ body: "7" })
  expect(read()).toBeLessThan(8 * 1024)
  expect(restored["large-9"]).toEqual({ body: body(9) })
  expect(read()).toBeLessThan(64 * 1024 + 8 * 1024)
  expect(Object.keys(restored)).toHaveLength(128)

  // An edit of a small entry writes its path and keeps the large values it shares a leaf with.
  const writer = processOver(store, cachePath)
  const next = await writer.open()
  next.record<{ readonly body: string }>("entries")["small-7"] = { body: "changed" }
  next.save(2, 2, {})
  await writer.published()
  expect(writer.io.bytes).toBeLessThan(24 * 1024)
  const latest = (await processOver(store, cachePath).open()).record<{ readonly body: string }>("entries")
  expect([latest["small-7"], latest["large-9"]]).toEqual([{ body: "changed" }, { body: body(9) }])
})

function rawExec(path: string, sql: string): void {
  const db = new Database(path)
  try { db.exec(sql) } finally { db.close() }
}

function rawAll<T>(path: string, sql: string): T[] {
  const db = new Database(path)
  try { return db.query<T, []>(sql).all() } finally { db.close() }
}

async function savedPages(store: Store, cachePath: string) {
  const first = processOver(store, cachePath)
  const pages = await first.open()
  pages.map("entries").set("a", 1)
  pages.save(1, 5, { saved: true })
  await first.published()
  await first.cache.close()
}

test("pages are a miss after a rewrite in their scope, and over another store", async () => {
  const { root, storePath, store, cachePath } = fixture()
  await savedPages(store, cachePath)
  const other = processOver(storeAt(join(root, "other.sqlite")), cachePath)
  expect((await other.open()).manifest()).toBeUndefined()
  await savedPages(store, cachePath)
  rawExec(storePath, "update event set payload = '{\"value\":-5}' where position = 3")
  const rewritten = processOver(store, cachePath)
  expect((await rewritten.open()).manifest()).toBeUndefined()
  // Pages saved after the rewrite are current again.
  await savedPages(store, cachePath)
  expect((await processOver(store, cachePath).open()).manifest()).toEqual({ saved: true })
})

test("a damaged page throws on its lazy read and unpublishes the pages", async () => {
  const { store, cachePath } = fixture()
  await savedPages(store, cachePath)
  rawExec(cachePath, "update page_block set body = x'00' where hash not in (select hash from page_root where owner = '')")
  const damaged = processOver(store, cachePath)
  const pages = await damaged.open()
  expect(pages.manifest()).toEqual({ saved: true })
  expect(() => pages.map("entries").get("a")).toThrow(ProjectionPageError)
  expect((await damaged.open()).manifest()).toBeUndefined()
})

test("a request that meets a damaged page reads again over the facts, and the next save replaces the damaged block", async () => {
  const { store, cachePath } = fixture()
  type Tally = { readonly values: Map<string, number> }
  const tally = (reader: ReturnType<typeof processOver>["reader"]) => heldProjection(reader, "tally", () => createEventProjection<Tally>(reader, {
    aggregateId: "tally:a", factTypes: ["tally.counted"],
    initialState: () => ({ values: new Map() }),
    pages: { version: 1, open: (saved) => ({ values: saved.map("values") }), snapshot: () => ({}) },
    reduce: (state, event) => {
      const value = typeof event.payload.value === "number" ? event.payload.value : -1
      state.values.set(String(value), value)
      return { ...state }
    },
  }))
  const first = processOver(store, cachePath)
  expect((await tally(first.reader).replay()).values.get("7")).toBe(7)
  await first.published()
  await first.cache.close()
  rawExec(cachePath, "update page_block set body = x'00' where hash not in (select hash from page_root where owner = '')")

  const second = processOver(store, cachePath)
  const projection = tally(second.reader)
  let attempts = 0
  const value = await recoverProjectionPages(async () => {
    attempts += 1
    return (await projection.replay()).values.get("7")
  })
  expect([value, attempts]).toEqual([7, 2])
  expect(second.requests().some((request) => request.facts > 0)).toBe(true)
  await second.published()
  await second.cache.close()

  const third = processOver(store, cachePath)
  expect((await tally(third.reader).replay()).values.get("7")).toBe(7)
  expect(third.requests().map((request) => request.facts).every((facts) => facts === 0)).toBe(true)
})

test("pins outlive another open only while their process runs, and the pins of a process that has gone free their pages", async () => {
  const { store, cachePath } = fixture()
  await savedPages(store, cachePath)
  const own = processHolders.own()
  if (!own) throw new Error("this test needs a host that gives this process its identity")
  // The pins of a process that exited while this test process now holds its pid.
  await processOver(store, cachePath).open()
  rawExec(cachePath, "update page_root set start = '1' where owner <> ''")
  // A process that cannot read its own identity names its pid alone.
  const head = "(select hash from page_root where owner = '' limit 1)"
  rawExec(cachePath, `insert into page_root values ('unnamed-live', 'pin', ${process.pid}, ${head}, 0, 0, null, null, null);
    insert into page_root values ('unnamed-gone', 'pin', 99999999, ${head}, 0, 0, null, null, null)`)

  const live = processOver(store, cachePath)
  await live.open()
  const reopened = processOver(store, cachePath)
  await reopened.open()
  const owners = rawAll<{ owner: string; start: string | null }>(cachePath, "select distinct owner, start from page_root where owner <> '' order by owner")
  expect(owners.filter(({ owner }) => owner.startsWith("unnamed-"))).toEqual([{ owner: "unnamed-live", start: null }])
  expect(owners.filter(({ owner }) => !owner.startsWith("unnamed-")).map(({ start }) => start)).toEqual([own.start, own.start])

  await live.cache.close()
  await reopened.cache.close()
  rawExec(cachePath, "delete from page_root where owner = 'unnamed-live'; delete from page_root where owner = ''")
  // Collection frees a tree from its root down, one level for each pass.
  const collected = new Database(cachePath)
  try {
    while (collected.query("delete from page_block where refs = 0").run().changes > 0) { /* the next level */ }
    expect(collected.query("select count(*) as kept from page_block").get()).toEqual({ kept: 0 })
  } finally { collected.close() }
})

/** Removes the published head and every block that only it kept, as the
 *  eviction and the collections of another process do. */
function collectHead(cachePath: string): void {
  const other = new Database(cachePath)
  try {
    other.exec("delete from page_root where owner = ''")
    while (other.query("delete from page_block where refs = 0").run().changes > 0) { /* the next level */ }
  } finally { other.close() }
}

const heads = (cachePath: string) => rawAll<{ slot: string }>(cachePath, "select slot from page_root where owner = ''")

test.each([
  { pin: "is written", saved: true },
  { pin: "first meets another process's lock", saved: true },
  { pin: "finds that another process collected the root", saved: false },
])("a save waits for the pin of the root that its slot loaded, and when the pin $pin, saved is $saved", async ({ pin, saved }) => {
  const { store, cachePath } = fixture()
  await savedPages(store, cachePath)
  const { host, calls, release, refuse } = holdingHost("pinPages")
  const info = spyOn(Log.create({ service: "projection-fold-cache" }), "info").mockImplementation(() => {})
  const warn = spyOn(Log.create({ service: "projection-fold-cache" }), "warn").mockImplementation(() => {})
  try {
    const writer = processOver(store, cachePath, "build-a", "executor", host)
    const pages = await writer.open()
    // The save never opens "entries", so its root links the blocks of the loaded one.
    pages.map("other").set("b", 2)
    pages.save(2, 6, {})
    await Bun.sleep(5)
    expect(calls).toEqual(["open", "pinPages"])
    if (!saved) collectHead(cachePath)
    if (pin.includes("lock")) refuse("database is locked")
    else release()
    if (saved) {
      await writer.published()
      const restored = await processOver(store, cachePath).open()
      expect([Array.from(restored.map("entries")), Array.from(restored.map("other"))]).toEqual([[["a", 1]], [["b", 2]]])
      return
    }
    for (let wait = 0; wait < 500 && info.mock.calls.length === 0; wait += 1) await Bun.sleep(2)
    pages.save(3, 7, {})
    await Bun.sleep(5)
    expect(info.mock.calls).toEqual([["projection fold not saved", { key: KEY, role: "executor", reason: "the loaded root is not pinned" }]])
    expect(calls).toEqual(["open", "pinPages"])
    expect(heads(cachePath)).toEqual([])
  } finally {
    info.mockRestore()
    warn.mockRestore()
  }
})

test("a page that fails while a save is on its way to the file leaves no published pages that link it", async () => {
  const { store, cachePath } = fixture()
  await savedPages(store, cachePath)
  rawExec(cachePath, "update page_block set body = x'00' where hash not in (select hash from page_root where owner = '')")
  const { host, calls, release } = holdingHost("savePages")
  const run = processOver(store, cachePath, "build-a", "executor", host)
  try {
    const pages = await run.open()
    // The save never opens "entries", so its root links the damaged block.
    pages.map("other").set("b", 2)
    pages.save(2, 6, {})
    for (let wait = 0; wait < 500 && !calls.includes("savePages"); wait += 1) await Bun.sleep(2)
    expect(calls).toEqual(["open", "pinPages", "savePages"])
    expect(() => pages.map("entries").get("a")).toThrow(ProjectionPageError)
    release()
    for (let wait = 0; wait < 500 && heads(cachePath).length > 0; wait += 1) await Bun.sleep(2)
    expect(heads(cachePath)).toEqual([])
  } finally { release() }
})

test("a save whose last batch the file refuses leaves no pin on the blocks that it wrote before", async () => {
  const cachePath = join(directory("fold-cache-refused-"), "folds.sqlite")
  const pins = () => rawAll(cachePath, "select slot from page_root where owner <> ''").length
  const pinsAtRefusal: number[] = []
  const refusesFirstPublication: FoldFileHost = (path, owner) => {
    const file = createFoldCacheFile({ path, owner, busyTimeoutMs: 0 })
    return hostedHere({
      ...file,
      savePages(batch: Parameters<typeof file.savePages>[0]) {
        if (batch.publish && pinsAtRefusal.length === 0) {
          pinsAtRefusal.push(pins())
          throw new Error("database is locked")
        }
        return file.savePages(batch)
      },
    })
  }
  using _warn = spyOn(Log.create({ service: "projection-fold-cache" }), "warn").mockImplementation(() => {})
  const refused = slotsOver(cachePath, refusesFirstPublication).slot("a")
  refused.save(1, async () => function* (writer) {
    const leaves: string[] = []
    for (let at = 0; at < 20; at += 1) {
      leaves.push(writer.put({ at }, []))
      yield
    }
    return writer.put({ leaves }, leaves)
  })
  for (let wait = 0; wait < 500 && (pinsAtRefusal.length === 0 || pins() > 0); wait += 1) await Bun.sleep(2)
  expect(pinsAtRefusal).toEqual([16])
  expect(pins()).toBe(0)
  // This read keeps the slot alive until here, because its collection frees its pins too.
  expect(refused.load()).toBeUndefined()
})

test("pages whose root block is gone are a miss that the next save of the same slot replaces", async () => {
  const { store, cachePath } = fixture()
  await savedPages(store, cachePath)
  rawExec(cachePath, "delete from page_block where hash in (select hash from page_root where owner = '')")
  const run = processOver(store, cachePath)
  const pages = await run.open()
  expect(pages.manifest()).toBeUndefined()
  pages.map("entries").set("a", 2)
  pages.save(1, 5, { saved: "again" })
  await run.published()
  expect((await processOver(store, cachePath).open()).manifest()).toEqual({ saved: "again" })
})

/** The page slots of one cache, each of whose saves publishes one block of equal content. */
function slotsOver(cachePath: string, host?: FoldFileHost) {
  let published = Promise.withResolvers<void>()
  const cache = openProjectionFoldCache(cachePath, "build-a", { quietMs: 0, onPageSave: () => published.resolve() }, host)
  opened.push(cache)
  const slot = (scope: string) => cache.pages!("executor", KEY, 1, scope)
  return {
    cache,
    slot,
    async save(scope: string) {
      published = Promise.withResolvers<void>()
      slot(scope).save(1, async () => function* (writer) { return writer.put({ at: 1 }, []) })
      await published.promise
    },
  }
}

test("a root that this cache discarded is a miss for its slot while its delete waits, until a save publishes it again", async () => {
  const cachePath = join(directory("fold-cache-discard-"), "folds.sqlite")
  const { host, release } = holdingHost("discardPages")
  const { slot, save } = slotsOver(cachePath, host)
  try {
    await save("a")
    await save("b")
    const stale = slot("a")
    expect(stale.load<object>()).toEqual({ at: 1 })
    stale.discard("stale")
    expect(slot("a").load()).toBeUndefined()
    expect(heads(cachePath)).toHaveLength(2)
    // The other slot published a root of the same bytes, which stays current.
    expect(slot("b").load<object>()).toEqual({ at: 1 })
    const again = save("a")
    release()
    await again
    expect(slot("a").load<object>()).toEqual({ at: 1 })
  } finally { release() }
})

test.each([
  { writer: "this thread" },
  { writer: "a Worker" },
  { writer: "a Worker that ended" },
])("closing a cache that writes on $writer finishes the writes already made, refuses later ones, and leaves no pin", async ({ writer }) => {
  const cachePath = join(directory("fold-cache-close-"), "folds.sqlite")
  const endable = endableWorkerHost()
  const { cache, slot, save } = slotsOver(cachePath, writer === "this thread" ? undefined : writer === "a Worker" ? writesOnWorker : endable.host)
  await save("a")
  await save("b")
  const stale = slot("a")
  stale.load()
  const pins = rawAll<{ slot: string }>(cachePath, "select slot from page_root where owner <> ''")
  expect(pins.length).toBeGreaterThan(0)
  if (writer === "a Worker that ended") await endable.end()
  stale.discard("stale")
  await cache.close()
  const roots = rawAll<{ owner: string; slot: string }>(cachePath, "select owner, slot from page_root")
  expect(roots).toEqual([{ owner: "", slot: slot("b").identity }])

  let prepared = 0
  slot("a").save(2, async () => { prepared += 1; return "never" })
  slot("b").discard("closed")
  await Bun.sleep(2)
  expect(prepared).toBe(0)
  expect(rawAll<{ owner: string; slot: string }>(cachePath, "select owner, slot from page_root")).toEqual(roots)
})

test("a request retries only while it meets newly failed pages", async () => {
  let attempts = 0
  await expect(recoverProjectionPages(async () => {
    attempts += 1
    throw new ProjectionPageError("the same failed pages")
  })).rejects.toThrow(ProjectionPageError)
  expect(attempts).toBe(2)
})

test("a run without a build identity reuses only versioned folds", async () => {
  const { store, cachePath } = fixture()
  const run = processOver(store, cachePath, null)
  expect(foldCacheSlot(run.reader, KEY)).toBeUndefined()
  expect(foldCacheSlot(run.reader, KEY, 1)).toBeDefined()
  await savedPages(store, cachePath)
  expect((await run.open()).manifest()).toEqual({ saved: true })
})
