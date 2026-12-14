import { Key } from "@solid-primitives/keyed"
import { createComputed, createEffect, createMemo, createSelector, createSignal, For, on, onCleanup, Show, untrack } from "solid-js"

import type { SessionCatalogError } from "../../../../src/protocol/runtime/app-service-types.js"
import type { NeedsYou } from "../../../../src/protocol/client/session/needs-you.js"
import type { StoppedChat } from "../../../../src/protocol/session/unread-protocol-types.js"
import type { ListedTurns } from "../../../../src/protocol/client/session/session-list-groups.js"
import { contentResults, createContentSearch, type ContentAnswer } from "../../../../src/protocol/client/session/chat-content-search.js"
import { snippetParts } from "../../../../src/protocol/transcript/search-snippet.js"
import { sessionTitleMatcher } from "../../../../src/protocol/client/session/session-title-match.js"
import type { ChatSearchRequest, ChatSearchResult, FoundChat } from "../../../../src/protocol/transcript/transcript-protocol-types.js"
import { formatTimeAgo } from "../../client/format/format-time.js"
import type { SessionSummary } from "../../client/session/view-state.js"
import type { SessionPlaces } from "../../client/session/residents/session-holds.js"
import { OpenPlaces, PreviewRow } from "./preview/session-preview.js"
import { Icon, ICONS } from "../controls/icons.js"
import { rowReveal, rowSettlesOpen, rowSwipeOwns } from "./row-swipe.js"
import { swipeAbandoned, swipeRecognized } from "../screens/screen-swipe.js"
import { layoutSessionRows, type SessionRow as Row } from "./session-rows.js"
import "../../styles/session-list.css"

/** The session list, as the rail, the phone's own screen, and the sessions
 *  sheet all draw it. One row shape everywhere, so a chat looks the same
 *  whichever surface a person finds it in: the live dot,
 *  the short title with the longer description under it, what needs them, the
 *  lines it changed, and how long ago it moved.
 *
 *  A row is a face over a tray. The face carries everything a person reads;
 *  the tray behind it holds the row's actions. A pointer that can hover sees
 *  the tray laid over the row's end on hover, as before. A finger slides the
 *  face aside to reveal it, the way a mail row opens, and one row is open at a
 *  time: the next touch anywhere else closes it. */

export interface SessionListActions {
  readonly places?: SessionPlaces | undefined
  readonly onSelect: (sessionId: string) => void
  readonly onCopy?: (sessionId: string) => void
  readonly onClose?: (sessionId: string) => void
  readonly onDelete?: (sessionId: string) => void
  readonly onRename?: (sessionId: string) => void
  readonly onMarkRead?: (sessionId: string) => void
  readonly onMarkUnread?: (sessionId: string) => void
  /** True while an action on the session runs, such as Close or Delete. */
  readonly working: (sessionId: string) => boolean
  /** The chats whose messages match a search; without it the list searches titles only. `signal` aborts once a
   *  later query replaces the search. */
  readonly searchChats?: (request: ChatSearchRequest, signal: AbortSignal) => Promise<ChatSearchResult>
  /** Opens a chat that the search found by its messages, landed on the best matching entry. */
  readonly onOpenAt?: (sessionId: string, entryId: string) => void
  /** Reports a failed search of the messages. */
  readonly onSearchFailed?: (cause: unknown) => void
}

/** The one row whose tray is showing, and by how much. `dragging` while a
 *  finger holds it, so the face follows without easing. */
interface Tray {
  readonly id: string
  readonly reveal: number
  readonly dragging: boolean
}

const NEED_TITLES = {
  question: "A question waits for your answer",
  stopped: "The chat stopped and waits for you",
  error: "The session reports an error",
} as const

/** What a stop on an error says in the row's description line. */
const ENDING_WORDS = {
  local_persistence_error: "Stopped: the chat could not be saved",
  context_overflow: "Stopped: the conversation is too long for the model",
  output_overflow: "Stopped: the answer was too long for the model",
  api_error: "Stopped: the provider returned an error",
  model_unavailable: "Stopped: the model is not available",
  transient_disconnect: "Stopped: the connection to the provider dropped",
  stream_stalled: "Stopped: the provider stopped answering",
  api_overloaded: "Stopped: the provider is overloaded",
} as const satisfies { readonly [Kind in Extract<StoppedChat["ending"], { kind: "failed" }>["failure"]]: string }

