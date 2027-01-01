/** @jsxImportSource @opentui/solid */

import { Spinner } from "@tui/components/activity/spinner.js"
import { useTheme } from "@tui/context/theme"
import { createRenderEffect, type Accessor, type JSX } from "solid-js"
import type { RGBA, StyledText, TextRenderable } from "@opentui/core"
import { allowSelectionStartWithoutContent } from "@tui/terminal/selection.js"

/** The dot every rendering block is prefaced with - the same glyph tool calls use. */
const BLOCK_DOT = "\u2022"

/** Marker gutter width: the dot glyph (1 col) plus one column of spacing. Every
 * block aligns its content to this single value, so the indent is defined once.
 * Exported so blocks that wrap their own content can derive their available
 * columns from the shared row width (see context/transcript/row-width.ts). */
export const BLOCK_GUTTER_WIDTH = 2

interface BlockFrameProps {
  children: JSX.Element
  /** Opt-in reactive gutter: when this accessor is true the dot is replaced by
   * an animated spinner, resolving back to the static dot when it flips false.
   * Undefined keeps the gutter static - the default for every non-agent block. */
  active?: Accessor<boolean>
  /** What the gutter draws in place of the dot, one line for each row of the content. */
  gutter?: Accessor<StyledText>
  /** The content's background, such as a landing mark; undefined paints none. */
  background?: RGBA
}

/**
 * Prefaces a rendering block with a static dot and indents its content to a
 * single shared gutter. This is the one mechanism for the dot and the indent --
 * the dot is never reactive and varies only where a block draws a `gutter`. The gutter is one text
 * that spans the block's full height, so every gutter cell is a selection START
 * zone but never selection CONTENT (allowSelectionStartWithoutContent): a drag
 * that begins there can highlight into the adjacent block (including
 * collapsible bodies) without the release being mistaken for a toggle click,
 * while copying a block line still yields the content as one contiguous region
 * instead of fragmenting on the row split (see AGENTS 8b).
 *
 * The gutter text is a direct child of the row because OpenTUI notifies only
 * the descendants of the start renderable's parent until the drag leaves that
 * parent, so a wrapper box around the dot hid the content from a drag that
 * stayed in the gutter. The row lays out in reverse with the content first, so
 * walks that take the first child covering a row, such as the scroll anchor's
 * text-position capture, meet the content before the full-height gutter.
 *
 * The gutter is always a visible child. OpenTUI 0.6.8 lays out a row that holds
 * a flexGrow child next to a hidden sibling at about the viewport height inside
 * scroll content, so a tall block would clip and scroll its own text.
 */
export function BlockFrame(props: BlockFrameProps) {
  const { theme } = useTheme()
  return (
    <box flexDirection="row-reverse">
      <box flexGrow={1} flexDirection="column" backgroundColor={props.background}>
        {props.children}
      </box>
      {props.active?.() ? (
        <Spinner color={theme.success} isActive={props.active} width={BLOCK_GUTTER_WIDTH} />
      ) : (
        // A row mounted during a jump paints before OpenTUI composes text children. A `content` prop would turn a
        // StyledText into a string, so the element takes it here.
        <text width={BLOCK_GUTTER_WIDTH} flexShrink={0} fg={theme.textSubtle} overflow="hidden" wrapMode="none" ref={(el: TextRenderable) => {
          allowSelectionStartWithoutContent(el)
          createRenderEffect(() => { el.content = props.gutter?.() ?? BLOCK_DOT })
        }} />
      )}
    </box>
  )
}
