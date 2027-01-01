import { createMemo, createSignal, type Accessor } from "solid-js"
import type { Side } from "../../../protocol/modules/review/anchors.js"
import type { LineRow } from "./file-rows.js"
import type { Column, Item, LineItem, Placed } from "./layout.js"

/** Where the person is in one diff. Each diff keeps its place while another one shows. */
interface Place {
  /** The block that the cursor is on. */
  readonly cursor: string
  /** The side of the diff that a span reads. */
  readonly side: Side
  /** The line where a span started. */
  readonly anchor: string | undefined
  /** One block and the screen row that it stands at. The rest of the diff is placed around it, so a comment that opens
   *  above, a file that folds, or another width moves nothing that the person reads. */
  readonly hold: { readonly key: string; readonly at: number }
}

/** A line to find again after the diff was read anew. */
export interface Bookmark {
  readonly section: string
  readonly line: LineRow | undefined
  readonly at: number
}

/** The rows that stay visible beyond the cursor. */
const MARGIN_ROWS = 3

const isStop = (item: Item): boolean => item.kind === "line" || item.kind === "gap" || item.kind === "file" || item.kind === "comment"
const naturalSide = (item: Item): Side => item.kind === "line" && item.entry.row.new === undefined ? "old" : "new"

type Align = "near" | "upper" | "top"

