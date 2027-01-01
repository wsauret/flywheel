import type { TranscriptStore } from "../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { UNTITLED_SESSION_TITLE } from "../../../../../src/protocol/runtime/untitled-session.js"
import { describeFailure } from "../../format/failure-message.js"
import type { HoldOutcome } from "../../../../../src/protocol/client/session/held-session-details.js"
import type { UnusedSessions } from "../residents/unused-sessions.js"

/** How a notice ends when the pane had no other chat to open, so it shows
 *  the new chat. Nothing is created until the person sends a message. */
const NO_OTHER_CHAT = "and this project has no other session"

/** What a tap knows about its destination before the session's own row can
 *  say: the words the person tapped, and the session the link sat in. */
export interface SessionLink {
  /** The name of what the person tapped, until the session's own row names it. */
  readonly label?: string | undefined
  /** The session whose view the person opened this one from. Its own row can
   *  name another parent, because a forked chat shows its source's children. */
  readonly parentSessionId?: string | undefined
}

/** What the pane says about a move the person did not make. */
interface PaneNotice {
  readonly title: string
  readonly message: string
}

/** One move of the pane: what the tap knew, and whether the destination is
 *  the chat the runtime just created for the new chat. */
export interface SessionMove extends SessionLink {
  readonly created?: boolean
  /** True for the session that the address the page loaded on names. */
  readonly address?: true
  /** Why the pane moved when the person did not move it. */
  readonly notice?: PaneNotice
}

/** What the pane knows about the place the last move took it, beyond the
 *  selected session id that the session owns. Every move replaces it. */
export interface SessionDestination extends Pick<SessionLink, "label"> {
  /** The views that Back returns to one at a time, nearest first: the session
   *  the person opened this one from, the one that they opened that from, and
   *  so on. Absent when no place is known, and then a session's own parent
   *  stands in (ARCH-PROTOCOL-085). */
  readonly openedFrom?: readonly string[]
  /** True for the chat the runtime just created for the new chat: an empty
   *  root chat, so it shows and serves before its catalog row or detail. */
  readonly created?: true
  /** True while the pane waits for the detail of a session that it neither
   *  lists nor created, so it has nothing of that session to show yet. */
  readonly awaitsDetail?: true
  /** True while the pane waits on the session that the page's address
   *  names. An address can be old, so a session the runtime no longer has
   *  opens the default session instead of a pane that names nothing. */
  readonly address?: true
  /** Why the destination could not open, in words. */
  readonly failure?: string
  /** Why the pane moved here when the person did not move it, such as
   *  another client's delete of the session it showed. It shows until the
   *  person dismisses it or moves on. */
  readonly notice?: PaneNotice
}

export interface SessionNavigationDeps {
  /** Opens `next` in the pane now: the selection, its transcript, and its
   *  readers, which read whatever the page does not follow yet. It calls
   *  `moved` for the move. */
  readonly show: (next: string | undefined, open?: SessionMove) => void
  readonly selected: () => string | undefined
  /** The way back that the page's history entry records for `sessionId`. */
  readonly recorded?: ((sessionId: string) => readonly string[] | undefined) | undefined
  readonly isListed: (sessionId: string) => boolean
  readonly isHeld: (sessionId: string) => boolean
  readonly hold: (sessionId: string) => Promise<HoldOutcome>
  /** Creates a chat in the runtime and answers its id, or rejects with why not. */
  readonly createChat: () => Promise<string>
  readonly unused: Pick<UnusedSessions, "use" | "discarded" | "unclaimed">
  /** Hears of an address that the runtime says it does not have, before the pane leaves it. */
  readonly missing: (sessionId: string) => void
  /** Gives the page's history entry of `gone`, a discarded session, to `shown`. */
  readonly reuseEntry?: ((gone: string, shown: string) => void) | undefined
  readonly refreshCatalog: () => Promise<void>
  /** The shown session's transcript, whose first read can fail. */
  readonly transcript: () => (Pick<TranscriptStore, "status" | "unavailable"> & { readonly view: Pick<TranscriptStore["view"], "blocks"> }) | undefined
  /** The session the pane opens when the session it would show is gone,
   *  other than `gone`, or undefined when there is none. */
  readonly fallback: (gone: string) => string | undefined
  /** Present for a view that closes when its session is gone, so it never shows another one in its place. */
  readonly close?: (() => void) | undefined
  readonly emit: () => void
  readonly disposed: () => boolean
}

