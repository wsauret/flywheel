/** @jsxImportSource @opentui/solid */

import type { MouseEvent } from "@opentui/core"
import type { Accessor } from "solid-js"
import { createEffect, createMemo, createSignal, on, untrack } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { fitSessionTabTitle } from "../../../protocol/runtime/app-service-types.js"
import { projectColor } from "../../context/theme/project-color.js"
import { BOLD } from "../../terminal/text-attributes.js"
import { truncateToWidth } from "../../terminal/text.js"
import { CellColumn, type CellColumnState, type Gutter } from "./cell-column.js"
import { ARROW_WIDTH, NEW_TAB_WIDTH, SWITCH_WIDTH, switchPlaceColumns, TAB_GAP, TAB_WIDTH, wholeTabs } from "./header-layout.js"
import type { TuiTheme } from "../../context/theme/tui-theme.js"
import { MARK_GLYPHS, markColor, type ChatMark } from "../notices/chat-marks.js"

/** What the tab bar draws for one tab. */
export interface TabPresentation {
  id: string
  title: string
  /** Present only when tabs belong to more than one project. */
  readonly colorSlot?: number | undefined
  isForeground: boolean
  // Runner is currently processing a chat turn.
  isBusy: boolean
  // What the session holds for the person: a question, a stop, or unread
  // messages. Absent when it holds nothing.
  mark?: ChatMark
}

interface TabsBarProps {
  tabs: Accessor<readonly TabPresentation[]>
  availableWidth: Accessor<number>
  theme: TuiTheme
  onActivate: (id: string) => void
  onNewTab: () => void
  onReorder?: (id: string, beforeId: string | null) => void
}

const TAB_FRAME = 2
// Reserved label-width slack so the centered title has >=2 cols of left padding,
// enough for the gutter glyph plus a 1-char gap when present.
const GUTTER_SLOT = 4
const ARROW_LEFT = "‹"
const ARROW_RIGHT = "›"
const DRAG_GLYPH = "↔"
const INSERT_GLYPH = "│"
const DRAG_THRESHOLD = 2

interface TabLayout {
  tab: TabPresentation
  title: string
}

type Cell = CellColumnState & { key: string }


interface Layout {
  items: TabLayout[]
  hasOverflow: boolean
  /** Zero when no whole tab fits; the switcher then takes the tabs' place. */
  visibleCount: number
}
interface DragState {
  readonly sessionId: string
  readonly startX: number
  readonly startIndex: number
  readonly minIndex: number
  readonly maxIndex: number
  readonly active: boolean
  readonly beforeId: string | null
}

function layoutTabs(tabs: readonly TabPresentation[], available: number): Layout {
  if (tabs.length === 0) return { items: [], hasOverflow: false, visibleCount: 0 }
  const labelMax = Math.max(1, TAB_WIDTH - TAB_FRAME - GUTTER_SLOT)
  const items = tabs.map((tab) => {
    const prefix = truncateToWidth(tab.title, labelMax, "")
    return { tab, title: fitSessionTabTitle(tab.title, prefix.length) }
  })
  const visibleCount = wholeTabs(available, tabs.length)
  return { items, hasOverflow: visibleCount < tabs.length, visibleCount }
}

interface AppendTabCellsInput {
  item: TabLayout
  colorSlot: number | undefined
  index: number
  items: readonly TabLayout[]
  state: DragState | null
  theme: TuiTheme
  onActivate: (id: string) => void
  startTabDrag: (id: string, event: MouseEvent) => void
}

function appendTabCells(result: Cell[], input: AppendTabCellsInput): void {
  if (input.index > 0) result.push(tabGapCell(input))
  result.push(tabCell(input))
}

function tabGapCell(input: AppendTabCellsInput): Cell {
  const marker = input.state?.active === true && input.item.tab.id === input.state.sessionId
  return {
    key: `gap-${input.index}`,
    width: TAB_GAP,
    text: marker ? INSERT_GLYPH : "",
    textFg: marker ? input.theme.primary : input.theme.textSubtle,
    textCentered: false,
    barColor: marker ? input.theme.primary : input.theme.border,
    leftBreak: !marker && input.items[input.index - 1]?.tab.isForeground === true,
    rightBreak: !marker && input.item.tab.isForeground,
  }
}

