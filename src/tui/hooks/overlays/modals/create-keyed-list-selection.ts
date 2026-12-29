import { batch, createMemo, createSignal, untrack, type Accessor } from "solid-js"

/** The key of each row in order. Undefined marks a presentation row, such as a heading, that cannot be selected.
 *  Two rows of different kinds need the kind in their keys, because equal keys are one item. */
type RowKeys = readonly (string | undefined)[]

interface KeyedListSelectionOptions {
  /** The row that a list highlights before the person chooses one, in place of the first. */
  readonly initial?: () => string | undefined
  /** The row that a row stands under. It takes the highlight when the row under it leaves. */
  readonly parent?: (key: string) => string | undefined
  /** The list shows no highlight, and its cursor is -1, until the person chooses a row. */
  readonly startsEmpty?: boolean
}

/** Owns the highlight of one terminal list (PI-INTERACTION-299). The highlight follows the key of its row. When that
 *  row leaves, a neighbour shows the highlight until the row comes back, and the next action key or press only
 *  confirms what it shows: every action asks `claim` first. */
export function createKeyedListSelection(keys?: Accessor<RowKeys>, options: KeyedListSelectionOptions = {}) {
  const [highlighted, setHighlighted] = createSignal<string>()
  const [revision, setRevision] = createSignal(0)
  const [published, setPublished] = createSignal<RowKeys>([])
  let previous: RowKeys = []
  /** The row that the person last chose or confirmed. It differs from the highlighted row only while it is gone. */
  let chosen: string | undefined

  function rowFor(next: RowKeys, wanted: string | undefined): string | undefined {
    const present = new Set(next)
    const survives = (key: string | undefined): boolean => key !== undefined && present.has(key)
    if (survives(wanted)) return wanted
    if (wanted === undefined) {
      if (options.startsEmpty) return undefined
    } else {
      const parent = options.parent?.(wanted)
      if (survives(parent)) return parent
      const place = previous.indexOf(wanted)
      const neighbour = previous.slice(place + 1).find(survives) ?? previous.slice(0, Math.max(0, place)).findLast(survives)
      if (neighbour !== undefined) return neighbour
    }
    const initial = options.initial?.()
    return survives(initial) ? initial : next.find((key) => key !== undefined)
  }

  const membership = createMemo(() => {
    const next = keys?.() ?? published()
    untrack(() => {
      setHighlighted(rowFor(next, chosen !== undefined && next.includes(chosen) ? chosen : highlighted()))
      chosen ??= highlighted()
      previous = next
    })
    return next
  })
  const cursor = createMemo(() => {
    const next = membership()
    const key = highlighted()
    const index = key === undefined ? -1 : next.indexOf(key)
    return options.startsEmpty ? index : Math.max(0, index)
  })
  const key = (): string | undefined => { membership(); return highlighted() }
  /** Highlights the row that `key` names as the person's choice, or the first highlight of the list without one. */
  function adopt(next: string | undefined): void {
    setHighlighted(rowFor(membership(), next))
    chosen = highlighted()
  }
  /** Asks the view to show the highlight, after the person changed what the list shows around it. */
  const reveal = (): void => { setRevision((value) => value + 1) }
  /** The person moves the highlight to the row with this key. */
  const choose = (next: string | undefined): void => { batch(() => { adopt(next); reveal() }) }
  const select = (index: number): void => { choose(membership()[index]) }
  /** Starts the list again on its first highlight, for an opening, a new query, or a new page. */
  const reset = (): void => { adopt(undefined) }
  /** Whether the highlight stands on the row that the person chose. When it does not, the next action only confirms. */
  const settled = (): boolean => key() === chosen
  /** Highlights the row that an action key or a press aims at, and says whether the action may run. It may not
   *  while the highlight stands on a row that the person did not choose, because their row left. */
  const claim = (index = cursor()): boolean => {
    const mayRun = settled()
    if (!mayRun || index !== cursor()) select(index)
    return mayRun
  }
  const reconcile = (next: RowKeys): number => {
    setPublished(next)
    return cursor()
  }
  return { key, cursor, revision, select, choose, settled, claim, reveal, reset, reconcile }
}