/** Where a tap takes the pane, and what the pane shows on the way.
 *
 *  Every move applies in the tap: the selection, the title, and the pane move
 *  first, and the content loads behind them. A destination that cannot show
 *  yet is an opening the pane draws as a loading screen, and an open that
 *  fails says why in that same pane, where the person is looking.
 *
 *  A new chat is one destination however it is reached: the New session control,
 *  a first message with no chat open, or a slash command with no chat open.
 *  One creation runs at a time, every way in joins it, and it settles into
 *  the pane whenever the pane is on the new chat when the runtime answers. */
export interface SessionNavigation {
  /** The place the last move took the pane. */
  readonly destination: SessionDestination
  /** The destination while the pane cannot show it: a new chat that the
   *  runtime is creating or could not create, a session whose detail is
   *  still being read or could not be read, or a session whose first
   *  transcript read failed. Undefined once it can show. It keeps its
   *  identity while it says the same thing. */
  readonly opening: SessionDestination | undefined
  /** Counts the moves, so a slow answer can tell that the person moved on. */
  readonly version: number
  /** Records a move to `next`. Every way a session opens passes here. */
  moved(next: string | undefined, open?: SessionMove): void
  /** Settles the opening of `next` with its hold, unless the person moved on
   *  after `version`. */
  settle(next: string, version: number, outcome: HoldOutcome): void
  select(next: string, link?: SessionLink): Promise<void>
  /** Moves the pane off `gone`, a deleted session: to the nearest view it was
   *  opened from, else to `parentSessionId`, its owner, while this page still
   *  has one of them, else to the fallback session, else to the new chat when
   *  the project has no other chat. A delete the person did not make here is
   *  `noticed`: the pane then says why it moved. A view with a `close` closes instead. */
  leave(gone: string, parentSessionId: string | undefined, noticed: boolean): void
  /** Takes `gone`, a session that the runtime says it no longer has, off every
   *  way back. A view that is only unlisted or unread stays: after a reload its
   *  row can arrive later. */
  forget(gone: string): void
  /** Clears the destination's notice. */
  dismissNotice(): void
  /** Moves the pane to the new chat now, and starts its creation or joins
   *  the one that runs. Answers the created chat's id, or rejects with why
   *  the runtime could not create it. */
  newChat(): Promise<string>
  /** `newChat` for a control. The pane stays on an unused session, which
   *  is the new chat already (PI-INTERACTION-012). It rejects only when the person has left the
   *  new chat, because otherwise its pane already says why it failed. */
  openNew(): Promise<void>
}