function stoppedOnError(stopped: StoppedChat): boolean {
  return stopped.ending.kind !== "completed"
}

/** The description line of a stopped row: the first line of the final
 *  message, or what the error was. */
function stopLine(stopped: StoppedChat): string | undefined {
  const ending = stopped.ending
  if (ending.kind === "failed") return ENDING_WORDS[ending.failure]
  if (ending.kind === "refused") return "Stopped: the provider refused the conversation"
  return stopped.firstLine
}

export function SessionList(props: {
  readonly sessions: readonly SessionSummary[]
  readonly errors: readonly SessionCatalogError[]
  readonly selected: string | undefined
  /** False while the phone's list is behind its chat screen. */
  readonly shown?: boolean
  /** Highlighted row for keyboard navigation, by index into the visible rows. */
  readonly active?: number
  readonly onActive?: (index: number) => void
  /** Group headings for the long-form list. */
  readonly grouped?: boolean
  readonly filter?: string
  /** The chats that need the person and the chats with unread messages. */
  readonly needsYou: NeedsYou
  /** The latest turn time of each chat, which orders Working and Recent. */
  readonly turns: ListedTurns
  readonly actions: SessionListActions
  /** The pause in typing before the messages are searched; the shared default when absent. */
  readonly contentSearchDelayMs?: number
}) {
  const rows = createMemo((previous: readonly Row[]) => {
    const query = props.filter?.trim() ?? ""
    const matches = sessionTitleMatcher(query)
    const visible = query.length === 0 ? props.sessions : props.sessions.filter((session) => matches([session.title, session.subtitle, session.id]))
    return layoutSessionRows(visible, props.needsYou, props.turns, props.grouped === true, previous)
  }, [])

  // A keyed move inserts a row's node again, and a browser drops the focus
  // of a node it moves, such as a row's Rename button when a read patch
  // moves the row to Recent. So the control that held the focus before a
  // layout is focused again after it, without a scroll (PI-INTERACTION-062).
  // The computation runs before the list's nodes move and the effect after.
  let listRoot: HTMLElement | undefined
  let focusedBefore: HTMLElement | undefined
  createComputed(on(rows, () => { focusedBefore = listRoot?.querySelector<HTMLElement>(":focus") ?? undefined }))
  createEffect(on(rows, () => {
    const control = focusedBefore
    focusedBefore = undefined
    if (control?.isConnected && control.ownerDocument.activeElement !== control) control.focus({ preventScroll: true })
  }))

  // Title matches show at once; chats found by what was said in them come
  // after a pause in typing and go below every title match, so an answer
  // never moves a row above the reader (PI-INTERACTION-178).
  const [contentAnswer, setContentAnswer] = createSignal<ContentAnswer | undefined>()
  const contentSearch = createContentSearch({
    search: (request, signal) => props.actions.searchChats?.(request, signal) ?? Promise.resolve({ chats: [] }),
    publish: setContentAnswer,
    fail: (cause) => props.actions.onSearchFailed?.(cause),
    ...(props.contentSearchDelayMs === undefined ? {} : { delayMs: props.contentSearchDelayMs }),
  })
  onCleanup(contentSearch.dispose)
  // A list that comes into view brings the message index current, so the first search does not wait for it.
  createEffect(() => {
    if (props.shown === false || props.actions.searchChats === undefined) return
    untrack(contentSearch.prepare)
  })
  createEffect(() => {
    const query = props.filter ?? ""
    if (props.actions.searchChats === undefined) return
    contentSearch.update(query, untrack(() => rows().map((row) => row.session.id)))
  })
  const content = createMemo(() => contentResults(contentAnswer(), props.filter ?? "", new Set(rows().map((row) => row.session.id))))
  const found = createMemo(() => {
    const listed = new Map(props.sessions.map((session) => [session.id, session]))
    return content().chats.flatMap((chat) => {
      const session = listed.get(chat.sessionId)
      return session ? [{ chat, session }] : []
    })
  })
  const searchingMessages = () => props.actions.searchChats !== undefined && content().searching

  // One clock for every age label. Only the labels read it, so a tick
  // changes the text of a label whose age changed and nothing else. Past
  // the first minute an age counts whole minutes, so a tick every 10
  // seconds keeps a label at most 10 seconds late.
  const [now, setNow] = createSignal(Date.now())
  const clock = setInterval(() => setNow(Date.now()), 10_000)
  onCleanup(() => clearInterval(clock))

  const [tray, setTray] = createSignal<Tray | undefined>(undefined)
  const [preview, setPreview] = createSignal<string>()
  const previewing = createSelector(preview)
  const togglePreview = (id: string) => {
    setTray(undefined)
    setPreview((previous) => previous === id ? undefined : id)
  }
  let revealedSelected = false
  const revealSelected = (row: HTMLElement) => {
    if (revealedSelected) return
    revealedSelected = true
    row.scrollIntoView({ block: "nearest", behavior: "instant" })
  }
  const revealOf = (id: string): number => (tray()?.id === id ? tray()?.reveal ?? 0 : 0)
  const draggingOf = (id: string): boolean => tray()?.id === id && tray()?.dragging === true

  // Every action closes the tray it was chosen from, and choosing an open
  // row's face closes the tray instead of opening the chat: the tap that
  // dismisses is not also a tap that navigates.
  const settled = (run: ((sessionId: string) => void) | undefined) =>
    run === undefined ? undefined : (sessionId: string) => { setTray(undefined); run(sessionId) }
  const actions = createMemo((): SessionListActions => {
    const copy = settled(props.actions.onCopy)
    const close = settled(props.actions.onClose)
    const remove = settled(props.actions.onDelete)
    const rename = settled(props.actions.onRename)
    const markRead = settled(props.actions.onMarkRead)
    const markUnread = settled(props.actions.onMarkUnread)
    return {
      onSelect: (sessionId) => {
        if (tray()?.id === sessionId) { setTray(undefined); return }
        props.actions.onSelect(sessionId)
      },
      working: props.actions.working,
      ...(copy === undefined ? {} : { onCopy: copy }),
      ...(close === undefined ? {} : { onClose: close }),
      ...(remove === undefined ? {} : { onDelete: remove }),
      ...(rename === undefined ? {} : { onRename: rename }),
      ...(markRead === undefined ? {} : { onMarkRead: markRead }),
      ...(markUnread === undefined ? {} : { onMarkUnread: markUnread }),
    }
  })

  return (
    <div class="session-list" ref={(root) => { listRoot = root; onCleanup(bindRowSwipe(root, tray, setTray)) }}>
      <Show when={props.actions.places}>{(places) => (
        <OpenPlaces places={places()} sessions={props.sessions} filter={props.filter} select={props.actions.onSelect} />
      )}</Show>
      {/* While the times are read, Working and Recent wait, so the list is not empty. */}
      <Show when={rows().length === 0 && found().length === 0 && props.errors.length === 0}>
        <div class="session-list-empty">{searchingMessages() ? "Searching messages..." : (props.filter?.trim().length ?? 0) > 0 ? "No chats match." : "No chats yet."}</div>
      </Show>
      {/* Keyed by the session's id, not by row reference: a row object is
          minted whenever the tree is laid out again, and a reference-keyed
          list would rebuild every row's markup for a change to one of them. */}
      <Key each={rows()} by={(row) => row.session.id}>
        {(row, index) => (
          <>
            <Show when={row().heading}>{(label) => <div class="session-group-label">{label()}</div>}</Show>
            <PreviewRow session={row().session} expanded={previewing(row().session.id)} shown={props.shown !== false} toggle={togglePreview} select={props.actions.onSelect}>
              <SessionRow
                row={row()}
                selected={row().session.id === props.selected}
                shown={props.shown !== false}
                revealSelected={revealSelected}
                active={props.active === index()}
                reveal={revealOf(row().session.id)}
                dragging={draggingOf(row().session.id)}
                onActive={() => props.onActive?.(index())}
                actions={actions()}
                now={now}
              />
            </PreviewRow>
          </>
        )}
      </Key>
      <Show when={found().length > 0}>
        <div class="session-group-label">In messages</div>
      </Show>
      <Key each={found()} by={(entry) => entry.chat.sessionId}>
        {(entry) => (
          <PreviewRow session={entry().session} expanded={previewing(entry().session.id)} shown={props.shown !== false} toggle={togglePreview} select={props.actions.onSelect}>
            <FoundRow
              chat={entry().chat}
              session={entry().session}
              selected={entry().session.id === props.selected}
              onOpen={() => props.actions.onOpenAt?.(entry().chat.sessionId, entry().chat.entryId)}
              now={now}
            />
          </PreviewRow>
        )}
      </Key>
      <Show when={props.errors.length > 0}>
        <div class="session-group-label">Unreadable</div>
        <Key each={props.errors} by="sessionId">
          {(error) => (
            <div
              class="session-row session-row-unreadable"
              data-session={error().sessionId}
              classList={{ dragging: draggingOf(error().sessionId), revealed: revealOf(error().sessionId) > 0 }}
              style={{ "--session-reveal": `${revealOf(error().sessionId)}px` }}
            >
              <div class="session-row-body">
                <span class="session-lead"><span class="session-dot" /></span>
                <span class="session-title">{error().sessionId}</span>
              </div>
              <span class="session-row-actions">
                <Show when={actions().onCopy}>
                  <button class="row-action" title="Copy session ID" aria-label={`Copy session ID for ${error().sessionId}`} onClick={() => actions().onCopy?.(error().sessionId)}>
                    <Icon path={ICONS.copy} size={13} />
                    <span class="row-action-label">Copy ID</span>
                  </button>
                </Show>
                <Show when={actions().onDelete}>
                  <button class="row-action danger-action" title="Delete permanently" aria-label={`Delete ${error().sessionId}`} aria-busy={actions().working(error().sessionId) || undefined} onClick={() => actions().onDelete?.(error().sessionId)}>
                    <Icon path={ICONS.trash} size={13} />
                    <span class="row-action-label">Delete</span>
                  </button>
                </Show>
              </span>
            </div>
          )}
        </Key>
      </Show>
    </div>
  )
}

