import { Schema } from "effect"

/** The reader's place in one chat, and the forms a browser stores it in.
 *
 *  A page can end at any moment and run no code at all: iOS ends a page that
 *  is on screen, and a relaunched app starts a new one. So a place is stored
 *  each time it changes (`reading-place.ts`), and the next page opens the
 *  chat there (PI-REMOTE-008). A place says whether the reader was following
 *  the live tail, the top visible row by the absolute index of its first
 *  block with how far its top sat from the transcript's top edge, how many
 *  messages the reader had seen, and the rows and files the reader had opened
 *  or closed. The index names the place, not a block's identity, because the
 *  next page starts with no block: a number alone asks the runtime for the
 *  window around it, and says on which side of a loaded window the place
 *  lies (ARCH-PROTOCOL-054).
 *
 *  A restore runs in one order: reopen the saved rows before they render,
 *  wait for the fonts, read until the saved index is resident, then scroll
 *  the row that holds it back to its offset instantly. A smooth scroll or a
 *  scroll before the fonts land measures a layout that is still moving, and
 *  the transcript's own tail pin would fight it (POC 4). */

export const ReadingStateSchema = Schema.Struct({
  sessionId: Schema.NonEmptyString,
  /** The reader was following the live tail; the next page follows it too. */
  following: Schema.Boolean,
  /** The absolute index of the top visible row's first block, and how far
   *  the row's top sat below (positive) or above (negative) the transcript's
   *  top edge. */
  top: Schema.optional(Schema.Struct({
    index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)),
    offset: Schema.Number.check(Schema.isFinite()),
  })),
  /** How many messages the reader had seen, so a return counts only later
   *  ones as new. A reader who follows the tail has seen them all, so that
   *  place leaves it out. */
  seenMessages: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))),
  /** The last question displayed with this place. A place without it has shown none. */
  shownQuestion: Schema.optional(Schema.String),
  /** The disclosure keys the reader had opened in the session. */
  open: Schema.Array(Schema.String),
  /** The disclosure keys the reader had closed, which hold against a row that
   *  would arrive open. A place with no close leaves it out. */
  closed: Schema.optional(Schema.Array(Schema.String)),
})
export type ReadingState = typeof ReadingStateSchema.Type

/** What the places need of a browser storage. */
export type ReadingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">

/** One chat's place in a storage, with when a page last read the chat. */
export interface StoredPlace {
  readonly place: ReadingState
  readonly readAt: number
}

const PLACE_KEY = "flywheel.client.reading-place:"
const placeKey = (sessionId: string, scope?: string) => PLACE_KEY + (scope === undefined ? sessionId : JSON.stringify([scope, sessionId]))
const VERSION = 1

const decodePlace = Schema.decodeUnknownSync(ReadingStateSchema)
const versioned = (value: unknown): object | undefined =>
  typeof value === "object" && value !== null && "v" in value && value.v === VERSION ? value : undefined

/** Reads one stored text, or undefined for one that does not read as a place. */
function readText(text: string): StoredPlace | undefined {
  try {
    const value = versioned(JSON.parse(text))
    if (value === undefined || !("readAt" in value) || typeof value.readAt !== "number") return undefined
    return { place: decodePlace(value), readAt: value.readAt }
  } catch {
    return undefined
  }
}

/** A chat's stored place. A storage that refuses holds none, and `unreadable`
 *  hears of a value that does not read, which stays until the chat's next
 *  place replaces it. */
export function readStoredPlace(storage: ReadingStorage | undefined, sessionId: string, unreadable: (sessionId: string) => void, scope?: string): ReadingState | undefined {
  let text: string | null = null
  try {
    text = storage?.getItem(placeKey(sessionId, scope)) ?? null
  } catch {
    // Blocked storage: the chat opens as one that was never read.
  }
  if (text === null) return undefined
  const stored = readText(text)
  if (stored === undefined) unreadable(sessionId)
  return stored?.place
}

/** The text of a place, for each storage that keeps it. */
export function encodePlace(stored: StoredPlace): string {
  return JSON.stringify({ v: VERSION, readAt: stored.readAt, ...stored.place })
}

/** Stores a chat's place. A storage that refuses it keeps no place of the
 *  chat, because an older one would win over the newer one that the other
 *  storage took. This page still holds the place. */
export function writeStoredPlace(storage: ReadingStorage | undefined, sessionId: string, text: string, scope?: string): void {
  const key = placeKey(sessionId, scope)
  try {
    storage?.setItem(key, text)
  } catch {
    try {
      storage?.removeItem(key)
    } catch {
      // Blocked storage answers no read either.
    }
  }
}

/** Keeps the `limit` most recently read chats of a storage, and answers the
 *  latest in this scope. A value that does not read counts as the oldest. */
export function pruneStoredPlaces(storage: ReadingStorage | undefined, limit: number, scope?: string): string | undefined {
  try {
    if (storage === undefined) return undefined
    const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index) ?? "").filter((key) => key.startsWith(PLACE_KEY))
    const chats = keys.map((key) => ({ key, stored: readText(storage.getItem(key) ?? "") }))
      .toSorted((left, right) => (right.stored?.readAt ?? 0) - (left.stored?.readAt ?? 0))
    for (const { key } of chats.slice(limit)) storage.removeItem(key)
    return chats.slice(0, limit).find(({ key, stored }) => stored && key === placeKey(stored.place.sessionId, scope))?.stored?.place.sessionId
  } catch {
    // Blocked storage keeps nothing to bound.
    return undefined
  }
}

const SLOT_KEY = "flywheel.client.reading-state"

/** Takes the one place that an earlier release left in this tab's storage as
 *  its page went away, and removes it. A slot that does not read is dropped,
 *  as that release dropped it.
 *  Compatibility: last written by v0.1.7. */
export function takeReadingSlot(storage: ReadingStorage | undefined): ReadingState | undefined {
  try {
    const text = storage?.getItem(SLOT_KEY) ?? null
    if (text === null) return undefined
    storage?.removeItem(SLOT_KEY)
    const value = versioned(JSON.parse(text))
    return value === undefined ? undefined : decodePlace(value)
  } catch {
    return undefined
  }
}

/** The scroll position that puts the saved row's top back at its saved
 *  offset from the transcript's top edge, from where the row is now. */
export function restoredScrollTop(input: { readonly scrollTop: number; readonly rowTop: number; readonly viewportTop: number; readonly offset: number }): number {
  return input.scrollTop + (input.rowTop - input.viewportTop) - input.offset
}