function tabCell(input: AppendTabCellsInput): Cell {
  const tab = input.item.tab
  const isFg = tab.isForeground
  const dragging = input.state?.active === true && input.state.sessionId === tab.id
  const { theme } = input
  const color = projectColor(theme, input.colorSlot)
  return {
    key: `tab-${tab.id}`,
    width: TAB_WIDTH,
    text: input.item.title,
    textFg: dragging ? theme.primary : color ?? (isFg ? theme.text : theme.textMuted),
    textFgHover: !isFg && !color ? theme.text : undefined,
    textAttributes: isFg ? BOLD : undefined,
    textAttributesHover: !isFg && color ? BOLD : undefined,
    textCentered: true,
    paddingLeft: 1,
    paddingRight: 1,
    barColor: dragging || isFg ? theme.primary : theme.border,
    leftBreak: false,
    rightBreak: false,
    gutter: tabGutter(tab, dragging, theme),
    // Unread messages mark a working tab beside its spinner, so the tab
    // still says that its agent works (PI-INTERACTION-188).
    badge: tab.mark === "unread" ? { char: MARK_GLYPHS.unread, fg: markColor(theme, "unread") } : undefined,
    onClick: () => input.onActivate(tab.id),
    onMouseDown: (event) => input.startTabDrag(tab.id, event),
  }
}

function tabGutter(tab: TabPresentation, dragging: boolean, theme: TuiTheme): Gutter | undefined {
  if (dragging) return { kind: "glyph", char: DRAG_GLYPH, fg: theme.primary }
  if (tab.mark !== undefined && tab.mark !== "unread") return { kind: "glyph", char: MARK_GLYPHS[tab.mark], fg: markColor(theme, tab.mark) }
  return tab.isBusy ? { kind: "spinner", fg: tab.isForeground ? theme.text : theme.textMuted } : undefined
}

/** One arrow of the switcher. It rests when the chat in front is the only one. */
function switchArrow(text: string, target: TabPresentation | undefined, theme: TuiTheme, onActivate: (id: string) => void): Partial<Cell> {
  const rests = target === undefined || target.isForeground
  return {
    text,
    textCentered: true,
    textFg: rests ? theme.textMuted : theme.text,
    ...(rests ? {} : { textFgHover: theme.primary, onClick: () => onActivate(target.id) }),
  }
}

