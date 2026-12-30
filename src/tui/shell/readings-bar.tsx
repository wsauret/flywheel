/** @jsxImportSource @opentui/solid */

import { StyledText, type BoxRenderable, type MouseEvent } from "@opentui/core"
import { createMemo, createSignal, For, onCleanup } from "solid-js"
import type { HeaderReadingAction } from "../../protocol/protocol-module.js"
import { bindStyledTextContent } from "../context/find/reactive-text.js"
import { useTheme } from "../context/theme.js"
import type { HeaderDisplay } from "../hooks/state/create-header-display.js"
import { READING_DOT, READING_PADDING } from "../components/chrome/header-layout.js"
import { readingChunks, readingColumns } from "../components/chrome/reading-text.js"

/** How far the pointer moves before a press on a reading becomes a drag. */
const DRAG_THRESHOLD = 2
/** The blank row and the text row: everything above the rule is the target. */
const TARGET_ROWS = 2

interface Slot {
  readonly id: string
  readonly width: number
}

/** A press on a reading, which becomes a drag when the pointer moves. */
interface Gesture {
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

/** The place among the other readings whose left edge is nearest to the dragged one. */
function placeAt(gesture: Gesture, x: number): number {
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

/** The right part of the terminal header: the readings. A drag of a reading
 *  moves it, shows the new order while it runs, and saves once, on release. A
 *  press without a drag runs the reading's action on release, except while the
 *  header editor is open (PI-INTERACTION-232). Mount it only with a reading to draw. */
export function ReadingsBar(props: {
  readonly header: Pick<HeaderDisplay, "drawn" | "editing" | "move" | "preview" | "save">
  /** Runs a reading's action. `left` is the first column of its block. */
  readonly onAct: (action: HeaderReadingAction, left: number) => void
}) {
  const { theme } = useTheme()
  const [gesture, setGesture] = createSignal<Gesture>()
  let bar: BoxRenderable | undefined
  const rows = createMemo(() => new Map(props.header.drawn().map((row) => [row.id, row])))
  const ids = createMemo(() => props.header.drawn().map(({ id }) => id))
  const slots = (): readonly Slot[] => props.header.drawn().map((row) => ({ id: row.id, width: readingColumns(row) + 2 * READING_PADDING + READING_DOT.length }))
  /** What a press on a reading does now. */
  const actionOf = (id: string) => props.header.editing() ? undefined : rows().get(id)?.action

  function press(id: string, event: MouseEvent): void {
    event.stopPropagation()
    if (event.button !== 0) return
    const all = slots()
    const from = all.findIndex((slot) => slot.id === id)
    // The screen shows a reading that left until the next frame, and its block can no longer end a gesture.
    if (from === -1) return
    setGesture({
      id, startX: event.x, from, to: from, dragging: false,
      left: all.slice(0, from).reduce((sum, { width }) => sum + width, 0),
      others: all.filter((slot) => slot.id !== id),
    })
  }

  function follow(event: MouseEvent): Gesture | undefined {
    const current = gesture()
    if (current === undefined) return undefined
    event.stopPropagation()
    if (!current.dragging && Math.abs(event.x - current.startX) < DRAG_THRESHOLD) return current
    const next = { ...current, dragging: true, to: placeAt(current, event.x) }
    setGesture(next)
    props.header.preview(moveOf(next))
    return next
  }

  const moveOf = (current: Gesture) => props.header.move(current.id, current.others.map(({ id }) => id), current.to)

  function release(event: MouseEvent): void {
    const current = follow(event)
    if (current === undefined) return
    setGesture(undefined)
    if (current.dragging) {
      if (current.to === current.from) props.header.preview(undefined)
      else void props.header.save(moveOf(current))
      return
    }
    // A press that left the header upright, such as toward the transcript, is not a choice.
    const top = bar?.y ?? 0
    const action = actionOf(current.id)
    if (action !== undefined && event.y >= top && event.y < top + TARGET_ROWS) {
      props.onAct(action, (bar?.x ?? 0) + current.left)
    }
  }

  const onMouse = (event: MouseEvent): void => {
    if (event.type === "drag") follow(event)
    else if (event.type === "drag-end" || event.type === "up") release(event)
  }

  function Block(block: { readonly id: string; readonly first: boolean }) {
    // eslint-disable-next-line solid/reactivity -- a block is keyed by its reading, so its id never changes
    const id = block.id
    // A gesture ends with its block, because the release then goes elsewhere.
    onCleanup(() => {
      if (gesture()?.id !== id) return
      setGesture(undefined)
      props.header.preview(undefined)
    })
    const [hovered, setHovered] = createSignal(false)
    const dragged = () => { const current = gesture(); return current?.id === id && current.dragging }
    const content = createMemo(() => {
      // The row can leave the map one step before its block unmounts.
      const row = rows().get(id)
      return new StyledText(row === undefined ? [] : readingChunks(row, theme, dragged() ? theme.primary : undefined))
    })
    return (
      <box flexDirection="row" height={TARGET_ROWS} flexShrink={0} selectable={false}
        onMouseDown={(event) => press(id, event)} onMouseOver={() => setHovered(true)} onMouseOut={() => setHovered(false)}>
        {/* The dot of the first reading is hidden, not unmounted, because a drag that started on it ends with its element. */}
        <box visible={!block.first} paddingTop={1} flexShrink={0}><text selectable={false} fg={theme.text}>{READING_DOT}</text></box>
        {/* A margin, not padding, so the highlight leaves the blank row out while a press there still counts. */}
        <box marginTop={1} paddingLeft={READING_PADDING} paddingRight={READING_PADDING} flexShrink={0}
          backgroundColor={hovered() && actionOf(id) !== undefined ? theme.backgroundRaised : undefined}>
          <text ref={bindStyledTextContent(content)} selectable={false} wrapMode="none" />
        </box>
      </box>
    )
  }

  const columns = createMemo(() => slots().reduce((sum, { width }) => sum + width, 0) - READING_DOT.length)
  return (
    <box ref={(element: BoxRenderable) => { bar = element }} flexDirection="column" flexShrink={0} width={columns()} onMouse={onMouse}>
      <box flexDirection="row" height={TARGET_ROWS}>
        <For each={ids()}>{(id, index) => <Block id={id} first={index() === 0} />}</For>
      </box>
      <text selectable={false} fg={theme.text} overflow="hidden" wrapMode="none">{"─".repeat(columns())}</text>
    </box>
  )
}
