/** @jsxImportSource @opentui/solid */

import { createContext, createMemo, Show, useContext, type JSX } from "solid-js"
import { useTheme } from "@tui/context/theme"
import { Button } from "@tui/components/controls/button"
import { OpaqueBox } from "@tui/components/layout/opaque-box"
import { BOLD } from "@tui/terminal/text-attributes"
import { displayWidth, truncateToWidth } from "@tui/terminal/text"
import { createReadingMarks, type FrameReading } from "./reading-view.js"

const MODAL_SIDE_PADDING = 2
/** The rows of the frame around its body: the border, the padding, and the title. */
export const MODAL_FRAME_CHROME_ROWS = 5
const TERMINAL_VERTICAL_MARGIN_ROWS = 2
/** The columns of the top border that its words leave free: two at each end, and the space around the words. */
const BORDER_WORDS_INSET = 6
export const MODAL_FRAME_HORIZONTAL_INSET = 2 * (1 + MODAL_SIDE_PADDING)
/** The columns between the title row's content and the close affordance,
 *  the same for every caller, so the close affordance never touches a
 *  title, a control, or a caller's own text. */
const CLOSE_GAP = 2
/** The columns that the close affordance takes on the title row, with its
 *  gap. A caller that fits its own title content to the row leaves them. */
export const MODAL_FRAME_CLOSE_WIDTH = CLOSE_GAP + 1

const ModalContentWidth = createContext<() => number>()

/** The columns inside the nearest {@link ModalFrame}: its width less its
 *  border and side padding. The accessor throws outside a frame. */
export function useModalContentWidth(): () => number {
  const width = useContext(ModalContentWidth)
  return () => {
    if (width === undefined) throw new Error("useModalContentWidth must be used within ModalFrame")
    return width()
  }
}

/** Every session viewer shares this size so layout does not move between them. */
export function sessionViewerBodyHeight(terminalHeight: number): number {
  return Math.max(1, terminalHeight - MODAL_FRAME_CHROME_ROWS - TERMINAL_VERTICAL_MARGIN_ROWS)
}

/** Cover both edges of the parent prompt under the transparent backdrop. */
export function sessionViewerWidth(terminalWidth: number): number {
  return Math.max(34, terminalWidth)
}

/** The columns that the back control of `label` takes on the title row: the
 *  button with its padding, and the column after it. */
export function modalFrameBackWidth(label: string): number {
  return displayWidth(backText(label)) + 3
}

function backText(label: string): string {
  return `‹ ${label}`
}

/** Shared modal chrome with an optional close affordance. Every modal renders
 * inside this frame so chrome changes are a one-file edit. */
export function ModalFrame(props: {
  title: string
  width: number
  /** Optional bounded layout for bodies with a flexible viewport. */
  height?: number
  /** The most rows the frame takes. A body that sets flexShrink gives up
   *  rows first, so a tall body never pushes the footer off screen. */
  maxHeight?: number
  onClose: () => void
  /** Receives bubbled clicks so an editor can finish when the person leaves its field. */
  onMouseDown?: () => void
  closeDisabled?: boolean
  /** Shown on the title row, right-aligned before the close affordance. It
   *  keeps its own width, and the title gives up columns to it, so the
   *  accessory sizes its content to the row. */
  titleAccessory?: JSX.Element
  /** Border + title color override (e.g. model modal scope accent). */
  accentColor?: string
  /** Row gap between frame children; modals with self-spacing bodies use 1. */
  gap?: number
  /** The way back, drawn as a `‹ label` button before the title. It keeps
   *  its label whole, so a caller fits the label to the row with
   *  {@link modalFrameBackWidth}. */
  back?: { label: string; onPress: () => void }
  /** Drawn in place of the title's text, such as styled chits. It gives up
   *  columns before the accessory does. */
  titleContent?: JSX.Element
  /** A write that runs, such as "Saving...". It takes the place in the border where a `ReadingView` of the body says
   *  that its content updates. */
  busy?: string | undefined
  /** The reading behind a body that draws content without it. The border alone says that it is read, or why it failed, so
   *  the body keeps its rows. A body that is one reading uses `ReadingView`. */
  reading?: FrameReading | undefined
  children: JSX.Element
}) {
  const { theme } = useTheme()
  const accent = () => props.accentColor ?? theme.primary
  const contentWidth = createMemo(() => props.width - MODAL_FRAME_HORIZONTAL_INSET)
  const statusRoom = () => props.width - BORDER_WORDS_INSET
  const marks = createReadingMarks(statusRoom, () => props.reading)
  // In the border, which every frame draws, so the words take no row and no column from the title.
  const status = () => { const words = props.busy ? truncateToWidth(props.busy, statusRoom()) : marks.words(); return words && ` ${words} ` }
  return (
    <OpaqueBox title={status()} titleAlignment="right" flexDirection="column" borderColor={accent()} border={["top", "bottom", "left", "right"]} borderStyle="rounded" paddingLeft={MODAL_SIDE_PADDING} paddingRight={MODAL_SIDE_PADDING} paddingTop={1} paddingBottom={1} width={props.width} height={props.height} maxHeight={props.maxHeight} gap={props.gap} onMouseDown={props.onMouseDown}>
      <box flexDirection="row" flexShrink={props.height === undefined && props.maxHeight === undefined ? undefined : 0} justifyContent="space-between">
        <Show when={props.back}>{(back) => <box flexShrink={0} paddingRight={1}><Button label={backText(back().label)} muted onPress={() => back().onPress()} /></box>}</Show>
        <Show when={props.titleContent} fallback={<text fg={accent()} attributes={BOLD} flexShrink={1} minWidth={0} overflow="hidden" wrapMode="none">{props.title}</text>}>
          <box flexShrink={1} minWidth={0} overflow="hidden">{props.titleContent}</box>
        </Show>
        <Show when={props.titleAccessory}><box flexDirection="row" flexGrow={1} flexShrink={0} justifyContent="flex-end" gap={1} paddingLeft={1}>{props.titleAccessory}</box></Show>
        <box selectable={false} flexShrink={0} paddingLeft={CLOSE_GAP} onMouseDown={() => { if (!props.closeDisabled) props.onClose() }}><text selectable={false} fg={theme.textMuted}>x</text></box>
      </box>
      <ModalContentWidth.Provider value={contentWidth}><marks.Provider>{props.children}</marks.Provider></ModalContentWidth.Provider>
    </OpaqueBox>
  )
}
