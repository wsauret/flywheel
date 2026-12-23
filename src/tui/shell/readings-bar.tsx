/** @jsxImportSource @opentui/solid */

import { StyledText, type BoxRenderable, type MouseEvent } from "@opentui/core"
import { createMemo, createSignal, For, onCleanup, Show, type Accessor } from "solid-js"
import type { HeaderRow } from "../../protocol/client/session/header/header-composition.js"
import type { HeaderReadingAction } from "../../protocol/protocol-module.js"
import { bindStyledTextContent } from "../context/find/reactive-text.js"
import { useTheme } from "../context/theme.js"
import type { HeaderDisplay } from "../hooks/state/create-header-display.js"
import { LINE_WIDTH, READING_DOT, READING_PADDING } from "../components/chrome/header-layout.js"
import { readingChunks, readingColumns } from "../components/chrome/reading-text.js"

/** How far the pointer moves before a press on a reading becomes a drag. */
const DRAG_THRESHOLD = 2
/** The blank row and the text row: everything above the rule is the target. */
const TARGET_ROWS = 2

interface Slot {
  readonly id: string
  readonly width: number
}

type Gesture =
  | { readonly kind: "line"; readonly tabsShown: number }
  | {
    readonly kind: "reading"
    readonly id: string
    readonly startX: number
    /** The column of the reading at the press, from the first reading. */
    readonly left: number
    /** The other readings as they were at the press, so a value that changes
     *  during the drag does not move the places to drop at. */
    readonly others: readonly Slot[]
    readonly from: number
    readonly to: number
    readonly dragging: boolean
  }

type ReadingGesture = Extract<Gesture, { readonly kind: "reading" }>

/** The place among the other readings whose left edge is nearest to the dragged one. */
function placeAt(gesture: ReadingGesture, x: number): number {
  const left = gesture.left + x - gesture.startX
  let edge = 0
  let nearest = { index: 0, distance: Math.abs(left) }
  for (const [index, { width }] of gesture.others.entries()) {
    edge += width
    const distance = Math.abs(edge - left)
    if (distance < nearest.distance) nearest = { index: index + 1, distance }
  }
  return nearest.index
}

/** The right part of the terminal header: the line that shares the row with
 *  the tabs, and the readings. A drag of a reading moves it, and a press
 *  without a drag runs its action on release (PI-INTERACTION-232). A drag of
 *  the line sets how many whole tabs always show (PI-INTERACTION-235). Each
 *  drag shows its result while it runs and saves once, on release. */
