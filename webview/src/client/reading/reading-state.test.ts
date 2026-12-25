import { describe, expect, test } from "bun:test"

import { memoryStorage, refusingStorage } from "../../test-support/browser-storage-fixture.js"
import { encodePlace, pruneStoredPlaces, readStoredPlace, restoredScrollTop, takeReadingSlot, writeStoredPlace, type ReadingState } from "./reading-state.js"

/** The stored forms of a reader's place: one value per chat, under a
 *  version, that a read never removes. */

const place: ReadingState = { sessionId: "chat-1", following: false, top: { index: 28, offset: -12 }, seenMessages: 9, open: ["tool-30", "tool-31#diff:path:src/a.ts"], closed: ["turnFold:text:answer"] }
const PLACE_KEY = "flywheel.client.reading-place:chat-1"
const SLOT_KEY = "flywheel.client.reading-state"

describe("a chat's stored place", () => {
  test("is read back under its version, any number of times", () => {
    const storage = memoryStorage()
    writeStoredPlace(storage, "chat-1", encodePlace({ place, readAt: 5 }))
    expect(JSON.parse(storage.values.get(PLACE_KEY)!)).toEqual({ v: 1, readAt: 5, ...place })
    const unreadable: string[] = []
    expect(readStoredPlace(storage, "chat-1", (id) => { unreadable.push(id) })).toEqual(place)
    expect(readStoredPlace(storage, "chat-1", (id) => { unreadable.push(id) })).toEqual(place)
    expect(readStoredPlace(storage, "chat-2", (id) => { unreadable.push(id) })).toBeUndefined()
    expect(unreadable).toEqual([])
  })

  test("of another version, or one that does not read, is reported, kept, and answers nothing", () => {
    for (const stored of [JSON.stringify({ v: 2, readAt: 5, ...place }), JSON.stringify({ v: 1, ...place }), JSON.stringify({ v: 1, readAt: 5, ...place, closed: "fold" }), JSON.stringify({ v: 1, readAt: 5, ...place, seenMessages: -1 }), JSON.stringify({ v: 1, readAt: 5, ...place, top: { index: -1, offset: 0 } }), "{", "null"]) {
      const storage = memoryStorage([[PLACE_KEY, stored]])
      const unreadable: string[] = []
      expect(readStoredPlace(storage, "chat-1", (id) => { unreadable.push(id) })).toBeUndefined()
      expect(unreadable).toEqual(["chat-1"])
      expect(storage.values.get(PLACE_KEY)).toBe(stored)
    }
  })

  test("stays within the bound of the chats read last, and data that does not read goes first", () => {
    const storage = memoryStorage([["other", "kept"], [`${PLACE_KEY}-broken`, "{"]])
    for (const [index, readAt] of [30, 10, 20].entries()) writeStoredPlace(storage, `chat-${index}`, encodePlace({ place: { sessionId: `chat-${index}`, following: true, open: [] }, readAt }))
    expect(pruneStoredPlaces(storage, 2)).toBe("chat-0")
    expect([...storage.values.keys()].toSorted()).toEqual(["flywheel.client.reading-place:chat-0", "flywheel.client.reading-place:chat-2", "other"])
    expect(pruneStoredPlaces(memoryStorage(), 2)).toBeUndefined()
  })
})

describe("the slot of an earlier release", () => {
  // v0.1.7 wrote one place per tab, with no count of the messages seen.
  const { seenMessages: _absent, ...earlier } = place

  test("is taken once", () => {
    const storage = memoryStorage([[SLOT_KEY, JSON.stringify({ v: 1, ...earlier })]])
    expect(takeReadingSlot(storage)).toEqual(earlier)
    expect(takeReadingSlot(storage)).toBeUndefined()
    expect(storage.values.size).toBe(0)
  })

  test("is dropped when it does not read", () => {
    for (const stored of [JSON.stringify({ v: 2, ...earlier }), JSON.stringify({ v: 1, ...earlier, open: "tool-30" }), JSON.stringify({ v: 1, following: false, open: [] }), "{", "null"]) {
      const storage = memoryStorage([[SLOT_KEY, stored]])
      expect(takeReadingSlot(storage)).toBeUndefined()
      expect(storage.values.size).toBe(0)
    }
  })
})

test("a storage that refuses is the same as an empty one", () => {
  for (const storage of [refusingStorage, undefined]) {
    expect(readStoredPlace(storage, "chat-1", () => { throw new Error("nothing was stored") })).toBeUndefined()
    expect(takeReadingSlot(storage)).toBeUndefined()
    expect(pruneStoredPlaces(storage, 2)).toBeUndefined()
    expect(() => writeStoredPlace(storage, "chat-1", "{}")).not.toThrow()
  }
})

describe("the restore scroll", () => {
  test("puts the saved row's top back at its saved offset from the transcript's top", () => {
    // The row is 400 px below the transcript's top edge now; it sat 12 px
    // above it when the page was left.
    expect(restoredScrollTop({ scrollTop: 1000, rowTop: 520, viewportTop: 120, offset: -12 })).toBe(1412)
    expect(restoredScrollTop({ scrollTop: 0, rowTop: 120, viewportTop: 120, offset: 0 })).toBe(0)
  })
})
