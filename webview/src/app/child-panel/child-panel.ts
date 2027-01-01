import { batch, createSignal, untrack, type Accessor } from "solid-js"

import { entryShowing, sessionOf } from "../../client/session/navigation/history-place.js"
import type { SessionLink } from "../../client/session/navigation/session-navigation.js"
import type { SessionView } from "../../client/session/session-state.js"
import type { PromptOwner } from "../composer/prompt-owner.js"
import { depthOf, pushedOver, type HistoryEntryState } from "../screens/screen-stack.js"

/** The children that the panel shows for one session: the child in front, and
 *  under it each child that it was opened from, nearest first. Never empty. */
type ChildPath = readonly [string, ...string[]]

/** The open child of each session that has one, as a reload keeps it. */
export type OpenChildren = { readonly [sessionId: string]: readonly string[] }

/** The part of a history entry that names the panel's children. A writer that
 *  puts its own entry over this one copies it with a greater depth, also when
 *  its entry shows another session. */
const PANEL_KEY = "flywheelPanel"

interface PanelEntry {
  /** The session that the children stand beside. */
  readonly parent: string
  readonly path: ChildPath
  /** How many entries of the panel lie under this one and itself, so Close can go back past them. */
  readonly over: number
  /** The depth of the entry that the panel wrote. */
  readonly depth: number
}

function pathOf(value: unknown): ChildPath | undefined {
  if (!Array.isArray(value) || !value.every((id): id is string => typeof id === "string")) return undefined
  const [child, ...under] = value
  return child === undefined ? undefined : [child, ...under]
}

/** The panel of a history entry, when it belongs to the session that the entry shows. Only an entry that the panel
 *  itself wrote can be gone back past. */
function panelOf(state: unknown): Pick<PanelEntry, "path" | "over"> | undefined {
  if (!(state instanceof Object) || !(PANEL_KEY in state) || !(state[PANEL_KEY] instanceof Object)) return undefined
  const entry: { readonly [Field in keyof PanelEntry]?: unknown } = state[PANEL_KEY]
  const path = entry.parent === sessionOf(state) ? pathOf(entry.path) : undefined
  return path && { path, over: typeof entry.over === "number" && entry.depth === depthOf(state) ? entry.over : 0 }
}

const samePath = (left: ChildPath | undefined, right: ChildPath | undefined): boolean =>
  left === right || (left !== undefined && left.length === right?.length && left.every((id, index) => id === right[index]))

/** The subagent that stands beside its parent session (PI-INTERACTION-315).
 *
 *  It owns which child each session has open and the one view that shows the
 *  child of the center's session. The history entry of that session names the
 *  child too: a child opened over none, and a child opened from the child in
 *  the panel, each add an entry, and a sibling takes the entry of the child
 *  that it replaces. So the browser's Back closes the child and Forward opens
 *  it again. */
export interface ChildPanel {
  /** The view that shows the open child, or undefined while the center's session has none open. */
  readonly view: Accessor<SessionView | undefined>
  /** The open child of the center's session. */
  readonly child: Accessor<string | undefined>
  /** Whether the person's own act on the panel changed it last, so what it shows now takes the keyboard. A child that
   *  returns with its session, or that the runtime ended, leaves the keyboard where it is. */
  readonly takesFocus: () => boolean
  /** Whether the shown child returned with its session, and its view had the keyboard last when that session left. The
   *  page then sends it the input that names no view, and the keyboard stays where it is. */
  readonly takesInput: () => boolean
  /** Opens a child that a view links. `link.parentSessionId` names the session of that view. */
  open(sessionId: string, link?: SessionLink): void
  /** Returns to the child that the shown one was opened from, or answers false when none is under it. */
  back(): boolean
  close(): void
  /** Hears that the runtime ended the shown child, as another client's delete does. The panel no longer shows it. */
  onGone(listener: () => void): () => void
  /** Follows the center to another session. The caller runs it once the page's entry names that session. */
  follow(): void
  capture(): OpenChildren
  dispose(): void
}

