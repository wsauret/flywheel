import { batch, createEffect, createMemo, createSignal, on, onCleanup, type Accessor } from "solid-js"
import type { ModuleRowAction } from "../../../../src/protocol/protocol-module.js"
import { SESSION_KEY, sessionOf } from "../../client/session/navigation/history-place.js"
import type { SessionLink } from "../../client/session/navigation/session-navigation.js"

import { scrollerKeepsTouch, swipeAbandoned, swipeCommits, swipeDirectionOf, swipeProgress, swipeRecognized, type ScrollerState, type SwipeDirection } from "./screen-swipe.js"

/** Browser history holds the list and one chat entry that this stack owns,
 *  not a trail of visited chats. Over the chat entry sit only the entries
 *  that a level of the shown chat writes, such as a workflow's agent view,
 *  and a child that a link opens from inside such a level. Back resolves the
 *  shown session's parent at the shared popstate boundary: a chat's catalog
 *  row has none, and a child's held detail row names it, because a child is
 *  never a catalog row. A parent replaces the departed child; a root returns
 *  to the list. A chat that leaves a tower of levels returns to the list in
 *  one traversal and stands on it alone. */

type Screen = "sessions" | "chat"

/** The machine and project the phone is attached to, as the two screens name
 *  them: the chat header's subtitle, and the list header's title. */
export interface PlacementLabels {
  readonly project: string
  readonly machine: string
  readonly action?: ModuleRowAction
}

export interface ScreenStack {
  readonly screen: Accessor<Screen>
  /** True while the chat the person just left is one step forward in history,
   *  so a leftward swipe on the list can bring it back. */
  readonly canForward: Accessor<boolean>
  /** The chat pane's offset from its resting place while a finger drags it,
   *  in pixels from the left of the container; undefined when nothing drags. */
  readonly dragX: Accessor<number | undefined>
  readonly placement: Accessor<PlacementLabels | undefined>
  /** Selects and records one chat. With no id, waits for a newly opened chat.
   *  `link` is what the tap knew, the name and the parent, for the pane to
   *  show until the chat's own row says them. */
  openChat(sessionId?: string, link?: SessionLink): void
  showSessions(): void
  back(): void
  forward(): void
  /** Binds the swipe gesture to the element the screens fill. Returns the
   *  unbind, which the caller runs on cleanup. */
  bindSwipe(root: SwipeRoot): () => void
}

/** The members of the element the screens fill that the swipe gesture reads. */
interface SwipeRoot extends Pick<HTMLElement, "clientWidth" | "addEventListener" | "removeEventListener"> {
  readonly ownerDocument: Pick<Document, "addEventListener" | "removeEventListener"> & {
    getSelection(): Pick<Selection, "isCollapsed"> | null
  }
}

const STATE_KEY = "flywheelScreen"
/** The level inside the shown chat that a history entry shows, such as a
 *  workflow's agent view. The level's owner writes and reads the value. The
 *  stack's own chat entry never carries one, so the stack can tell the entry
 *  of a level from its chat entry without knowing what the level is. */
export const LEVEL_KEY = "flywheelPlace"

function holdsLevel(state: unknown): boolean {
  return state instanceof Object && LEVEL_KEY in state && state[LEVEL_KEY] !== undefined
}
/** How many entries an entry sits above the list. The stack's own chat
 *  entry sits directly on the list and states none. Every writer that pushes
 *  an entry over a chat entry states one more than the entry it covers, so
 *  the stack can return to the list in one step from any level. */
const DEPTH_KEY = "flywheelDepth"

export function depthOf(state: unknown): number {
  if (state instanceof Object && DEPTH_KEY in state && typeof state[DEPTH_KEY] === "number") return state[DEPTH_KEY]
  return screenOf(state) === "chat" ? 1 : 0
}

/** The fields that the page writes to a browser history entry. */
export type HistoryEntryState = { readonly [key: string]: unknown }

/** `entry` with the depth it has when it is pushed over `below`, the
 *  current entry. */
export function pushedOver<Entry extends object>(below: unknown, entry: Entry) {
  return { ...entry, [DEPTH_KEY]: depthOf(below) + 1 }
}

