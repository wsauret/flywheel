/** @jsxImportSource @opentui/solid */
import { For, Show, untrack } from "solid-js"
import { Button } from "../../../components/controls/button.js"
import { ControlledTextField } from "../../../components/controls/controlled-text-field.js"
import { useHoverHighlight } from "../../../components/controls/use-hover-highlight.js"
import { useTheme } from "../../../context/theme.js"
import { displayWidth, truncateToWidth } from "../../../terminal/text.js"
import { BOLD } from "../../../terminal/text-attributes.js"
import { TOOLBAR_ROWS } from "../file-list.js"
import { lineCountWords } from "../../../../protocol/git/diff/line-counts.js"
import type { ReviewModel } from "../model.js"
import type { FileListRow } from "../source.js"

/** The changed files, beside the diff or over it. */
export function ListPane(props: { readonly model: ReviewModel }) {
  const { theme } = useTheme()
  const list = () => props.model.list
  const width = () => props.model.geometry().listWidth
  const shown = <T,>(rows: readonly T[], top: number, count: number) => rows.slice(top, top + count)
  const wheel = (event: { readonly scroll?: { readonly direction: string } | undefined }) => {
    const direction = event.scroll?.direction
    if (direction === "up" || direction === "down") list().scroll(direction === "up" ? -3 : 3)
  }
  return <box flexDirection="column" flexShrink={0} width={width()} height={props.model.geometry().height} overflow="hidden" selectable={false}>
    <box height={TOOLBAR_ROWS} flexShrink={0} flexDirection="column">
      <box flexDirection="row" height={3} border borderStyle="rounded" borderColor={list().filtering() ? theme.primary : theme.borderSubtle} onMouseDown={() => list().startFilter()}>
        <text selectable={false} fg={list().filtering() ? theme.primary : theme.textMuted}>{" / "}</text>
        <ControlledTextField presentation={list().presentation()} placeholder="Filter files…" placeholderColor={theme.textMuted} focused={list().filtering()} width={width() - 6} textColor={theme.text} selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} />
      </box>
      <box flexDirection="row" height={1} justifyContent="space-between">
        <Button label={list().statusLabel() ?? "All types"} hotkey={width() >= 30 ? "f" : undefined} muted={!list().statusLabel()} onPress={list().cycleStatus} />
        <Button label={list().unviewed() ? "[x] Unviewed" : "[ ] Unviewed"} hotkey={width() >= 30 ? "u" : undefined} muted={!list().unviewed()} onPress={list().toggleUnviewed} />
      </box>
    </box>
    <box flexDirection="column" flexGrow={1} onMouseScroll={wheel}>
      <Show when={list().rows().length > 0} fallback={<text selectable={false} fg={theme.textMuted}>{list().filtered() ? " No matching files" : " No files"}</text>}>
        <For each={shown(list().rows(), list().top(), list().fileRows())}>{(row) => row.kind === "heading"
          ? <text selectable={false} height={1} flexShrink={0} wrapMode="none" fg={theme.textMuted} attributes={BOLD}>{truncateToWidth(` ${row.name}`, width())}</text>
          : <TreeRow model={props.model} row={row} />}</For>
      </Show>
    </box>
  </box>
}

/** The mark of a row: the cursor while the list has the keys, and the quiet place of the diff otherwise. */
function useMark(props: { readonly model: ReviewModel }, key: () => string) {
  const { theme } = useTheme()
  const hover = useHoverHighlight()
  const active = () => props.model.list.cursor() === key()
  return {
    active, handlers: hover.handlers,
    bar: () => active() ? "▌" : " ",
    barColor: () => props.model.list.focused() ? theme.primary : theme.textMuted,
    background: () => active() ? theme.backgroundElement : hover.background(),
  }
}

function TreeRow(props: { readonly model: ReviewModel; readonly row: Exclude<FileListRow, { readonly kind: "heading" }> }) {
  const { theme } = useTheme()
  const mark = useMark(props, () => props.row.key)
  const row = untrack(() => props.row)
  const view = () => row.kind === "file" ? props.model.view(row.path) : undefined
  const drafts = () => { const count = view()?.comments().filter(({ sent }) => !sent).length ?? 0; return count > 0 ? `●${count}` : "" }
  const viewed = () => row.kind === "file" && props.model.viewed(row.file) ? "✓" : ""
  const indent = () => " ".repeat(Math.min(row.depth * 2, Math.floor(props.model.geometry().listWidth / 3)))
  const counts = row.kind === "file" ? lineCountWords(row.file.additions, row.file.deletions) : undefined
  const color = () => row.kind === "folder" ? theme.textMuted : mark.active() ? theme.text : viewed() ? theme.textMuted : theme.textSubtle
  const name = () => {
    const badges = [counts?.added, counts?.removed, drafts(), viewed()].reduce((sum, word) => word ? sum + displayWidth(word) + 1 : sum, 0)
    const room = props.model.geometry().listWidth - indent().length - 4 - badges
    if (row.kind === "file") return truncateToWidth(row.name, room, "…")
    return truncateToWidth(row.name, room - 1, "…") + "/"
  }
  return <box flexDirection="row" height={1} flexShrink={0} gap={1} paddingRight={1} selectable={false} backgroundColor={mark.background()} {...mark.handlers} onMouseDown={() => { props.model.list.open(row.key) }}>
    <text selectable={false} flexGrow={1} wrapMode="none" fg={color()}>
      <span style={{ fg: mark.barColor() }}>{mark.bar()}</span>{indent()}<span style={{ fg: theme.textMuted }}>{row.kind === "folder" ? row.lazy || props.model.list.folded().has(row.key) ? "▸ " : "▾ " : "  "}</span>{name()}
    </text>
    <Show when={drafts()}><text selectable={false} flexShrink={0} fg={theme.primary}>{drafts()}</text></Show>
    <Show when={viewed()}><text selectable={false} flexShrink={0} fg={theme.textMuted}>{viewed()}</text></Show>
    <Show when={counts?.added}>{(added) => <text selectable={false} flexShrink={0} fg={theme.diffAdded}>{added()}</text>}</Show>
    <Show when={counts?.removed}>{(removed) => <text selectable={false} flexShrink={0} fg={theme.diffRemoved}>{removed()}</text>}</Show>
  </box>
}