export function createChildPanel(options: {
  readonly center: SessionView
  readonly prompts: Pick<PromptOwner, "view">
  readonly history: Pick<History, "state" | "pushState" | "replaceState" | "go">
  /** The window whose history it is. */
  readonly page?: Pick<Window, "addEventListener" | "removeEventListener">
  /** The open children that the page before this one left. */
  readonly saved?: OpenChildren | undefined
}): ChildPanel {
  const { center, prompts, history, page = globalThis } = options
  const { workspace } = center
  const paths = new Map(Object.entries(options.saved ?? {}).flatMap(([id, path]) => { const kept = pathOf(path); return kept ? [[id, kept] as const] : [] }))
  const [view, setView] = createSignal<SessionView>()
  const [child, setChild] = createSignal<string>()
  /** What the child in front takes as it comes: the keyboard, or only the input that names no view. */
  let takes: "keyboard" | "input" | undefined = "keyboard"
  /** The sessions that left while the view of their child had the keyboard last. */
  const typedBeside = new Set<string>()
  const goneListeners = new Set<() => void>()
  /** The center's session that the panel stands beside. */
  let parent: string | undefined
  /** Close goes back to an entry that can name an older child of the panel. */
  let closing = false

  const open = (): ChildPath | undefined => parent === undefined ? undefined : paths.get(parent)
  const recorded = (): ReturnType<typeof panelOf> => sessionOf(history.state) === parent ? panelOf(history.state) : undefined

  function write(how: "push" | "replace", beside: string, path: ChildPath | undefined): void {
    const { [PANEL_KEY]: _before, ...rest }: { readonly [key: string]: unknown } = entryShowing(history.state, beside)
    const over = (recorded()?.over ?? 0) + (how === "push" ? 1 : 0)
    const entry = (state: HistoryEntryState) => path === undefined ? state : { ...state, [PANEL_KEY]: { parent: beside, path, over, depth: depthOf(state) } satisfies PanelEntry }
    if (how === "push") history.pushState(entry(pushedOver(history.state, rest)), "")
    else history.replaceState(entry(rest), "")
  }

  /** The way back of the child in front, to the views under the panel's children. */
  const wayBack = (shown: string): readonly string[] | undefined => {
    const path = open()
    if (parent === undefined || path === undefined) return undefined
    return [...path.slice(path.indexOf(shown) + 1), parent, ...center.destination.openedFrom ?? []]
  }

  function hide(): void {
    const shown = untrack(view)
    batch(() => { setView(undefined); setChild(undefined) })
    if (shown !== undefined) workspace.closeView(shown)
  }

  /** Shows the open child of the center's session. A `link` is what the person's tap knew. */
  function show(link?: SessionLink): void {
    const next = open()?.[0]
    if (next === undefined) { hide(); return }
    let shown = untrack(view)
    if (shown === undefined) {
      // A child that returns opens as an address does, so one that is gone closes the panel. A child that the person
      // chose says in the panel why it cannot open.
      shown = workspace.openView({ name: "panel", close: gone, recordedWayBack: wayBack, ...(link === undefined ? { initialSessionId: next } : { initialNewChat: true }) })
      // The page can know already that the child is gone, and the view then closed before it stood here.
      if (open()?.[0] !== next) { workspace.closeView(shown); return }
      if (link !== undefined) void shown.select(next, { label: link.label })
    } else void shown.select(next, { label: link?.label })
    batch(() => { setView(shown); setChild(next) })
  }

  function close(): void {
    if (parent === undefined || !paths.delete(parent)) return
    const over = recorded()?.over ?? 0
    hide()
    if (over > 0) { closing = true; history.go(-over) }
    else if (recorded() !== undefined) write("replace", parent, undefined)
  }

  function gone(): void {
    const shown = untrack(child) !== undefined
    takes = undefined
    // In one step, so nothing under the child comes to the front on the way.
    batch(() => {
      close()
      if (shown) for (const listener of goneListeners) listener()
    })
  }

  const onPop = (): void => {
    const named = sessionOf(history.state) ?? center.sessionId
    if (named === undefined) return
    if (closing && named === parent) write("replace", named, undefined)
    closing = false
    const path = panelOf(history.state)?.path
    const changed = !samePath(path, paths.get(named))
    if (changed) takes = undefined
    if (path === undefined) paths.delete(named)
    else paths.set(named, path)
    // The host selects the session of another entry after this, and the panel follows it.
    if (named === parent && parent === center.sessionId && changed) show()
  }
  // At the window a capture listener runs before every other one, so the host finds the panel of the entry it selects.
  page.addEventListener("popstate", onPop, true)

  return {
    view, child,
    takesFocus: () => takes === "keyboard",
    takesInput: () => takes === "input",
    open(sessionId, link = {}) {
      if (parent === undefined || parent !== center.sessionId || sessionId === untrack(child)) return
      const path = paths.get(parent)
      const nested = path !== undefined && link.parentSessionId === path[0]
      const place = path?.indexOf(sessionId) ?? -1
      const next = !nested ? pathOf([sessionId]) : place > 0 ? pathOf(path.slice(place)) : pathOf([sessionId, ...path])
      if (next === undefined) return
      takes = "keyboard"
      write(path === undefined || nested ? "push" : "replace", parent, next)
      paths.set(parent, next)
      show(link)
    },
    back() {
      const path = open()
      const under = pathOf(path?.slice(1))
      if (parent === undefined || under === undefined) return false
      takes = "keyboard"
      if ((recorded()?.over ?? 0) > 0) { history.go(-1); return true }
      write("replace", parent, under)
      paths.set(parent, under)
      show()
      return true
    },
    close() {
      takes = "keyboard"
      close()
    },
    onGone(listener) {
      goneListeners.add(listener)
      return () => { goneListeners.delete(listener) }
    },
    follow() {
      if (center.sessionId === parent) return
      if (parent !== undefined && prompts.view()?.composer.center === false) typedBeside.add(parent)
      parent = center.sessionId
      takes = parent !== undefined && typedBeside.delete(parent) ? "input" : undefined
      // Last, because it draws at once: a list under the child asks what it takes, and a line that leaves can signal the
      // center again, which runs this again.
      hide()
      if (parent === undefined) return
      const path = paths.get(parent) ?? recorded()?.path
      if (path === undefined) return
      paths.set(parent, path)
      if (sessionOf(history.state) === parent && !samePath(recorded()?.path, path)) write("replace", parent, path)
      show()
    },
    capture: () => Object.fromEntries(paths),
    dispose: () => { page.removeEventListener("popstate", onPop, true) },
  }
}