function SessionRow(props: {
  readonly row: Row
  readonly selected: boolean
  readonly shown: boolean
  readonly revealSelected: (row: HTMLElement) => void
  readonly active: boolean
  readonly reveal: number
  readonly dragging: boolean
  readonly onActive: () => void
  readonly actions: SessionListActions
  /** The list's clock, which only the age label reads. */
  readonly now: () => number
}) {
  const session = () => props.row.session
  const diff = () => session().diffStats
  const hasDiff = () => { const stats = diff(); return stats !== undefined && (stats.added > 0 || stats.removed > 0 || stats.modified > 0) }
  const stopped = () => props.row.stopped
  const description = () => { const stop = stopped(); return (stop === undefined ? undefined : stopLine(stop)) ?? session().subtitle }
  const when = () => new Date(props.row.lastActiveAt).toISOString()
  const errored = () => { const stop = stopped(); return props.row.need === "error" || (stop !== undefined && stoppedOnError(stop)) }
  // Mark read clears what the row marks; Mark unread brings a read chat
  // back. A question is answered, not read.
  const mark = (): "read" | "unread" | undefined => {
    if (props.row.need === "stopped" || props.row.unread) return props.actions.onMarkRead ? "read" : undefined
    return session().kind === "chat" && props.row.need !== "question" && props.actions.onMarkUnread ? "unread" : undefined
  }
  let element: HTMLDivElement | undefined
  createEffect(() => {
    const row = element
    if (props.selected && props.shown && row) untrack(() => props.revealSelected(row))
  })
  return (
    <div
      class="session-row"
      ref={(el) => { element = el }}
      role="option"
      aria-selected={props.selected}
      aria-busy={props.actions.working(session().id) || undefined}
      data-active={props.active}
      data-session={session().id}
      classList={{ dragging: props.dragging, revealed: props.reveal > 0 }}
      style={{ "--session-reveal": `${props.reveal}px` }}
      onMouseEnter={props.onActive}
      onClick={() => props.actions.onSelect(session().id)}
    >
      <div class="session-row-body">
        <span class="session-lead">
          <span class="session-dot" classList={{ open: session().active, live: session().working, waiting: session().awaitingAnswer === true }} />
        </span>
        <span class="session-title">
          {session().title}
        </span>
        <span class="session-when">{formatTimeAgo(when(), props.now())}</span>
        <Show when={description()}>{(line) => <span class="session-subtitle">{line()}</span>}</Show>
        <span class="session-meta" aria-busy={session().totalsLoading || undefined}>
          <Show when={session().totalsLoading}><span class="session-totals-loading">totals loading</span></Show>
          <Show when={props.row.need}>
            {(need) => <span class="session-badge" classList={{ waiting: need() === "question", stopped: need() === "stopped" && !errored(), error: errored() }} title={errored() && need() === "stopped" ? "The chat stopped on an error" : NEED_TITLES[need()]}>{errored() ? "error" : need()}</span>}
          </Show>
          {/* A working row always holds the slot of its unread mark, so the
              mark coming and going never changes the row's height. */}
          <Show when={session().working || props.row.unread}>
            <span class="session-badge unread" classList={{ hidden: !props.row.unread }} aria-hidden={!props.row.unread || undefined} title={props.row.unread ? "New messages you have not read" : undefined}>unread</span>
          </Show>
          <Show when={hasDiff()}>
            <span class="session-diff" title="Lines added, changed, and removed this session">
              <Show when={(diff()?.added ?? 0) > 0}><span class="session-diff-add">+{diff()?.added}</span></Show>
              <Show when={(diff()?.modified ?? 0) > 0}><span class="session-diff-mod">~{diff()?.modified}</span></Show>
              <Show when={(diff()?.removed ?? 0) > 0}><span class="session-diff-del">-{diff()?.removed}</span></Show>
            </span>
          </Show>
        </span>
      </div>
      <span class="session-row-actions">
        {/* One button for both marks: a read patch changes its words and
            keeps the node, so a focused button keeps its focus. */}
        <Show when={mark() !== undefined}>
          <button
            class="row-action"
            title={mark() === "read" ? "Mark read" : "Mark unread"}
            aria-label={`Mark ${session().title} ${mark() ?? ""}`}
            onClick={(event) => {
              event.stopPropagation()
              if (mark() === "read") props.actions.onMarkRead?.(session().id)
              else props.actions.onMarkUnread?.(session().id)
            }}
          >
            <Icon path={mark() === "read" ? ICONS.check : ICONS.unread} size={13} />
            <span class="row-action-label">{mark() === "read" ? "Read" : "Unread"}</span>
          </button>
        </Show>
        <Show when={props.actions.onCopy}>
          <button class="row-action" title="Copy session ID" aria-label={`Copy session ID for ${session().title}`} onClick={(event) => { event.stopPropagation(); props.actions.onCopy?.(session().id) }}>
            <Icon path={ICONS.copy} size={13} />
            <span class="row-action-label">Copy ID</span>
          </button>
        </Show>
        <Show when={props.actions.onRename}>
          <button class="row-action" title="Rename" aria-label={`Rename ${session().title}`} onClick={(event) => { event.stopPropagation(); props.actions.onRename?.(session().id) }}>
            <Icon path={ICONS.pencil} size={13} />
            <span class="row-action-label">Rename</span>
          </button>
        </Show>
        <Show when={session().active && props.actions.onClose}>
          <button class="row-action" title="Close chat" aria-label={`Close chat ${session().title}`} onClick={(event) => { event.stopPropagation(); props.actions.onClose?.(session().id) }}>
            <Icon path={ICONS.close} size={13} />
            <span class="row-action-label">Close</span>
          </button>
        </Show>
        <Show when={props.actions.onDelete}>
          <button class="row-action danger-action" title="Delete permanently" aria-label={`Delete ${session().title}`} onClick={(event) => { event.stopPropagation(); props.actions.onDelete?.(session().id) }}>
            <Icon path={ICONS.trash} size={13} />
            <span class="row-action-label">Delete</span>
          </button>
        </Show>
      </span>
    </div>
  )
}