export function createSessionNavigation(deps: SessionNavigationDeps): SessionNavigation {
  let destination: SessionDestination = {}
  /** The session that `destination` is about. */
  let at: string | undefined
  let version = 0
  /** The sessions that `forget` named. A history entry written before a delete
   *  still records them. */
  const deleted = new Set<string>()
  /** The one creation that runs: the created chat's id, and the answer a
   *  control gets, which is the same for every tap that joins it. */
  let creation: { readonly created: Promise<string>; readonly opened: Promise<void> } | undefined

  /** The opening that says why the shown session's first transcript read
   *  failed, kept for as long as the destination and the failure hold. */
  let unread: { readonly destination: SessionDestination; readonly cause: TranscriptStore["unavailable"]; readonly opening: SessionDestination } | undefined

  /** The shown destination with why its transcript cannot show, or
   *  undefined. Only a read that left nothing on screen is a failed
   *  destination: a window already shown stays, and the next attach reads
   *  again. */
  function unreadable(): SessionDestination | undefined {
    const transcript = deps.transcript()
    if (transcript?.status !== "recovery-failed" || transcript.view.blocks.length > 0 || transcript.unavailable === undefined) return undefined
    const cause = transcript.unavailable
    if (unread?.destination !== destination || unread.cause !== cause) {
      unread = { destination, cause, opening: { ...destination, failure: `Flywheel could not read the transcript: ${describeFailure(cause.diagnostic)}` } }
    }
    return unread.opening
  }

  /** The views under `sessionId` where it lies on the shown session's way
   *  back or is the shown session, or undefined where it does not. */
  function under(sessionId: string): readonly string[] | undefined {
    const views = at === undefined ? [] : [at, ...destination.openedFrom ?? []]
    const index = views.indexOf(sessionId)
    return index < 0 ? undefined : views.slice(index + 1)
  }

  /** A destination's way back, past each deleted view. */
  function surviving(views: readonly string[] = []): Pick<SessionDestination, "openedFrom"> {
    const openedFrom = views.filter((id) => !deleted.has(id))
    return openedFrom.length === 0 ? {} : { openedFrom }
  }

  /** The way back of `next`, reached from the view of `from` when a link
   *  took the person there. A return to a view keeps that view's own way back.
   *  A session reached without a view has none. */
  function wayBack(next: string, from: string | undefined): readonly string[] {
    if (from === undefined) return deps.recorded?.(next) ?? under(next) ?? []
    return under(next) ?? [from, ...under(from) ?? []]
  }

  function opening(): SessionDestination | undefined {
    const selected = deps.selected()
    if (selected === undefined) return creation !== undefined || destination.failure !== undefined ? destination : undefined
    // A destination whose detail has arrived is open, whatever answered
    // it: the first read, a retry, or the refresh after a reconnect.
    const waiting = destination.awaitsDetail === true && !deps.isHeld(selected) ? destination : undefined
    return waiting?.failure === undefined ? unreadable() ?? waiting : waiting
  }

  /** True while the pane shows the new chat rather than a session. */
  const onNewChat = (): boolean => !deps.disposed() && deps.selected() === undefined

  async function create(): Promise<string> {
    let sessionId: string
    try {
      sessionId = await deps.createChat()
    } catch (cause) {
      creation = undefined
      if (onNewChat()) {
        destination = { label: UNTITLED_SESSION_TITLE, failure: `Flywheel could not start a new session: ${describeFailure(cause)}` }
        deps.emit()
      }
      throw cause
    }
    creation = undefined
    // The pane stays where a person who left the new chat went.
    if (onNewChat()) deps.show(sessionId, { label: UNTITLED_SESSION_TITLE, created: true })
    else if (!deps.disposed()) deps.unused.unclaimed(sessionId)
    void deps.refreshCatalog()
    return sessionId
  }

  /** Moves the pane to the new chat and answers the creation it waits on. */
  function start(): NonNullable<typeof creation> {
    let running = creation
    if (running === undefined) {
      const created = create()
      const opened = created.then(() => {}, (cause: unknown) => { if (!onNewChat()) throw cause })
      // A caller that wants only the id leaves this answer unread.
      opened.catch(() => {})
      running = { created, opened }
      creation = running
    }
    deps.show(undefined)
    deps.emit()
    return running
  }

  /** Moves the pane off `gone`, an address the runtime says it does not
   *  have, unless the person moved after `requested`. The session the pane
   *  opens instead is a catalog row, and on a cold load the detail can answer
   *  before the catalog does, so the move waits for the catalog's read and
   *  the pane shows the address opening until then. */
  async function leaveMissingAddress(gone: string, requested: number): Promise<void> {
    deps.missing(gone)
    if (deps.close) { deps.close(); return }
    await deps.refreshCatalog()
    if (requested !== version || deps.selected() !== gone) return
    const fallback = deps.fallback(gone)
    deps.show(fallback, { notice: { title: "Session not found", message: `Flywheel could not find that session, ${fallback === undefined ? NO_OTHER_CHAT : "so it opened another one"}.` } })
    deps.emit()
  }

  return {
    get destination() { return destination },
    get opening() { return opening() },
    get version() { return version },
    moved(next, open = {}) {
      version += 1
      const openedFrom = next === undefined ? [] : wayBack(next, open.parentSessionId)
      at = next
      const link: SessionDestination = {
        ...(open.label === undefined ? {} : { label: open.label }),
        ...surviving(openedFrom),
      }
      const noticed = open.notice === undefined ? {} : { notice: open.notice }
      if (next === undefined) destination = { ...(creation === undefined ? {} : { label: UNTITLED_SESSION_TITLE }), ...noticed }
      else if (open.created === true) destination = { ...link, created: true }
      else if (deps.isListed(next) || deps.isHeld(next)) destination = { ...link, ...noticed }
      else destination = { ...link, ...noticed, awaitsDetail: true, ...(open.address === true ? { address: true } : {}) }
    },
    settle(next, requested, outcome) {
      // A destination whose detail a newer read already delivered is open,
      // whatever this hold came to.
      if (requested !== version || deps.selected() !== next || destination.awaitsDetail !== true || outcome.kind === "held" || deps.isHeld(next)) return
      // Only the runtime's own answer that the session is gone moves the
      // pane off an address; a read that failed says so and can try again.
      if (destination.address === true && outcome.kind === "missing") {
        void leaveMissingAddress(next, requested)
        return
      }
      destination = { ...destination, failure: holdFailure(outcome) }
      deps.emit()
    },
    async select(next, link) {
      if (deps.disposed()) return
      const shown = deps.selected()
      // A row or a history entry can still name a session that this page left
      // unused. The pane stays, and the entry goes to what it shows.
      if (deps.unused.discarded(next)) {
        if (shown !== undefined) deps.reuseEntry?.(next, shown)
        deps.emit()
        return
      }
      if (next === shown && opening()?.failure === undefined) return
      deps.show(next, link)
      const requested = version
      // The hold joins the read the open started, so this waits on it without
      // reading twice.
      await deps.hold(next)
      if (requested === version) deps.emit()
    },
    leave(gone, parentSessionId, noticed) {
      if (deps.close) { deps.close(); return }
      const views = [...under(gone) ?? [], ...(parentSessionId === undefined ? [] : [parentSessionId])]
      const kept = views.find((id) => deps.isListed(id) || deps.isHeld(id))
      const next = kept ?? deps.fallback(gone)
      const where = next === undefined ? NO_OTHER_CHAT
        : kept === undefined ? "so Flywheel opened another session"
          : kept === parentSessionId ? "so Flywheel opened its parent" : "so Flywheel returned to where you opened it"
      // Only a child has a parent, and a person never calls a child a session.
      const [title, name] = parentSessionId === undefined ? ["Session deleted", "session"] : ["Agent deleted", "agent"]
      deps.show(next, noticed ? { notice: { title, message: `The ${name} you had open was deleted, ${where}.` } } : {})
      deps.emit()
    },
    forget(gone) {
      deleted.add(gone)
      if (!destination.openedFrom?.includes(gone)) return
      const { openedFrom, ...rest } = destination
      destination = { ...rest, ...surviving(openedFrom) }
    },
    dismissNotice() {
      const { notice: _dismissed, ...rest } = destination
      destination = rest
      deps.emit()
    },
    newChat: () => start().created,
    async openNew() {
      const shown = deps.selected()
      if (shown === undefined || deps.unused.use(shown) !== "unused") await start().opened
    },
  }
}

/** The words a destination shows under its name when it could not be opened. It can be a session or an agent. */
function holdFailure(outcome: Exclude<HoldOutcome, { readonly kind: "held" }>): string {
  switch (outcome.kind) {
    case "missing": return "Flywheel could not find it."
    case "failed": return `Flywheel could not open it: ${describeFailure(outcome.cause)}`
    case "released": return "Flywheel stopped loading it. Try again."
  }
}
