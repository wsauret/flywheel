import { batch, createMemo, createSignal, type Accessor } from "solid-js"

/** What a tab shows: a chat, or a chat that is still opening. */
export type ForegroundTarget =
  | { readonly kind: "session"; readonly sessionId: string }
  | { readonly kind: "pending"; readonly key: string }

/** A target in its project. Two projects can hold equal chat ids, as after a
 *  copy of a project folder, so a target alone names no tab. */
export interface PlacedTarget {
  readonly project: string
  readonly target: ForegroundTarget
}

/** What a project reads and moves of the whole terminal when one of its chats
 *  comes to the front or leaves it. */
export interface TerminalFrontMoves {
  /** The chat in front, whichever project holds it. */
  readonly current: () => PlacedTarget | undefined
  readonly bring: (placed: PlacedTarget) => void
  /** Whether the chat is an unused new session, which the open of another chat replaces (PI-INTERACTION-012). */
  readonly isTransient: (placed: PlacedTarget) => boolean
  /** Discards a chat that left the front, if its runtime finds it empty. */
  readonly retire: (placed: PlacedTarget) => Promise<void>
}

/** One tab of the terminal. */
interface OpenTab extends PlacedTarget {
  /** The title that the chat had before its project could answer for it. */
  readonly title?: string
}

/** Where the person is: a project, and its chat in front once it has one. */
interface TerminalFront {
  readonly project: string
  readonly target: ForegroundTarget | undefined
}

/** One project's view of the terminal's tabs and front. */
export interface ProjectPlace {
  readonly isFront: Accessor<boolean>
  /** The chat in front, while it belongs to this project. */
  readonly target: Accessor<ForegroundTarget | undefined>
  /** Moves with every write of the terminal's front, whichever project wrote it. */
  readonly revision: Accessor<number>
  /** Brings a target of this project to the front. A project behind has
   *  nothing in front to clear, so its clear changes nothing. */
  readonly setTarget: (target: ForegroundTarget | undefined) => void
  /** This project's tabs, in the order of the terminal's list. The same array
   *  while they stay the same, so a tab of another project wakes no reader. */
  readonly targets: Accessor<readonly ForegroundTarget[]>
  readonly open: (target: ForegroundTarget, title?: string) => void
  readonly close: (id: string) => void
}

export function targetId(target: ForegroundTarget): string {
  return target.kind === "session" ? target.sessionId : target.key
}

export function samePlace(left: PlacedTarget, right: PlacedTarget): boolean {
  return tabKey(left) === tabKey(right)
}

/** The identity of a tab in the terminal. */
export function tabKey({ project, target }: PlacedTarget): string {
  return tabKeyOf(project, targetId(target))
}

function tabKeyOf(project: string, id: string): string {
  return `${project}\0${id}`
}

/** A tab keeps its target object for as long as it is open. */
function sameTargets(left: readonly ForegroundTarget[], right: readonly ForegroundTarget[]): boolean {
  return left.length === right.length && left.every((target, index) => target === right[index])
}

/** The terminal's one ordered tab list and its one front. Every tab names its
 *  project, and a project reads and moves its own part through `placeOf`. */
export function createTerminalPlaces(start: {
  readonly front: TerminalFront
  readonly tabs: readonly OpenTab[]
}) {
  let beforeLeave = (): void => {}
  const [tabs, setTabs] = createSignal<readonly OpenTab[]>(start.tabs)
  const [front, writeFront] = createSignal<TerminalFront>(start.front)
  const [revision, bumpRevision] = createSignal(0)
  const frontProject = createMemo(() => front().project)

  function open(tab: OpenTab): void {
    const key = tabKey(tab)
    setTabs((list) => list.some((candidate) => tabKey(candidate) === key) ? list : [...list, tab])
  }

  function close(key: string): void {
    setTabs((list) => list.some((tab) => tabKey(tab) === key) ? list.filter((tab) => tabKey(tab) !== key) : list)
  }

  // The one write path of the front, so the revision cannot drift from the value.
  function setFront(next: TerminalFront): void {
    batch(() => {
      if (next.project !== front().project) beforeLeave()
      const { project, target } = next
      if (target?.kind === "session") open({ project, target })
      bumpRevision((value) => value + 1)
      writeFront(next)
    })
  }

  /** Moves a tab before another one, or to the end. */
  function reorder(key: string, beforeKey: string | null): void {
    setTabs((list) => {
      const moved = list.find((tab) => tabKey(tab) === key)
      if (!moved) return list
      const without = list.filter((tab) => tab !== moved)
      const index = beforeKey === null ? without.length : without.findIndex((tab) => tabKey(tab) === beforeKey)
      if (index === -1) return list
      const next = [...without.slice(0, index), moved, ...without.slice(index)]
      return next.every((tab, at) => tab === list[at]) ? list : next
    })
  }

  /** Makes the tabs of one project, and its place in front, those of another
   *  one, which has its chats now. A chat that is still opening has no tab there. */
  function moveProject(from: string, to: string): void {
    batch(() => {
      setTabs((list) => list.flatMap((tab) => tab.project !== from ? [tab] : tab.target.kind === "pending" ? [] : [{ ...tab, project: to }]))
      const { project, target } = front()
      if (project === from) setFront({ project: to, target: target?.kind === "pending" ? undefined : target })
    })
  }

  function placeOf(project: string): ProjectPlace {
    const isFront = createMemo(() => front().project === project)
    const target = createMemo(() => front().project === project ? front().target : undefined)
    const targets = createMemo(() => tabs().flatMap((tab) => tab.project === project ? [tab.target] : []), [], { equals: sameTargets })
    return {
      isFront,
      target,
      revision,
      setTarget(next) {
        if (next !== undefined || isFront()) setFront({ project, target: next })
      },
      targets,
      open: (opened, title) => open({ project, target: opened, ...(title === undefined ? {} : { title }) }),
      close: (id) => close(tabKeyOf(project, id)),
    }
  }

  return {
    tabs, front, frontProject, setFront, close, reorder, moveProject, placeOf,
    /** Runs `run` while the front still is where it was, before it moves to another project. */
    onLeave: (run: () => void) => { beforeLeave = run },
  }
}

export type TerminalPlaces = ReturnType<typeof createTerminalPlaces>