function scopeOf(state: unknown): string | undefined {
  return state instanceof Object && "flywheelAccountScope" in state && typeof state.flywheelAccountScope === "string" ? state.flywheelAccountScope : undefined
}

function screenEntry(screen: Screen, scope: string | undefined) {
  return { [STATE_KEY]: screen, ...(scope === undefined ? {} : { flywheelAccountScope: scope }) }
}

/** Whether the stack wrote this entry, optionally for a specific placement. */
export function isScreenEntry(state: unknown, scope?: string): boolean {
  return state instanceof Object && STATE_KEY in state && (scope === undefined || scopeOf(state) === scope)
}

/** Install once for the phone page, before any mount or workflow listener.
 *  A switch from the list leaves the last project's chat and its levels
 *  forward of the list. Do not deliver those pops to the new project. */
export function scopeScreenHistory(navigation: Pick<ScreenStackNavigation, "state" | "replaceState" | "addPopStateListener" | "go">, inputScope: () => string): void {
  navigation.addPopStateListener(event => {
    const scope = inputScope()
    if (!isScreenEntry(event.state)) return
    const depth = depthOf(event.state)
    if (scopeOf(event.state) !== scope) releaseScreenEntry(navigation, scope)
    // A released entry still sits above the list on every later Forward.
    if (depth > 0 && screenOf(navigation.state) === "sessions") {
      event.stopImmediatePropagation?.()
      navigation.go(-depth)
    }
  })
}

/** Takes the chat and the level out of the current entry before a page that
 *  shows something else mounts on it, so that page inherits neither. The
 *  entry keeps how far it sits above the list, and the page's stack returns
 *  to the list from there. */
export function releaseScreenEntry(navigation: Pick<ScreenStackNavigation, "state" | "replaceState">, scope?: string): void {
  navigation.replaceState({ ...screenEntry("sessions", scope), [DEPTH_KEY]: depthOf(navigation.state) })
}

export interface ScreenStackSelection {
  /** The session the address the page loaded on names, such as a tapped
   *  notification's. The session owner opens it; a fresh page shows it on
   *  the chat screen over the list. */
  readonly addressed?: string | undefined
  readonly selectedSessionId: Accessor<string | undefined>
  /** Moves the selection in the tap. The owner decides what a repeat means:
   *  nothing for an open chat, another try for one whose open failed. */
  readonly selectSession: (sessionId: string, link?: SessionLink) => void
  readonly parentSessionId: (sessionId: string) => string | undefined
  /** Hears the chat on screen at the start and at each change: undefined for
   *  the list, and for a new chat that has no session yet. */
  readonly shown?: (sessionId: string | undefined) => void
}

export interface ScreenStackNavigation {
  readonly state: unknown
  replaceState(state: HistoryEntryState): void
  pushState(state: HistoryEntryState): void
  back(): void
  forward(): void
  go(delta: number): void
  addPopStateListener(listener: (event: { readonly state: unknown; stopImmediatePropagation?(): void }) => void): void
  removePopStateListener(listener: (event: { readonly state: unknown }) => void): void
}

export function browserNavigation(): ScreenStackNavigation {
  return {
    get state() { return history.state },
    replaceState: (state) => history.replaceState(state, ""),
    pushState: (state) => history.pushState(state, ""),
    back: () => history.back(),
    forward: () => history.forward(),
    go: (delta) => history.go(delta),
    addPopStateListener: (listener) => window.addEventListener("popstate", listener),
    removePopStateListener: (listener) => window.removeEventListener("popstate", listener),
  }
}

function screenOf(state: unknown): Screen {
  return state instanceof Object && STATE_KEY in state && state[STATE_KEY] === "chat" ? "chat" : "sessions"
}

