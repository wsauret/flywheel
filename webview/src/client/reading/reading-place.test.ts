import assert from "node:assert/strict"
import { test } from "node:test"

import { memoryStorage, refusingStorage } from "../../test-support/browser-storage-fixture.js"
import { createReadingPlaces } from "./reading-place.js"

const reading = (index: number, offset = 0) => ({ following: false, top: { index, offset }, seenMessages: 3 })

test("a place is stored before the change returns, and every later page opens at it", () => {
  const tab = memoryStorage()
  const shared = memoryStorage()
  createReadingPlaces({ tab, shared }).keep("chat-1", reading(40, -7))
  // The page ends here with no event. Each load below is another page.
  const expected = { sessionId: "chat-1", ...reading(40, -7), open: [] }
  for (let load = 0; load < 3; load += 1) assert.deepEqual(createReadingPlaces({ tab, shared }).open("chat-1"), expected, "a reload keeps the place it reads")
  const relaunched = createReadingPlaces({ tab: memoryStorage(), shared })
  assert.deepEqual(relaunched.open("chat-1"), expected, "a relaunched app starts with an empty tab")
  relaunched.keep("chat-1", { following: true })
  assert.deepEqual(createReadingPlaces({ tab: memoryStorage(), shared }).open("chat-1"), { sessionId: "chat-1", following: true, open: [] }, "the live end replaces the older place")
})

test("a first visit to the same id on another project or machine has no reading place", () => {
  const tab = memoryStorage()
  const shared = memoryStorage()
  const visit = (runtime: string, project: string) => createReadingPlaces({ tab, shared, scope: () => JSON.stringify([runtime, project]) })
  let placement = "earlier"
  const first = createReadingPlaces({ tab, shared, scope: () => JSON.stringify(["studio", placement]) })
  placement = "one"
  first.keep("same", reading(8))
  first.choose("same", { open: ["tool"], closed: ["fold"] })
  for (const other of [visit("studio", "two"), visit("laptop", "one")]) {
    assert.equal(other.open("same"), undefined)
    assert.equal(other.lastRead, undefined)
    other.keep("same", reading(20))
  }
  assert.deepEqual(visit("studio", "one").open("same"), { sessionId: "same", ...reading(8), open: ["tool"], closed: ["fold"] })
})

test("two tabs on one chat keep their own places, and a new page takes the newest", () => {
  const shared = memoryStorage()
  const [first, second] = [memoryStorage(), memoryStorage()]
  createReadingPlaces({ tab: first, shared }).keep("chat-1", reading(10))
  createReadingPlaces({ tab: second, shared }).keep("chat-1", reading(90))
  assert.equal(createReadingPlaces({ tab: first, shared }).of("chat-1")?.top?.index, 10)
  assert.equal(createReadingPlaces({ tab: second, shared }).of("chat-1")?.top?.index, 90)
  assert.equal(createReadingPlaces({ tab: memoryStorage(), shared }).of("chat-1")?.top?.index, 90)
  const kept = shared.values.get("flywheel.client.reading-place:chat-1")
  const reopened = createReadingPlaces({ tab: first, shared })
  assert.equal(reopened.open("chat-1")?.top?.index, 10)
  assert.equal(shared.values.get("flywheel.client.reading-place:chat-1"), kept, "a reader who only opens the chat moved nowhere")
  assert.equal(createReadingPlaces({ tab: memoryStorage(), shared }).open("chat-1")?.top?.index, 90)
  assert.equal(createReadingPlaces({ tab: first, shared }).lastRead, "chat-1")
})

test("a position and the opened rows change apart, and only a change writes", () => {
  const tab = memoryStorage()
  const shared = memoryStorage()
  const places = createReadingPlaces({ tab, shared })
  places.keep("chat-1", reading(4))
  places.choose("chat-1", { open: ["tool"], closed: ["fold"] })
  places.keep("chat-1", reading(5))
  assert.deepEqual(places.of("chat-1"), { sessionId: "chat-1", ...reading(5), open: ["tool"], closed: ["fold"] })
  const writes = tab.writes()
  places.keep("chat-1", reading(5))
  places.choose("chat-1", { open: ["tool"], closed: ["fold"] })
  assert.equal(tab.writes(), writes)
  assert.equal(shared.writes(), writes)
  places.choose("chat-1", { open: [], closed: [] })
  assert.deepEqual(places.of("chat-1"), { sessionId: "chat-1", ...reading(5), open: [] })
})