/** The cursor, the span, and the scroll position over a column of blocks whose heights are known. */
export function createPlace(column: Accessor<Column>, height: Accessor<number>, diff: Accessor<string>) {
  const [places, setPlaces] = createSignal<ReadonlyMap<string, Place>>(new Map())
  const start = createMemo((): Place => {
    const first = column().at(0)?.item
    // The first change, when it is near the top, so that the first key can comment on it.
    let cursor = first
    for (const { item, row } of column().walk(0, 1)) {
      if (item.kind !== "line") continue
      if (cursor?.kind !== "line") cursor = item
      if (row > height() / 2) break
      if (item.entry.row.change !== "same") { cursor = item; break }
    }
    return { cursor: cursor?.key ?? "", side: cursor ? naturalSide(cursor) : "new", anchor: undefined, hold: { key: first?.key ?? "", at: 0 } }
  })
  const place = createMemo(() => places().get(diff()) ?? start())
  const update = (next: Partial<Place>) => setPlaces(new Map(places()).set(diff(), { ...place(), ...next }))

  /** The block of a key. When the block is gone, its file's header stands for it. */
  const find = (key: string): Placed | undefined => {
    const found = column().get(key)
    if (found) return found
    const header = column().itemsFor(key)[0]
    return header ? column().get(header.key) : column().at(0)
  }
  const margin = () => Math.min(MARGIN_ROWS, Math.max(0, Math.floor((height() - 2) / 4)))
  const clampTop = (row: number) => Math.max(0, Math.min(row, column().rows - height()))
  const top = createMemo(() => {
    const { key, at } = place().hold
    return clampTop((find(key)?.row ?? 0) - Math.min(at, Math.max(0, height() - 1 - margin())))
  })
  const cursor = createMemo(() => find(place().cursor))
  const cursorKey = createMemo(() => cursor()?.item.key ?? "")

  /** The scroll position that shows `target`. The first row belongs to the pinned header of the file. */
  const showing = ({ item, row }: Placed, align: Align, from: number): number => {
    if (align === "top") return row - (item.kind === "file" ? 0 : 1)
    const end = row + Math.min(item.height, Math.max(1, height() - 1 - margin()))
    if (align === "upper" && (row <= from || end > from + height())) return row - Math.floor(height() / 4)
    const highest = row - margin() - (item.kind === "file" ? 0 : 1)
    if (from > highest) return highest
    return Math.max(from, end + margin() - height())
  }
  const onScreen = ({ row }: Placed, at: number) => row >= at && row < at + height()
  /** Puts row `row` of the column at the top. The cursor holds the place, or a line on screen when the cursor is not. */
  const holdAt = (row: number, key: string): Place["hold"] => {
    const at = clampTop(row)
    const target = find(key)
    const held = target && onScreen(target, at) ? target : column().at(at + 1)
    return { key: held?.item.key ?? "", at: (held?.row ?? 0) - at }
  }

  const goTo = (target: Placed | undefined, { align = "near", from = top(), side }: { align?: Align; from?: number; side?: Side } = {}) => {
    if (!target) return
    update({ cursor: target.item.key, anchor: undefined, side: side ?? naturalSide(target.item), hold: holdAt(showing(target, align, from), target.item.key) })
  }
  const nearest = (row: number, by: 1 | -1, fits: (item: Item) => boolean = isStop): Placed | undefined => {
    for (const way of [by, by === 1 ? -1 : 1] as const) for (const placed of column().walk(row, way)) if (fits(placed.item)) return placed
    return undefined
  }
  /** The next block after the cursor that `fits`. */
  const following = (by: 1 | -1, fits: (item: Item) => boolean): Placed | undefined => {
    const from = cursor()
    for (const placed of column().walk(from?.row ?? 0, by)) if (placed.item.key !== from?.item.key && fits(placed.item)) return placed
    return undefined
  }

  /** Extends the span toward `row`, or by one line without it. A span stays on one side and between two gaps, because
   *  lines that the diff leaves out cannot be quoted. */
  const extend = (by: 1 | -1, row?: number) => {
    const from = cursor()
    if (from?.item.kind !== "line") { goTo(row === undefined ? following(by, isStop) : nearest(row, by)); return }
    const { side } = place()
    const anchor = place().anchor ?? from.item.key
    let reached: Placed | undefined
    for (const placed of column().walk(from.row, by)) {
      const { item } = placed
      if (item.key === from.item.key || item.kind === "comment" || item.kind === "editor") continue
      if (item.kind !== "line") break
      if (row !== undefined && (by === 1 ? placed.row > row : placed.row + item.height <= row)) break
      if (item.entry.row[side] === undefined) continue
      reached = placed
      if (row === undefined) break
    }
    update({ anchor })
    if (reached) update({ cursor: reached.item.key, hold: holdAt(showing(reached, "near", top()), reached.item.key) })
  }

  const step = (by: 1 | -1) => goTo(following(by, isStop))
  const page = (rows: number, extending: boolean) => {
    const by = rows > 0 ? 1 : -1
    const target = Math.max(0, Math.min((cursor()?.row ?? 0) + rows, column().rows - 1))
    if (extending) { extend(by, target); return }
    const found = nearest(target, by)
    // One long line can be taller than the screen. The view then moves over it, and the cursor stays.
    if (found?.item.key === cursorKey()) update({ hold: holdAt(top() + rows, cursorKey()) })
    else goTo(found, { from: clampTop(top() + rows) })
  }
  /** Scrolls the view. With `follow`, the cursor moves only as far as it must to stay on screen. */
  const scrollBy = (rows: number, follow: boolean) => {
    const at = clampTop(top() + rows)
    const current = cursor()
    const seen = (placed: Placed) => placed.row >= at + (placed.item.kind === "file" ? 0 : 1) && placed.row + placed.item.height <= at + height()
    if (!follow || !current || seen(current)) { update({ hold: holdAt(at, place().cursor) }); return }
    const by = current.row <= at ? 1 : -1
    for (const placed of column().walk(by === 1 ? at : at + height() - 1, by)) {
      if (!isStop(placed.item) || !seen(placed)) { if (onScreen(placed, at)) continue; else break }
      update({ cursor: placed.item.key, side: naturalSide(placed.item), hold: { key: placed.item.key, at: placed.row - at } })
      return
    }
    update({ hold: holdAt(at, "") })
  }
  /** Brings a block into view together with the cursor's line above it, when both fit. */
  const revealUnder = (key: string) => {
    const under = column().get(key)
    const line = cursor()
    if (!under || !line) return
    const end = under.row + under.item.height
    const fits = end - line.row <= height() - 1
    const from = Math.max(top(), end - height())
    update({ hold: holdAt(Math.min(from, fits ? line.row - 1 : under.row - 1), line.item.key) })
  }

  const span = createMemo(() => {
    const { cursor: end, anchor, side } = place()
    const to = column().get(end)
    const from = column().get(anchor ?? end)
    if (to?.item.kind !== "line" || from?.item.kind !== "line") return undefined
    const [first, last] = from.row <= to.row ? [from, to] : [to, from]
    return { first, last, side, extended: anchor !== undefined }
  })
  /** The lines of the span on its side. */
  const spanLines = (): readonly LineItem[] => {
    const found = span()
    if (!found) return []
    const lines: LineItem[] = []
    for (const { item, row } of column().walk(found.first.row, 1)) {
      if (row > found.last.row) break
      if (item.kind === "line" && item.entry.row[found.side] !== undefined) lines.push(item)
    }
    return lines
  }
  const inSpan = (item: LineItem): boolean => {
    const found = span()
    const row = found?.extended && item.entry.row[found.side] !== undefined ? column().get(item.key)?.row : undefined
    return found !== undefined && row !== undefined && row >= found.first.row && row <= found.last.row
  }

  const bookmark = (): Bookmark | undefined => {
    const current = cursor()
    return current && { section: current.item.key.slice(0, current.item.key.indexOf("\0") + 1), line: current.item.kind === "line" ? current.item.entry.row : undefined, at: current.row - top() }
  }
  /** Puts the cursor on the bookmarked line, wherever it is now, at the screen row where it was. When the line is gone,
   *  the line at its number stands for it. */
  const restore = ({ section, line, at }: Bookmark) => {
    const items = column().itemsFor(section)
    const number = line?.new ?? line?.old ?? 0
    const distance = (item: LineItem) => Math.abs((item.entry.row.new ?? item.entry.row.old ?? 0) - number)
    const closest = (among: readonly LineItem[]) => among.toSorted((a, b) => distance(a) - distance(b))[0]
    const lines = line ? items.filter((item) => item.kind === "line") : []
    const found = closest(lines.filter((item) => item.entry.row.text === line?.text)) ?? closest(lines) ?? items[0]
    const cursorAt = found?.key ?? start().cursor
    update({ cursor: cursorAt, anchor: undefined, hold: { key: cursorAt, at } })
  }

  return { top, cursor, cursorKey, place, goTo, following, nearest, step, page, extend, scrollBy, revealUnder, span, spanLines, inSpan, bookmark, restore,
    reset: () => setPlaces(new Map()),
    setAnchor: (anchor: string | undefined) => update({ anchor }),
    select: (anchor: string, end: string, side: Side) => update({ anchor, cursor: end, side }),
    /** Keeps the cursor's block at screen row `at` through the next change. */
    holdCursor: (key: string, at: number) => update({ cursor: key, anchor: undefined, hold: { key, at } }),
    first: () => goTo(nearest(0, 1), { from: 0 }),
    last: () => goTo(nearest(column().rows - 1, -1)),
  }
}
