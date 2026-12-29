/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable } from "@opentui/core"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { BOLD } from "@tui/terminal/text-attributes"
import { createMemo, createSignal, For, type JSX, Match, Show, Switch } from "solid-js"
import type { Action, ModalSelectOption, FilteredResult, FlatRow } from "./modal-select-types.js"
import { ModalFooter } from "../modal-footer.js"
import { useKeyedListScroll } from "../scroll/use-keyed-list-scroll.js"

interface ModalSelectProps<T> {
  result: FilteredResult<T>
  cursor: number
  /** Brings the cursor into view when it changes, for a list with a query. */
  navigationRevision?: number
  theme: TuiTheme
  listMaxHeight: number
  onRowClick: (rowIndex: number) => void
  footerRows: readonly string[]
  emptyFooterRows?: readonly string[]
  current?: T
  actions?: Action<T>[]
}

export function ModalSelect<T>(props: ModalSelectProps<T>) {
  const [scrollboxRef, setScrollboxRef] = createSignal<ScrollBoxRenderable>()

  const rows = createMemo(() => props.result.rows)
  const keys = createMemo(() => rows().map((row) => row.id))
  const cursor = () => props.cursor
  useKeyedListScroll({ scrollbox: scrollboxRef, keys, cursor, anchor: cursor, height: () => props.listMaxHeight, navigationRevision: () => props.navigationRevision })

  return (
    <>
      <Show when={props.result.rows.length === 0}>
        <box paddingTop={1} paddingBottom={1} paddingLeft={2}>
          <text fg={props.theme.textMuted}>No results found</text>
        </box>
      </Show>
      <Show when={props.result.rows.length > 0}>
        <scrollbox
          ref={(el: ScrollBoxRenderable) => { setScrollboxRef(el) }}
          maxHeight={props.listMaxHeight}
          scrollbarOptions={{ visible: false }}
        >
          {/* A category can head several groups, so its key repeats. For pairs repeated keys in order; Key does not. */}
          <For each={keys()}>{(_key, index) => {
            // SAFETY: For owns an index into the keys derived from these same rows.
            const row = createMemo(() => rows()[index()]!)
            return <SelectRow row={row()} cursor={props.cursor} current={props.current} theme={props.theme} onRowClick={props.onRowClick} />
          }}</For>
        </scrollbox>
      </Show>
      <Show when={props.result.capped}>
        <box paddingLeft={2}>
          <text fg={props.theme.textMuted}>
            {`${props.result.totalMatches} results (showing first ${props.result.rows.filter(r => r.kind === "option").length})`}
          </text>
        </box>
      </Show>
      <Footer actions={props.actions} rows={props.result.rows.length === 0 && props.emptyFooterRows !== undefined ? props.emptyFooterRows : props.footerRows} />
    </>
  )
}

function CategoryRow(props: { label: string; theme: TuiTheme }): JSX.Element {
  return (
    <box paddingRight={1}>
      <text fg={props.theme.textMuted} attributes={BOLD} overflow="hidden" wrapMode="none">
        {` ${props.label}`}
      </text>
    </box>
  )
}

function OptionRow<T>(props: { option: ModalSelectOption<T>; rowIndex: number; cursor: number; current: T | undefined; theme: TuiTheme; onRowClick: (i: number) => void }): JSX.Element {
  const isSelected = createMemo(() => props.cursor === props.rowIndex)
  const isCurrent = createMemo(() => props.current !== undefined && props.current === props.option.value)
  const backgroundColor = createMemo(() => props.option.bg ?? (isSelected() ? props.theme.backgroundElement : undefined))

  return (
    <box selectable={false} backgroundColor={backgroundColor()} paddingLeft={1} paddingRight={1} onMouseDown={() => props.onRowClick(props.rowIndex)}>
      <text flexGrow={1} overflow="hidden" wrapMode="none" truncate>
        {/* Fixed-width marker slot so titles align across plain, current, and icon rows. */}
        <Show when={isCurrent()} fallback={
          <Show when={props.option.statusIcon} fallback={<span>{"  "}</span>}>
            <span style={{ fg: props.option.statusColor ?? (isSelected() ? props.theme.primary : props.theme.textMuted) }}>
              {`${props.option.statusIcon} `}
            </span>
          </Show>
        }>
          <span style={{ fg: props.theme.primary }}>{"● "}</span>
        </Show>
        <span style={{ fg: isSelected() ? props.theme.primary : props.theme.textMuted }}>
          {isSelected() ? ">" : " "}
        </span>
        <Show when={props.option.footer} fallback={<span style={{ fg: props.theme.textMuted }}>{" "}</span>}>
          <span style={{ fg: isSelected() ? props.theme.textSubtle : props.theme.textMuted }}>
            {` ${props.option.footer}  `}
          </span>
        </Show>
        <span style={{ fg: isSelected() || isCurrent() ? props.theme.text : props.theme.textSubtle, attributes: isSelected() || isCurrent() ? BOLD : undefined }}>
          {props.option.title}
        </span>
        <Show when={props.option.description}>
          <span style={{ fg: props.theme.textMuted }}>{` - ${props.option.description}`}</span>
        </Show>
        <Show when={props.option.rightDetail}>
          <span style={{ fg: props.theme.textMuted }}>{` ${props.option.rightDetail}`}</span>
        </Show>
      </text>
    </box>
  )
}

function SelectRow<T>(props: { row: FlatRow<T>; cursor: number; current: T | undefined; theme: TuiTheme; onRowClick: (i: number) => void }): JSX.Element {
  return (
    <Switch>
      <Match when={props.row.kind === "category" ? props.row : null}>
        {(cat) => <CategoryRow label={cat().categoryLabel} theme={props.theme} />}
      </Match>
      <Match when={props.row.kind === "option" ? props.row : null}>
        {(opt) => <OptionRow option={opt().option} rowIndex={opt().rowIndex} cursor={props.cursor} current={props.current} theme={props.theme} onRowClick={props.onRowClick} />}
      </Match>
    </Switch>
  )
}

function Footer<T>(props: { actions?: readonly Action<T>[]; rows: readonly string[] }): JSX.Element {
  const actionHint = createMemo(() => (props.actions?.length ?? 0) > 0 ? props.actions?.map((action) => `${action.key} ${action.label}`).join(" · ") : undefined)
  const rows = createMemo(() => actionHint() === undefined ? props.rows : [actionHint() ?? "", ...props.rows.slice(1)])
  return <box paddingTop={1}><ModalFooter rows={rows()} /></box>
}
