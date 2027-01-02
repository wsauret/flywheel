/** @jsxImportSource @opentui/solid */

import { createMemo, For, Match, Show, Switch } from "solid-js"
import { CATCH_UP_COPY, catchUpGroups, catchUpMore, catchUpSince, type CatchUpStage } from "../../../protocol/modules/catch-up/client.js"
import { CATCH_UP_LIMITS, type CatchUpLine, type CatchUpSource, type CatchUpView } from "../../../protocol/modules/catch-up/index.js"
import { Button } from "../../components/controls/button.js"
import { useHoverHighlight } from "../../components/controls/use-hover-highlight.js"
import { createMeasuredWidth } from "../../components/layout/create-measured-width.js"
import { useTheme } from "../../context/theme.js"
import { useTickPool } from "../../context/tick-pool-context.js"
import { useRowWidth } from "../../context/transcript/row-width.js"
import { BOLD } from "../../terminal/text-attributes.js"
import { displayWidth, truncateToWidth, wrapToWidth } from "../../terminal/text.js"
import { useHeaderToggle } from "../../transcript/output-blocks/use-body-toggle.js"

/** The side borders and the column inside each. */
const FRAME_COLUMNS = 4
const RULE_START = "╭─ "
const RULE_END = "─╮"
const DISMISS = " x "
/** Columns that the lines of a wrapped headline leave empty on average, at most. One long word leaves more, and the
 *  other lines make up for it. */
const WRAP_SLACK = 6
/** Below the headline of a late catch-up: a blank row and the control. */
const CONTROL_ROWS = 2

/** The rows that hold the longest headline in `columns`. */
function headlineRows(columns: number): number {
  return columns >= CATCH_UP_LIMITS.headline ? 1 : Math.ceil(CATCH_UP_LIMITS.headline / Math.max(1, columns - WRAP_SLACK))
}

/** `text` in at most `rows` lines of `columns`, which end in an ellipsis when more follows. */
function clampLines(text: string, columns: number, rows: number): string {
  const lines = wrapToWidth(text, columns)
  if (lines.length <= rows) return lines.join("\n")
  return [...lines.slice(0, rows - 1), truncateToWidth(lines.slice(rows - 1).join(" "), columns, "…")].join("\n")
}

interface CatchUpBoxProps {
  readonly view: CatchUpView
  readonly stage: CatchUpStage
  readonly onMore: () => void
  readonly onDismiss: () => void
  readonly onSource: (source: CatchUpSource) => void
}

/** A box of the transcript's full width. Its first rule holds the time and the x. */
export function CatchUpBox(props: CatchUpBoxProps) {
  const { theme } = useTheme()
  const row = useRowWidth()
  const measured = createMeasuredWidth(row.width)
  const columns = () => Math.max(1, measured.width() - FRAME_COLUMNS)
  // "Since 18:53" becomes "Since yesterday, 18:53" at midnight.
  const minute = useTickPool().createSharedTick(60_000, () => true)
  const ruleRoom = () => Math.max(0, measured.width() - RULE_START.length - DISMISS.length - RULE_END.length)
  const since = createMemo(() => { minute(); return truncateToWidth(catchUpSince(props.view.since, Date.now()), Math.max(0, ruleRoom() - 1), "…") })
  const close = useHoverHighlight()
  return (
    <box ref={measured.ref} width="100%" flexDirection="column" flexShrink={0} paddingTop={1}>
      <box flexDirection="row" height={1}>
        <text selectable={false} flexShrink={0} wrapMode="none" fg={theme.borderSubtle}>{RULE_START}<span style={{ fg: theme.textMuted }}>{since()}</span>{` ${"─".repeat(Math.max(0, ruleRoom() - 1 - displayWidth(since())))}`}</text>
        <text selectable={false} flexShrink={0} wrapMode="none" fg={close.hovered() ? theme.textBright : theme.textMuted} {...close.handlers} onMouseDown={() => { props.onDismiss() }}>{DISMISS}</text>
        <text selectable={false} flexShrink={0} wrapMode="none" fg={theme.borderSubtle}>{RULE_END}</text>
      </box>
      <box flexDirection="column" border={["left", "right", "bottom"]} borderStyle="rounded" borderColor={theme.borderSubtle} paddingLeft={1} paddingRight={1}>
        <Show when={props.stage === "whole" && props.view.content} fallback={<LateText {...props} columns={columns()} />}>
          {(content) => <>
            <text fg={theme.text} attributes={BOLD} wrapMode="word">{content().headline}</text>
            <For each={catchUpGroups(content())}>{(group) => (
              <box flexDirection="column" paddingTop={1}>
                <text fg={theme.textMuted}>{group.label}</text>
                <For each={group.lines}>{(line) => <SourceLine line={line} onOpen={() => { props.onSource(line.source) }} />}</For>
              </box>
            )}</For>
          </>}
        </Show>
      </box>
    </box>
  )
}

/** The writing, then the headline with its control, in the same rows, so that the arriving text moves nothing. */
function LateText(props: CatchUpBoxProps & { readonly columns: number }) {
  const { theme } = useTheme()
  const rows = () => headlineRows(props.columns)
  return (
    <box flexDirection="column" height={rows() + CONTROL_ROWS}>
      <Switch>
        <Match when={props.view.content === undefined}><text fg={theme.textMuted} wrapMode="none">{CATCH_UP_COPY.writing}</text></Match>
        <Match when={props.view.content}>{(content) => <>
          <text fg={theme.text} attributes={BOLD} wrapMode="none">{clampLines(content().headline, props.columns, rows())}</text>
          <Show when={catchUpMore(content())}>{(more) => <box paddingTop={1}><Button label={more()} onPress={() => { props.onMore() }} /></box>}</Show>
        </>}</Match>
      </Switch>
    </box>
  )
}

function SourceLine(props: { readonly line: CatchUpLine; readonly onOpen: () => void }) {
  const { theme } = useTheme()
  const open = useHeaderToggle(() => true, () => { props.onOpen() })
  return (
    <box backgroundColor={open.background()} {...open.handlers}>
      {/* The no-break space keeps the mark on the line of the last word. */}
      <text fg={open.hovered() ? theme.textBright : theme.text} wrapMode="word">{props.line.text}<span style={{ fg: theme.textMuted }}>{"\u00a0›"}</span></text>
    </box>
  )
}