export function ReadingsBar(props: {
  readonly header: Pick<HeaderDisplay, "drawn" | "layout" | "tabsLeftOf" | "move" | "preview" | "save">
  /** The column where this bar's row starts, so a pointer column maps to a tab count. */
  readonly rowStart: number
  /** Runs a reading's action. `left` is the first column of its block. */
  readonly onAct: (action: HeaderReadingAction, left: number) => void
}) {
  const { theme } = useTheme()
  const [gesture, setGesture] = createSignal<Gesture>()
  const [lineHovered, setLineHovered] = createSignal(false)
  let bar: BoxRenderable | undefined
  const rows = createMemo(() => new Map(props.header.drawn().map((row) => [row.id, row])))
  const ids = createMemo(() => props.header.drawn().map(({ id }) => id))
  const slots = (): readonly Slot[] => props.header.drawn().map((row) => ({ id: row.id, width: readingColumns(row) + 2 * READING_PADDING + READING_DOT.length }))
  const draggedId = () => {
    const current = gesture()
    return current?.kind === "reading" && current.dragging ? current.id : undefined
  }

  /** Drops a gesture whose target left the screen, because its release then goes elsewhere. */
  function cancel(target: (current: Gesture) => boolean): void {
    const current = gesture()
    if (current === undefined || !target(current)) return
    setGesture(undefined)
    props.header.preview(undefined)
  }

  function pressReading(id: string, event: MouseEvent): void {
    event.stopPropagation()
    if (event.button !== 0) return
    const all = slots()
    const from = all.findIndex((slot) => slot.id === id)
    setGesture({
      kind: "reading", id, startX: event.x, from, to: from, dragging: false,
      left: all.slice(0, from).reduce((sum, { width }) => sum + width, 0),
      others: all.filter((slot) => slot.id !== id),
    })
  }

  function pressLine(event: MouseEvent): void {
    event.stopPropagation()
    if (event.button === 0) setGesture({ kind: "line", tabsShown: props.header.layout().tabsShown })
  }

  function follow(event: MouseEvent): Gesture | undefined {
    const current = gesture()
    if (current === undefined) return undefined
    event.stopPropagation()
    if (current.kind === "line") {
      props.header.preview({ kind: "tabs", count: props.header.tabsLeftOf(event.x - props.rowStart) })
      return current
    }
    if (!current.dragging && Math.abs(event.x - current.startX) < DRAG_THRESHOLD) return current
    const next = { ...current, dragging: true, to: placeAt(current, event.x) }
    setGesture(next)
    props.header.preview(moveOf(next))
    return next
  }

  const moveOf = (current: ReadingGesture) => props.header.move(current.id, current.others.map(({ id }) => id), current.to)

  function release(event: MouseEvent): void {
    const current = follow(event)
    if (current === undefined) return
    setGesture(undefined)
    if (current.kind === "line") {
      const count = props.header.layout().tabsShown
      if (count === current.tabsShown) props.header.preview(undefined)
      else void props.header.save({ kind: "tabs", count })
      return
    }
    if (current.dragging) {
      if (current.to === current.from) props.header.preview(undefined)
      else void props.header.save(moveOf(current))
      return
    }
    // A press that left the header upright, such as toward the transcript, is not a choice.
    const top = bar?.y ?? 0
    const action = rows().get(current.id)?.action
    if (action !== undefined && event.y >= top && event.y < top + TARGET_ROWS) {
      props.onAct(action, (bar?.x ?? 0) + LINE_WIDTH + current.left)
    }
  }

  const onMouse = (event: MouseEvent): void => {
    if (event.type === "drag") follow(event)
    else if (event.type === "drag-end" || event.type === "up") release(event)
  }

  function Line() {
    onCleanup(() => cancel(({ kind }) => kind === "line"))
    const color = () => lineHovered() || gesture()?.kind === "line" ? theme.primary : theme.textSubtle
    return (
      <box width={LINE_WIDTH} height={TARGET_ROWS} paddingTop={1} flexShrink={0} selectable={false}
        onMouseDown={pressLine} onMouseOver={() => setLineHovered(true)} onMouseOut={() => setLineHovered(false)}>
        <text selectable={false} fg={color()}>│</text>
      </box>
    )
  }

  function Block(block: { readonly id: string; readonly first: boolean }) {
    // eslint-disable-next-line solid/reactivity -- a block is keyed by its reading, so its id never changes
    const id = block.id
    onCleanup(() => cancel((current) => current.kind === "reading" && current.id === id))
    const [hovered, setHovered] = createSignal(false)
    // The row can leave the map one step before its block unmounts.
    const row: Accessor<HeaderRow | undefined> = () => rows().get(id)
    const content = createMemo(() => {
      const current = row()
      return new StyledText(current === undefined ? [] : readingChunks(current, theme, draggedId() === id ? theme.primary : theme.text))
    })
    return (
      <box flexDirection="row" height={TARGET_ROWS} flexShrink={0} selectable={false}
        onMouseDown={(event) => pressReading(id, event)} onMouseOver={() => setHovered(true)} onMouseOut={() => setHovered(false)}>
        <Show when={!block.first}>
          <box paddingTop={1} flexShrink={0}><text selectable={false} fg={theme.text}>{READING_DOT}</text></box>
        </Show>
        <box paddingTop={1} paddingLeft={READING_PADDING} paddingRight={READING_PADDING} flexShrink={0}
          backgroundColor={hovered() && row()?.action !== undefined ? theme.backgroundRaised : undefined}>
          <text ref={bindStyledTextContent(content)} wrapMode="none" />
        </box>
      </box>
    )
  }

  const columns = createMemo(() => LINE_WIDTH + slots().reduce((sum, { width }) => sum + width, 0) - (slots().length > 0 ? READING_DOT.length : 0))
  return (
    <box ref={(element: BoxRenderable) => { bar = element }} flexDirection="column" flexShrink={0} width={columns()} onMouse={onMouse}>
      <box flexDirection="row" height={TARGET_ROWS}>
        <Line />
        <For each={ids()}>{(id, index) => <Block id={id} first={index() === 0} />}</For>
      </box>
      <text selectable={false} fg={theme.text} overflow="hidden" wrapMode="none">{"─".repeat(columns())}</text>
    </box>
  )
}