export function createScreenStack(
  placement: Accessor<PlacementLabels | undefined>,
  selection?: ScreenStackSelection,
  navigation: ScreenStackNavigation = browserNavigation(),
): ScreenStack {
  const addressed = selection?.addressed
  const [screen, setScreen] = createSignal<Screen>(addressed === undefined ? screenOf(navigation.state) : "chat")
  const [canForward, setCanForward] = createSignal(false)
  const [dragX, setDragX] = createSignal<number | undefined>(undefined)
  /** Where a return to the list ends: on the list, on what the page opened
   *  on, or with the stack's chat entry for `sessionId` stood on the list,
   *  which names no session while a new chat is being created. `link` is what
   *  an open's tap knew. */
  type Arrival = "list" | "opening" | { readonly sessionId: string | undefined; readonly link?: SessionLink | undefined }
  /** A return to the list that the stack started, from an entry `from`
   *  above it, until its pop lands on the list. While history still stands
   *  at `from`, each tap and selection of the person moves `to` and nothing
   *  writes the entry being left. A selection after a pop has landed lower is
   *  a level's owner answering that pop, so `to` stays. */
  let returning: { readonly from: number; to: Arrival } | undefined

  /** Every way the screen and the stack's history change. One transition
   *  function decides each. */
  type StackEvent =
    | { readonly kind: "open"; readonly sessionId: string | undefined; readonly link: SessionLink | undefined }
    | { readonly kind: "selected"; readonly sessionId: string | undefined }
    | { readonly kind: "list" }
    | { readonly kind: "back" }
    | { readonly kind: "pop"; readonly state: unknown }

  const writeList = () => navigation.replaceState(screenEntry("sessions", scopeOf(navigation.state)))
  const chatEntry = (sessionId: string | undefined) => ({ ...screenEntry("chat", scopeOf(navigation.state)), ...(sessionId === undefined ? {} : { [SESSION_KEY]: sessionId }) })

  /** One traversal reaches the list from any depth, so the levels of the
   *  chat being left go forward of it, and the push at the arrival drops
   *  them. */
  function leave(to: Arrival) {
    const from = depthOf(navigation.state)
    returning = { from, to }
    navigation.go(-from)
  }

  /** Claims the current entry for the list, the base entry, and stands the
   *  chat that the page's address names on it, so Back leaves that chat as it
   *  leaves any other. The session owner selects it. */
  function standOnList() {
    writeList()
    if (addressed !== undefined) navigation.pushState(chatEntry(addressed))
  }

  // One batch, so nothing that follows the screen and the selection, such as
  // presence, sees the chat screen with the chat that was left.
  function showChat(sessionId: string | undefined, link: SessionLink | undefined, write: () => void) {
    batch(() => {
      write()
      setCanForward(false)
      setScreen("chat")
      if (sessionId !== undefined) selection?.selectSession(sessionId, link)
    })
  }

  function idle(event: StackEvent): void {
    switch (event.kind) {
      case "open": {
        const { sessionId, link } = event
        if (screen() === "chat" && sessionOf(navigation.state) === sessionId) {
          // The entry already names this chat, but its open may have failed,
          // so the tap still reaches the selection owner, which can try again.
          if (sessionId !== undefined) selection?.selectSession(sessionId, link)
          return
        }
        if (screen() !== "chat") { showChat(sessionId, link, () => navigation.pushState(chatEntry(sessionId))); return }
        // A level owns the entry it is at, so a child that a link opens from
        // inside a level goes over the level's entry, and Back returns to it.
        if (link !== undefined && link.parentSessionId === selection?.selectedSessionId() && holdsLevel(navigation.state)) {
          showChat(sessionId, link, () => navigation.pushState(pushedOver(navigation.state, chatEntry(sessionId))))
          return
        }
        // Another chat takes the one chat entry, and Back resolves its parent
        // at the list. Over levels the chat entry is under them: the return
        // reaches the list, and the selection moves only at the arrival, so
        // nothing that follows the selection writes the entry being left.
        if (depthOf(navigation.state) > 1) { leave({ sessionId, link }); return }
        showChat(sessionId, link, () => navigation.replaceState(chatEntry(sessionId)))
        return
      }
      case "selected": {
        const { sessionId } = event
        if (screen() !== "chat" || sessionOf(navigation.state) === sessionId) return
        // The selection left any level the entry showed, so the stack writes
        // its own chat entry with no level's key, on the list.
        if (depthOf(navigation.state) > 1) { leave({ sessionId }); return }
        navigation.replaceState(chatEntry(sessionId))
        setCanForward(false)
        return
      }
      case "list":
        if (screen() === "chat") leave("list")
        return
      case "back":
        if (screen() === "chat") navigation.back()
        return
      case "pop": {
        if (screen() !== "chat") {
          const next = screenOf(event.state)
          setCanForward(false)
          setScreen(next)
          const sessionId = sessionOf(event.state)
          // Also for the session that stays selected: the return to it is a choice, which its owner hears.
          if (next === "chat" && sessionId !== undefined) selection?.selectSession(sessionId)
          return
        }
        // History holds one chat entry on the list, so a pop from the chat
        // screen that lands on a chat entry comes from a level inside the
        // shown chat, such as a workflow's agent view. That entry stays. The
        // level's own listener may already have moved the selection, as an
        // agent that the chat's inline card opened returns to that chat, so
        // the selection does not decide this.
        if (screenOf(event.state) === "chat") return
        const current = selection?.selectedSessionId()
        const parent = current === undefined ? undefined : selection?.parentSessionId(current)
        writeList()
        setScreen("sessions")
        setCanForward(true)
        if (parent !== undefined) idle({ kind: "open", sessionId: parent, link: undefined })
        return
      }
    }
  }

  function during(at: NonNullable<typeof returning>, event: StackEvent): void {
    switch (event.kind) {
      case "open": at.to = { sessionId: event.sessionId, link: event.link }; return
      // A level that rewrites its own entry, as an agent view does when a
      // reading names its session, selects the session that entry names
      // first; that is the level's answer, not the person's intent.
      case "selected": if (screen() === "chat" && depthOf(navigation.state) === at.from && event.sessionId !== sessionOf(navigation.state)) at.to = { sessionId: event.sessionId }; return
      // Another traversal would go on past the list and out of the app.
      case "list":
      case "back": at.to = "list"; return
      case "pop": {
        const to = at.to
        returning = undefined
        if (to === "list") {
          writeList()
          setScreen("sessions")
          setCanForward(true)
          return
        }
        if (to === "opening") { standOnList(); return }
        navigation.pushState(chatEntry(to.sessionId))
        setCanForward(false)
        if (to.sessionId !== undefined && to.sessionId !== selection?.selectedSessionId()) selection?.selectSession(to.sessionId, to.link)
        return
      }
    }
  }

  const transition = (event: StackEvent) => { if (returning === undefined) idle(event); else during(returning, event) }
  const onPop = () => batch(() => transition({ kind: "pop", state: navigation.state }))
  navigation.addPopStateListener(onPop)
  onCleanup(() => navigation.removePopStateListener(onPop))
  // A reload mid-stack finds the chat entry it pushed earlier and keeps it.
  // An entry that another page's chat was taken out of can sit above the list.
  if (screenOf(navigation.state) === "sessions") {
    if (depthOf(navigation.state) > 0) leave("opening")
    else standOnList()
  }
  if (selection !== undefined) {
    // A selection with no session (New session, or nothing left to open) has
    // moved only when one was selected before: a page mounts before its
    // selection.
    createEffect(on(selection.selectedSessionId, (sessionId, previous) => {
      if (sessionId !== undefined || previous !== undefined) transition({ kind: "selected", sessionId })
    }))
    const { shown } = selection
    if (shown !== undefined) {
      // The address names the chat on screen until its session is selected,
      // which waits for the runtime to answer.
      const chat = createMemo(() => {
        if (screen() !== "chat") return undefined
        const opening = returning?.to === "opening" || sessionOf(navigation.state) === addressed
        return selection.selectedSessionId() ?? (opening ? addressed : undefined)
      })
      createEffect(on(chat, (sessionId) => { shown(sessionId) }))
    }
  }
  const openChat = (sessionId?: string, link?: SessionLink) => transition({ kind: "open", sessionId, link })
  const back = () => transition({ kind: "back" })
  const forward = () => { if (screen() === "sessions" && canForward()) navigation.forward() }

  interface Gesture {
    readonly startX: number
    readonly startY: number
    /** What the finger landed on. The sideways scroller above it, if any, is
     *  looked up only once a swipe is recognised: the lookup reads layout, and
     *  reading layout on every touch start while a turn streams pays for a
     *  relayout the scroll would otherwise never wait for. */
    readonly target: EventTarget | null
    direction: SwipeDirection | undefined
    lastX: number
    lastTime: number
    velocity: number
  }

  /** The closest ancestor that scrolls sideways, or nothing. */
  const scrollerUnder = (target: EventTarget | null, root: SwipeRoot): ScrollerState | undefined => {
    for (let element = target instanceof Element ? target : null; element !== null && element !== root; element = element.parentElement) {
      if (element.scrollWidth <= element.clientWidth) continue
      const overflow = getComputedStyle(element).overflowX
      if (overflow === "auto" || overflow === "scroll") return element
    }
    return undefined
  }

  const bindSwipe = (root: SwipeRoot) => {
    let gesture: Gesture | undefined
    const width = () => root.clientWidth
    const selectionOwnsTouch = () => root.ownerDocument.getSelection()?.isCollapsed === false
    const touchCancel = () => {
      gesture = undefined
      setDragX(undefined)
    }
    const selectionChanged = () => {
      if (selectionOwnsTouch()) touchCancel()
    }
    const touchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1 || gesture !== undefined || selectionOwnsTouch()) return
      const touch = event.touches[0]!
      gesture = { startX: touch.clientX, startY: touch.clientY, target: event.target, direction: undefined, lastX: touch.clientX, lastTime: event.timeStamp, velocity: 0 }
    }
    const touchMove = (event: TouchEvent) => {
      if (gesture === undefined) return
      if (selectionOwnsTouch()) { touchCancel(); return }
      const touch = event.touches[0]!
      const dx = touch.clientX - gesture.startX
      const dy = touch.clientY - gesture.startY
      if (gesture.direction === undefined) {
        if (swipeAbandoned(dx, dy)) { gesture = undefined; return }
        if (!swipeRecognized(dx, dy)) return
        const direction = swipeDirectionOf(dx)
        // A swipe is only the one this screen can take: back from a chat,
        // forward from the list while a chat is one step ahead. Anything else
        // is the scroller's, or nothing.
        const armed = direction === "back" ? screen() === "chat" : screen() === "sessions" && canForward()
        if (!armed || scrollerKeepsTouch(scrollerUnder(gesture.target, root), direction)) { gesture = undefined; return }
        gesture.direction = direction
      }
      const elapsed = event.timeStamp - gesture.lastTime
      if (elapsed > 0) gesture.velocity = (gesture.direction === "back" ? 1 : -1) * (touch.clientX - gesture.lastX) / elapsed
      gesture.lastX = touch.clientX
      gesture.lastTime = event.timeStamp
      const travel = swipeProgress(gesture.direction, dx, width()) * width()
      // Back drags the chat right from rest; forward pulls it in from the right.
      setDragX(gesture.direction === "back" ? travel : width() - travel)
    }
    const touchEnd = () => {
      if (gesture === undefined) return
      if (selectionOwnsTouch()) { touchCancel(); return }
      const done = gesture
      gesture = undefined
      if (done.direction === undefined) return
      const progress = swipeProgress(done.direction, done.lastX - done.startX, width())
      setDragX(undefined)
      if (!swipeCommits(progress, done.velocity)) return
      if (done.direction === "back") back()
      else forward()
    }
    // Passive throughout. A touchmove listener that may cancel makes the
    // browser wait for the main thread before it can move the transcript on
    // every frame of every scroll, and while a turn streams the main thread
    // is often busy, so the finger stalls. Native text selection keeps its
    // touches; otherwise the swipe reads
    // the moves and drives the screen without taking them from the browser.
    root.addEventListener("touchstart", touchStart, { passive: true })
    root.addEventListener("touchmove", touchMove, { passive: true })
    root.addEventListener("touchend", touchEnd)
    root.addEventListener("touchcancel", touchCancel)
    root.ownerDocument.addEventListener("selectionchange", selectionChanged)
    return () => {
      root.removeEventListener("touchstart", touchStart)
      root.removeEventListener("touchmove", touchMove)
      root.removeEventListener("touchend", touchEnd)
      root.removeEventListener("touchcancel", touchCancel)
      root.ownerDocument.removeEventListener("selectionchange", selectionChanged)
    }
  }

  return {
    screen,
    canForward,
    dragX,
    placement,
    openChat,
    showSessions: () => transition({ kind: "list" }),
    back,
    forward,
    bindSwipe,
  }
}
