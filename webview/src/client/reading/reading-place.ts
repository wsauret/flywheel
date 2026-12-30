import { encodePlace, pruneStoredPlaces, readStoredPlace, takeReadingSlot, writeStoredPlace, type ReadingState, type ReadingStorage } from "./reading-state.js"

/** How many chats keep their place in each storage: the ones read last. */
const KEPT_CHATS = 100

/** Where the reader is in a chat, apart from the rows they opened. */
type ReadingPosition = Pick<ReadingState, "following" | "top" | "seenMessages">
/** The rows the reader opened and closed in a chat. */
type ReadingChoices = Required<Pick<ReadingState, "open" | "closed">>

/** The one authority on where the reader is in every chat, in this page and
 *  across pages. The transcript reports each change as it happens, and the
 *  change is stored before the call returns, because a page can end with no
 *  further event. A chat opens at the place this answers. Nothing here
 *  deletes a place on a read, and a storage that refuses or holds data that
 *  does not read leaves the page with what it holds itself. */
export interface ReadingPlaces {
  /** The chat of the place that a page of another client handed to this
   *  mount: a replacement's checkpoint, or an earlier release's slot. */
  readonly handedOver: string | undefined
  /** The chat this tab read last, on whichever page. */
  readonly lastRead: string | undefined
  /** A chat's place, or undefined for a chat never read. */
  of(sessionId: string): ReadingState | undefined
  /** The place a chat opens at. It counts the chat as the one this tab read
   *  last. The shared storage keeps what it holds, because the reader moved
   *  nowhere and another page can have stored a later move there. */
  open(sessionId: string): ReadingState | undefined
  /** A list selection requests the explanation only for the question it listed. */
  selectQuestion(sessionId: string, since: number | undefined): void
  /** Take that one request when its pane comes into view. */
  takeQuestion(sessionId: string): number | undefined
  /** Remember a displayed question with the reader's place. Return true on first display. */
  showQuestion(sessionId: string, toolUseId: string): boolean
  /** Keeps where the reader is now in a chat. An unchanged position writes nothing. */
  keep(sessionId: string, position: ReadingPosition): void
  /** Keeps the rows the reader opened and closed in a chat. */
  choose(sessionId: string, choices: ReadingChoices): void
}

export interface ReadingPlacesOptions {
  /** On a shared phone origin, the machine and project this client serves. */
  readonly scope?: (() => string) | undefined
  /** This tab's storage. It answers first, so two tabs on one chat keep
   *  their own places across a reload. */
  readonly tab: ReadingStorage | undefined
  /** The storage that outlives the tab, for a page that starts in a new one,
   *  such as the relaunched phone app. */
  readonly shared: ReadingStorage | undefined
  /** The place in the checkpoint this mount adopts, which wins over storage. */
  readonly adopted?: ReadingState | undefined
  readonly onDiagnostic?: ((message: string, detail: { readonly sessionId: string }) => void) | undefined
}

/** The page's own storages, without one that the browser refuses. */
export function browserReadingStorages(): Pick<ReadingPlacesOptions, "tab" | "shared"> {
  const admitted = (read: () => Storage): Storage | undefined => {
    try {
      return read()
    } catch {
      return undefined
    }
  }
  return { tab: admitted(() => sessionStorage), shared: admitted(() => localStorage) }
}

function samePosition(place: ReadingState, next: ReadingPosition): boolean {
  return place.following === next.following && place.seenMessages === next.seenMessages
    && place.top?.index === next.top?.index && place.top?.offset === next.top?.offset
}

const sameKeys = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((key, index) => key === right[index])

export function createReadingPlaces({ tab, shared, adopted, onDiagnostic, scope }: ReadingPlacesOptions): ReadingPlaces {
  const held = new Map<string, ReadingState>()
  let requested: { sessionId: string; since: number } | undefined
  const write = (place: ReadingState, storages = [tab, shared]): void => {
    held.set(place.sessionId, place)
    const text = encodePlace({ place, readAt: Date.now() })
    const current = scope?.()
    for (const storage of storages) writeStoredPlace(storage, place.sessionId, text, current)
  }
  const unreadable = (sessionId: string): void => onDiagnostic?.("a stored reading place does not read, so its chat opens without it", { sessionId })
  const of = (sessionId: string): ReadingState | undefined => {
    const cached = held.get(sessionId)
    if (cached) return cached
    const current = scope?.()
    const place = readStoredPlace(tab, sessionId, unreadable, current) ?? readStoredPlace(shared, sessionId, unreadable, current)
    if (place !== undefined) held.set(sessionId, place)
    return place
  }
  // An earlier phone slot does not identify its project.
  const slot = scope === undefined ? takeReadingSlot(tab) : undefined
  if (slot !== undefined) write(slot)
  if (adopted !== undefined) write(adopted)
  const lastRead = pruneStoredPlaces(tab, KEPT_CHATS, scope?.())
  pruneStoredPlaces(shared, KEPT_CHATS)
  return {
    handedOver: (adopted ?? slot)?.sessionId,
    lastRead,
    of,
    open(sessionId) {
      const place = of(sessionId)
      if (place !== undefined) write(place, [tab])
      return place
    },
    selectQuestion(sessionId, since) {
      requested = since === undefined ? undefined : { sessionId, since }
    },
    takeQuestion(sessionId) {
      if (requested?.sessionId !== sessionId) return undefined
      const { since } = requested
      requested = undefined
      return since
    },
    showQuestion(sessionId, toolUseId) {
      const place = of(sessionId) ?? { sessionId, following: true, open: [] }
      if (place.shownQuestion === toolUseId) return false
      write({ ...place, shownQuestion: toolUseId })
      return true
    },
    keep(sessionId, { following, top, seenMessages }) {
      const place = of(sessionId)
      if (place !== undefined && samePosition(place, { following, top, seenMessages })) return
      write({
        sessionId, following,
        ...(top === undefined ? {} : { top }),
        ...(seenMessages === undefined ? {} : { seenMessages }),
        ...(place?.shownQuestion === undefined ? {} : { shownQuestion: place.shownQuestion }),
        open: place?.open ?? [],
        ...(place?.closed === undefined ? {} : { closed: place.closed }),
      })
    },
    choose(sessionId, { open, closed }) {
      const place = of(sessionId) ?? { sessionId, following: true, open: [] }
      if (sameKeys(place.open, open) && sameKeys(place.closed ?? [], closed)) return
      const { closed: _replaced, ...rest } = place
      write({ ...rest, open, ...(closed.length === 0 ? {} : { closed }) })
    },
  }
}