export function TabsBar(props: TabsBarProps) {
  const [dragState, setDragState] = createSignal<DragState | null>(null)
  const previewTabs = createMemo(() => {
    const state = dragState()
    const tabs = props.tabs()
    if (!state?.active) return tabs
    const dragged = tabs.find((tab) => tab.id === state.sessionId)
    if (!dragged) return tabs
    const without = tabs.filter((tab) => tab.id !== state.sessionId)
    const targetIndex = state.beforeId === null ? without.length : without.findIndex((tab) => tab.id === state.beforeId)
    if (targetIndex === -1) return tabs
    return [...without.slice(0, targetIndex), dragged, ...without.slice(targetIndex)]
  })
  const layout = createMemo(() => layoutTabs(previewTabs(), props.availableWidth()))
  // Hover and renderable identity follow semantic cells so width changes cannot
  // reuse a tab's interaction binding for an arrow or other chrome.
  const [scrollAnchor, setScrollAnchor] = createSignal(0)
  const [hoveredKey, setHoveredKey] = createSignal<string | null>(null)
  const visibleCount = createMemo(() => layout().visibleCount)
  const startIndex = createMemo(() => {
    const max = Math.max(0, previewTabs().length - visibleCount())
    return Math.max(0, Math.min(scrollAnchor(), max))
  })

  // The foreground tab must stay in the visible window. Its slot and the window
  // size are the only triggers, so a manual arrow or wheel scroll can still move
  // the window away from it until the foreground, the order, or the width changes.
  const foregroundIndex = createMemo(() => previewTabs().findIndex((t) => t.isForeground))
  createEffect(on([foregroundIndex, visibleCount], ([fgIdx, count]) => {
    if (fgIdx === -1 || count === 0) return
    untrack(() => {
      const start = startIndex()
      if (fgIdx < start) setScrollAnchor(fgIdx)
      else if (fgIdx >= start + count) setScrollAnchor(fgIdx - count + 1)
    })
  }))

  const visibleItems = createMemo(() => layout().items.slice(startIndex(), startIndex() + visibleCount()))
  // A chat update also publishes its project. Repaint only for a new preset.
  const visibleSlots = createMemo(() => visibleItems().map(({ tab }) => tab.colorSlot), [], {
    equals: (a, b) => a.length === b.length && a.every((slot, i) => slot === b[i]),
  })
  const canScrollLeft = createMemo(() => startIndex() > 0)
  const canScrollRight = createMemo(() => startIndex() + visibleCount() < previewTabs().length)
  const scrollLeft = () => { if (canScrollLeft()) setScrollAnchor(startIndex() - 1) }
  const scrollRight = () => { if (canScrollRight()) setScrollAnchor(startIndex() + 1) }

  createEffect(() => {
    const state = dragState()
    if (state && !props.tabs().some((tab) => tab.id === state.sessionId)) setDragState(null)
  })

  const beforeIdForDrag = (state: DragState, currentX: number): string | null => {
    const tabs = props.tabs()
    const without = tabs.filter((tab) => tab.id !== state.sessionId)
    const rawTarget = Math.round((state.startIndex * (TAB_WIDTH + TAB_GAP) + currentX - state.startX) / (TAB_WIDTH + TAB_GAP))
    const targetIndex = Math.max(state.minIndex, Math.min(state.maxIndex, rawTarget))
    return without[targetIndex]?.id ?? null
  }

  // The mouse hits the cells of the last drawn frame, so a press can reach a tab that has already left.
  const activate = (id: string): void => {
    if (props.tabs().some((tab) => tab.id === id)) props.onActivate(id)
  }

  const startTabDrag = (sessionId: string, event: MouseEvent): void => {
    const tabs = props.tabs()
    const index = tabs.findIndex((tab) => tab.id === sessionId)
    if (!props.onReorder || index === -1 || tabs.length < 2) return
    const visibleStart = startIndex()
    const visibleEnd = Math.min(tabs.length - 1, visibleStart + visibleItems().length - 1)
    setDragState({ sessionId, startX: event.x, startIndex: index, minIndex: visibleStart, maxIndex: visibleEnd, active: false, beforeId: null })
    event.stopPropagation()
  }

  const updateTabDrag = (event: MouseEvent): void => {
    const state = dragState()
    if (!state) return
    const active = state.active || Math.abs(event.x - state.startX) >= DRAG_THRESHOLD
    setDragState({ ...state, active, beforeId: active ? beforeIdForDrag(state, event.x) : state.beforeId })
    event.stopPropagation()
  }

  const finishTabDrag = (event: MouseEvent): void => {
    const state = dragState()
    if (!state) return
    const finalState = state.active ? { ...state, beforeId: beforeIdForDrag(state, event.x) } : state
    setDragState(null)
    event.stopPropagation()
    if (!finalState.active) return
    const tabs = props.tabs()
    const currentIndex = tabs.findIndex((tab) => tab.id === finalState.sessionId)
    const without = tabs.filter((tab) => tab.id !== finalState.sessionId)
    const targetIndex = finalState.beforeId === null ? without.length : without.findIndex((tab) => tab.id === finalState.beforeId)
    if (currentIndex === -1 || targetIndex === -1 || currentIndex === targetIndex) return
    props.onReorder?.(finalState.sessionId, finalState.beforeId)
  }

  const handleTabBarMouse = (event: MouseEvent): void => {
    if (event.type === "scroll" && layout().hasOverflow && visibleCount() > 0) {
      const direction = event.scroll?.direction
      if (direction === "left") scrollLeft()
      else if (direction === "right") scrollRight()
      else return
      event.stopPropagation()
    } else if (event.type === "drag" || event.type === "move" || event.type === "over") updateTabDrag(event)
    else if (event.type === "drag-end" || event.type === "up") finishTabDrag(event)
  }

  /** Non-tab chrome (gaps, arrows, "+", trailing filler) shares one base shape;
   *  each cell states only what distinguishes it. */
  const chromeCell = (key: string, width: number, overrides: Partial<Cell> = {}): Cell => ({
    key,
    width,
    text: "",
    textFg: props.theme.textSubtle,
    textCentered: false,
    barColor: props.theme.border,
    leftBreak: false,
    rightBreak: false,
    ...overrides,
  })

  /** The switcher that takes the tabs' place when no whole tab fits
   *  (PI-INTERACTION-235). It moves through the chats as the tab keys do. */
  const switcherCells = (): Cell[] => {
    const neighbor = (step: 1 | -1) => previewTabs().at((foregroundIndex() + step) % previewTabs().length)
    return [
      chromeCell("switch-previous", SWITCH_WIDTH, switchArrow(ARROW_LEFT, neighbor(-1), props.theme, activate)),
      chromeCell("switch-place", switchPlaceColumns(previewTabs().length), { text: `${foregroundIndex() + 1}/${previewTabs().length}`, textFg: props.theme.text, textCentered: true }),
      chromeCell("switch-next", SWITCH_WIDTH, switchArrow(ARROW_RIGHT, neighbor(1), props.theme, activate)),
    ]
  }

  // Replacing a cell leaves a no-hit interval between frames and loses drag
  // capture. Stable semantic keys preserve controls while their positions change,
  // and Key leaves a column its last cell until the column itself leaves.
  const cells = createMemo<Cell[]>(() => {
    const items = visibleItems()
    const hasOverflow = layout().hasOverflow
    const state = dragState()
    const result: Cell[] = []
    for (let i = 0; i < items.length; i++) {
      const item = items[i]
      if (item) appendTabCells(result, { item, colorSlot: visibleSlots()[i], index: i, items, state, theme: props.theme, onActivate: activate, startTabDrag })
    }
    const switcher = hasOverflow && items.length === 0
    if (switcher) result.push(...switcherCells())
    else if (hasOverflow) {
      result.push(
        chromeCell("gap-pre-left-arrow", TAB_GAP, { leftBreak: items[items.length - 1]?.tab.isForeground === true }),
        chromeCell("arrow-left", ARROW_WIDTH, {
          text: ARROW_LEFT,
          textFg: canScrollLeft() ? props.theme.text : props.theme.textMuted,
          onClick: scrollLeft,
        }),
        chromeCell("gap-between-arrows", TAB_GAP),
        chromeCell("arrow-right", ARROW_WIDTH, {
          text: ARROW_RIGHT,
          textFg: canScrollRight() ? props.theme.text : props.theme.textMuted,
          onClick: scrollRight,
        }),
      )
    }
    // "+" new-tab affordance. Sits after the arrows in overflow mode, after the
    // last tab otherwise. The leading gap carries the right-side break when
    // the last visible tab is the foreground (non-overflow case); in overflow
    // mode that break already lives in gap-pre-left-arrow.
    const lastIsActive = items.length > 0 && items[items.length - 1]?.tab.isForeground === true
    if (!switcher) result.push(chromeCell("gap-pre-new-tab", TAB_GAP, { leftBreak: lastIsActive && !hasOverflow }))
    result.push(
      chromeCell("new-tab", NEW_TAB_WIDTH, {
        text: "+",
        textFg: props.theme.text,
        textFgHover: props.theme.primary,
        textAttributes: BOLD,
        textCentered: true,
        onClick: () => props.onNewTab(),
      }),
    )
    // The assembled row must never exceed availableWidth: the container clips
    // overflow from the right and the rightmost functional cell is the "+"
    // new-tab affordance.
    const aw = props.availableWidth()
    const used = result.reduce((acc, c) => acc + c.width, 0)
    const trailingWidth = Math.max(0, aw - used)
    if (trailingWidth > 0) result.push(chromeCell("trailing", trailingWidth))
    return result
  })
  return (
    <box flexDirection="row" overflow="hidden" flexShrink={1} onMouse={handleTabBarMouse}>
      <Key each={cells()} by="key">
        {(cell) => (
          <CellColumn
            cell={cell}
            hovered={() => hoveredKey() === cell().key}
            onHover={(hovered) => setHoveredKey((current) => hovered ? cell().key : (current === cell().key ? null : current))}
          />
        )}
      </Key>
    </box>
  )
}