/** A chat that the search found by what was said in it: its title and age,
 *  the matching words with the matches marked, and where the chat stands. */
function FoundRow(props: {
  readonly chat: FoundChat
  readonly session: SessionSummary
  readonly selected: boolean
  readonly onOpen: () => void
  /** The list's clock, which only the age label reads. */
  readonly now: () => number
}) {
  return (
    <div
      class="session-row session-row-found"
      role="option"
      tabIndex={0}
      aria-selected={props.selected}
      data-found={props.chat.sessionId}
      onClick={props.onOpen}
      onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); props.onOpen() } }}
    >
      <div class="session-row-body">
        <span class="session-lead">
          <span class="session-dot" classList={{ open: props.session.active, live: props.session.working, waiting: props.session.awaitingAnswer === true }} />
        </span>
        <span class="session-title">{props.session.title}</span>
        <span class="session-when">{formatTimeAgo(props.chat.lastActivityAt === undefined ? props.session.lastUpdated : new Date(props.chat.lastActivityAt).toISOString(), props.now())}</span>
        <span class="session-found-snippet">
          <For each={snippetParts(props.chat.snippet)}>{(part) => part.match ? <mark>{part.text}</mark> : <>{part.text}</>}</For>
        </span>
        <Show when={props.chat.excerpt}>{(excerpt) => <span class="session-found-excerpt">{excerpt().text}</span>}</Show>
      </div>
    </div>
  )
}