test("one change writes each storage once and reads no other chat, however many chats are kept", () => {
  const work = [2, 90].map((chats) => {
    const tab = memoryStorage()
    const shared = memoryStorage()
    const places = createReadingPlaces({ tab, shared })
    for (let chat = 0; chat < chats; chat += 1) places.keep(`chat-${chat}`, reading(chat))
    const before = [tab.writes(), shared.writes(), tab.reads(), shared.reads()]
    places.keep("chat-1", reading(500))
    return [tab.writes(), shared.writes(), tab.reads(), shared.reads()].map((count, index) => count - before[index]!)
  })
  assert.deepEqual(work, [[1, 1, 0, 0], [1, 1, 0, 0]])
})

test("a mount keeps the chats read last, and names the one this tab read last", (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: 1 })
  const tab = memoryStorage()
  const shared = memoryStorage()
  const places = createReadingPlaces({ tab, shared })
  assert.equal(places.lastRead, undefined)
  for (let chat = 0; chat < 130; chat += 1) {
    context.mock.timers.tick(1)
    places.keep(`chat-${chat}`, reading(chat))
  }
  context.mock.timers.tick(1)
  places.open("chat-3")
  const next = createReadingPlaces({ tab, shared })
  assert.equal(next.lastRead, "chat-3")
  assert.equal(next.handedOver, undefined)
  assert.equal(shared.values.size, 100)
  assert.equal(next.of("chat-3")?.top?.index, 3, "a chat that opened again counts as read")
  assert.equal(next.of("chat-29"), undefined)
  assert.equal(next.of("chat-129")?.top?.index, 129)
})

test("a checkpoint's place wins over storage, and an earlier release's slot is taken once", () => {
  const tab = memoryStorage()
  const shared = memoryStorage()
  createReadingPlaces({ tab, shared }).keep("chat-1", reading(2))
  const slot = { sessionId: "chat-1", following: false, top: { index: 6, offset: -3 }, open: ["other"], closed: ["closed"] }
  tab.setItem("flywheel.client.reading-state", JSON.stringify({ v: 1, ...slot }))
  const converted = createReadingPlaces({ tab, shared })
  assert.equal(converted.handedOver, "chat-1")
  assert.deepEqual(converted.open("chat-1"), slot)
  assert.deepEqual(createReadingPlaces({ tab: memoryStorage(), shared }).of("chat-1"), slot, "a new page finds the place handed over")
  assert.equal(tab.values.has("flywheel.client.reading-state"), false)
  const adopted = { sessionId: "chat-1", following: false, top: { index: 7, offset: -3 }, seenMessages: 5, open: [] }
  const replaced = createReadingPlaces({ tab, shared, adopted })
  assert.equal(replaced.handedOver, "chat-1")
  assert.deepEqual(replaced.of("chat-1"), adopted, "a replacement before the chat opens finds the place to hand on")
  assert.deepEqual(createReadingPlaces({ tab: memoryStorage(), shared }).of("chat-1"), adopted)
  const later = createReadingPlaces({ tab, shared })
  assert.equal(later.handedOver, undefined)
  assert.deepEqual(later.of("chat-1"), adopted)
})

test("a storage that refuses a write keeps no older place to win on a later page", () => {
  const full = (storage: ReturnType<typeof memoryStorage>) => ({ ...storage, get length() { return storage.length }, setItem: () => { throw new Error("full") } })
  for (const refused of ["tab", "shared"] as const) {
    const storages = { tab: memoryStorage(), shared: memoryStorage() }
    createReadingPlaces(storages).keep("chat-1", reading(10))
    createReadingPlaces({ ...storages, [refused]: full(storages[refused]) }).keep("chat-1", reading(90))
    assert.equal(createReadingPlaces(storages).of("chat-1")?.top?.index, 90)
    assert.equal(createReadingPlaces({ tab: memoryStorage(), shared: storages[refused] }).of("chat-1"), undefined, refused)
  }
})

test("a page without storage keeps every place itself, and data that does not read is reported and replaced", () => {
  for (const storage of [undefined, refusingStorage]) {
    const places = createReadingPlaces({ tab: storage, shared: storage })
    for (let chat = 0; chat < 11; chat += 1) places.keep(`chat-${chat}`, reading(chat))
    assert.equal(places.open("chat-0")?.top?.index, 0)
  }
  const shared = memoryStorage([["flywheel.client.reading-place:chat-1", "{"]])
  const reported: string[] = []
  const places = createReadingPlaces({ tab: memoryStorage(), shared, onDiagnostic: (_message, { sessionId }) => { reported.push(sessionId) } })
  assert.equal(places.open("chat-1"), undefined)
  assert.deepEqual(reported, ["chat-1"])
  places.keep("chat-1", reading(8))
  assert.equal(createReadingPlaces({ tab: undefined, shared }).of("chat-1")?.top?.index, 8)
})