/** Binds the row swipe to the list. One listener set for every row, found
 *  from the touch's target, so a list of hundreds of rows pays for none. */
function bindRowSwipe(root: HTMLElement, tray: () => Tray | undefined, setTray: (next: Tray | undefined) => void): () => void {
  interface Gesture {
    readonly id: string
    readonly row: HTMLElement
    readonly startX: number
    readonly startY: number
    /** How far the row was already revealed when the finger landed. */
    readonly rest: number
    trayWidth: number
    /** True once the swipe has been recognised as this row's. */
    owned: boolean
    lastX: number
    lastTime: number
    velocity: number
  }
  let gesture: Gesture | undefined

  const rowUnder = (target: EventTarget | null): HTMLElement | null =>
    target instanceof Element ? target.closest<HTMLElement>(".session-row[data-session]") : null

  const touchStart = (event: TouchEvent) => {
    if (event.touches.length !== 1) { gesture = undefined; return }
    const touch = event.touches[0]!
    const row = rowUnder(event.target)
    const id = row?.dataset.session
    const open = tray()
    // A touch anywhere but the open row closes it. A tap that follows on
    // another row still selects that row.
    if (open !== undefined && open.id !== id) setTray(undefined)
    if (row === null || id === undefined) return
    gesture = { id, row, startX: touch.clientX, startY: touch.clientY, rest: open?.id === id ? open.reveal : 0, trayWidth: 0, owned: false, lastX: touch.clientX, lastTime: event.timeStamp, velocity: 0 }
  }
  const touchMove = (event: TouchEvent) => {
    if (gesture === undefined) return
    const touch = event.touches[0]!
    const dx = touch.clientX - gesture.startX
    const dy = touch.clientY - gesture.startY
    if (!gesture.owned) {
      if (swipeAbandoned(dx, dy)) { gesture = undefined; return }
      if (!swipeRecognized(dx, dy)) return
      if (!rowSwipeOwns(dx, gesture.rest)) { gesture = undefined; return }
      // Read once the swipe is the row's: the tray's width is a layout read,
      // and paying it on every touch start would make the list wait for
      // layout before it could scroll.
      gesture.trayWidth = gesture.row.querySelector<HTMLElement>(".session-row-actions")?.offsetWidth ?? 0
      if (gesture.trayWidth === 0) { gesture = undefined; return }
      gesture.owned = true
    }
    // The screen stack listens above this list for the swipe that brings a
    // chat forward. A row that owns the touch keeps the move from it, so the
    // row and the screen never slide together.
    event.stopPropagation()
    const elapsed = event.timeStamp - gesture.lastTime
    if (elapsed > 0) gesture.velocity = (gesture.lastX - touch.clientX) / elapsed
    gesture.lastX = touch.clientX
    gesture.lastTime = event.timeStamp
    setTray({ id: gesture.id, reveal: rowReveal(dx, gesture.rest, gesture.trayWidth), dragging: true })
  }
  const touchEnd = () => {
    if (gesture === undefined) return
    const done = gesture
    gesture = undefined
    if (!done.owned) return
    const reveal = rowReveal(done.lastX - done.startX, done.rest, done.trayWidth)
    setTray(rowSettlesOpen(reveal, done.trayWidth, done.velocity) ? { id: done.id, reveal: done.trayWidth, dragging: false } : undefined)
  }
  const touchCancel = () => {
    if (gesture === undefined) return
    const done = gesture
    gesture = undefined
    if (!done.owned) return
    // The browser took the touch: the row goes back to where it rested.
    setTray(done.rest > 0 ? { id: done.id, reveal: done.rest, dragging: false } : undefined)
  }
  // Passive throughout, for the same reason the screen swipe is: a sideways
  // drag has no native gesture to compete with, and a listener that may
  // cancel would make every scroll of the list wait for the main thread.
  root.addEventListener("touchstart", touchStart, { passive: true })
  root.addEventListener("touchmove", touchMove, { passive: true })
  root.addEventListener("touchend", touchEnd)
  root.addEventListener("touchcancel", touchCancel)
  return () => {
    root.removeEventListener("touchstart", touchStart)
    root.removeEventListener("touchmove", touchMove)
    root.removeEventListener("touchend", touchEnd)
    root.removeEventListener("touchcancel", touchCancel)
  }
}
