/** @jsxImportSource @opentui/solid */
import { StyledText, bg as stBg, fg as stFg, type BoxRenderable, type MouseEvent, type RGBA, type TextChunk, type TextRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, type Accessor, type JSX } from "solid-js"
import { ComposerBody } from "../../../components/composer/frame/composer-frame.js"
import { useTheme } from "../../../context/theme.js"
import { BOLD } from "../../../terminal/text-attributes.js"
import { displayWidth, truncateToWidth } from "../../../terminal/text.js"
import { VerticalBarBorder } from "../../../transcript/output-blocks/border.js"
import { COMMENT_LIMIT, plural, spanWords } from "../comment.js"
import { pathOf } from "../files.js"
import { gapWords, type LineRow } from "../file-rows.js"
import { gutterColumns, pathEnd, viewedLabel, type Item, type LineItem } from "../layout.js"
import { lineText } from "./line-text.js"
import type { ReviewModel } from "../model.js"
import { reviewPalette, type ReviewPalette } from "./palette.js"
import { closedReason, type ReviewFile } from "../source.js"
import { createSyntax, type NearLine, type Piece } from "./syntax.js"
import { wordMarks } from "./word-marks.js"

type ItemOf<Kind extends Item["kind"]> = Accessor<Extract<Item, { kind: Kind }>>

export const countWords = ({ additions, deletions }: Pick<ReviewFile, "additions" | "deletions">) => ({
  added: additions > 0 ? `+${additions.toLocaleString("en-US")}` : "",
  removed: deletions > 0 ? `-${deletions.toLocaleString("en-US")}` : "",
})

const STATUS_WORDS = { added: "new", deleted: "deleted", modified: "", renamed: "renamed", copied: "copied", typechange: "new type" } as const satisfies { readonly [Status in ReviewFile["status"]]: string }

/** The terminals that show at most 16 colors. Others say too little about themselves, often over SSH, and show all. */
const FEW_COLORS_TERM = /^(?:linux|ansi|cygwin|xterm|vt\d+|.*-(?:8|16)color)$/

/** Whether the terminal shows at most 16 colors. A terminal can report more of them after the first frame. */
function useFewColors(): Accessor<boolean> {
  const renderer = useRenderer()
  const [few, setFew] = createSignal(false)
  const read = () => { const found = renderer.capabilities; setFew(FEW_COLORS_TERM.test(process.env.TERM ?? "") && !found?.rgb && !found?.ansi256) }
  read()
  renderer.on("capabilities", read)
  onCleanup(() => { renderer.off("capabilities", read) })
  return few
}

/** All files of the review in one scroll. It mounts only the blocks on screen, so a long diff costs no more than a short
 *  one. */
export function DiffPane(props: { readonly model: ReviewModel }) {
  const context = useTheme()
  const { theme } = context
  const renderer = useRenderer()
  let viewport: BoxRenderable | undefined
  const few = useFewColors()
  const palette = createMemo(() => reviewPalette(theme, few()))
  /** The lines on screen and one screen around them, from the middle of the screen on. */
  const near = createMemo((): readonly NearLine[] => {
    const { height } = props.model.geometry()
    const top = props.model.top()
    const middle = top + height / 2
    const lines: (NearLine & { readonly away: number })[] = []
    for (const { item, row } of props.model.column().walk(Math.max(0, top - height), 1)) {
      if (row > top + 2 * height) break
      const view = item.kind === "line" ? props.model.view(pathOf(item.key)) : undefined
      if (view && item.kind === "line") lines.push({ file: view.file, entries: view.entries(), index: item.index, away: Math.abs(row - middle) })
    }
    return lines.toSorted((a, b) => a.away - b.away)
  })
  const piecesOf = createSyntax(near, () => palette().syntax, (run) => {
    renderer.once("frame", () => { setTimeout(run, 0) })
    renderer.requestRender()
  })
  const local = (event: MouseEvent) => [event.x - (viewport?.screenX ?? 0), event.y - (viewport?.screenY ?? 0)] as const

  return <box ref={(box: BoxRenderable) => { viewport = box }} position="relative" width={props.model.geometry().diffWidth} height={props.model.geometry().height} overflow="hidden" selectable={false}
    onMouseScroll={(event) => { const direction = event.scroll?.direction; if (direction === "up" || direction === "down") props.model.scrollBy(direction === "up" ? -1 : 1) }}>
    {/* The pointer meets this layer instead of the rows. A row leaves when the diff scrolls, and the renderer drops each
        wheel turn and drag that reaches an element that left before the next frame. The open box lies above the layer. */}
    <box position="absolute" top={0} left={0} width="100%" height="100%" zIndex={3} selectable={false}
      onMouseDown={(event) => { props.model.pointerDown(...local(event), event.modifiers.shift) }}
      onMouseDrag={(event) => { props.model.pointerDrag(...local(event)) }}
      onMouseMove={(event) => { props.model.hover(...local(event)) }}
      onMouseOut={() => { props.model.leave() }}
      onMouseUp={() => { props.model.pointerUp() }} />
    <Show when={props.model.views().length === 0 && props.model.opened().warnings.length === 0}>
      <text selectable={false} fg={theme.textMuted}>{props.model.opened().folders.length ? " Open a folder in the file list." : props.model.opened().scope === "since" ? " No changes since last review. Press 1 for all changes." : " No files changed."}</text>
    </Show>
    <Show when={props.model.views().length === 0 && props.model.opened().warnings.length > 0}>
      <For each={props.model.opened().warnings}>{message => <text fg={theme.warning} wrapMode="word">{message}</text>}</For>
    </Show>
    <Key each={props.model.visible()} by={({ item }) => item.key}>{(shown) => {
      const of = <Kind extends Item["kind"]>(kind: Kind) => () => {
        const { item } = shown()
        // SAFETY: the kind of the item is the one that the type names.
        // oxlint-disable-next-line typescript/consistent-type-assertions -- a comparison with a type parameter does not narrow a union
        return item.kind === kind && item as Extract<Item, { kind: Kind }>
      }
      return <Switch>
        <Match when={of("line")()}>{(item) => <Line model={props.model} item={item} y={shown().y} palette={palette()} pieces={piecesOf} />}</Match>
        <Match when={of("file")()}>{(item) => <FileHeader palette={palette()} model={props.model} path={pathOf(item().key)} y={shown().y} />}</Match>
        <Match when={of("gap")()}>{(item) => <Row model={props.model} palette={palette()} id={item().key} y={shown().y}
          icon={!item().gap.before ? "↑" : item().gap.after ? "↕" : "↓"} text={`${item().text}  ${gapWords(item().gap)}`.trim()} />}</Match>
        <Match when={of("hunk")()}>{(item) => <Row model={props.model} palette={palette()} id={item().key} y={shown().y} icon="···" text={item().text} />}</Match>
        <Match when={of("note")()}>{(item) => <Row model={props.model} palette={palette()} id={item().key} y={shown().y} text={item().text} />}</Match>
        <Match when={of("space")()}><text position="absolute" top={shown().y} height={1} fg={palette().border} wrapMode="none" selectable={false}>{`╰${"─".repeat(Math.max(0, props.model.geometry().diffWidth - 2))}╯`}</text></Match>
        <Match when={of("comment")()}>{(item) => <Card palette={palette()} model={props.model} item={item} y={shown().y} />}</Match>
        <Match when={of("editor")()}>{(item) => <Box palette={palette()} model={props.model} item={item} y={shown().y} />}</Match>
      </Switch>
    }}</Key>
    <Show when={props.model.pinned()}>{(path) => <FileHeader palette={palette()} model={props.model} path={path()} y={0} pinned />}</Show>
  </box>
}

/** OpenTUI paints a box's background under its border. Only the child may carry a row fill. */
function Frame(props: { readonly y: number; readonly height: number; readonly palette: ReviewPalette; readonly top?: boolean; readonly layer?: number; readonly children: JSX.Element }) {
  const { theme } = useTheme()
  return <box position="absolute" top={props.y} left={0} width="100%" height={props.height} zIndex={props.layer ?? 0}
    border={props.top ? ["top", "left", "right"] : ["left", "right"]} borderStyle="rounded" borderColor={props.palette.border} backgroundColor={theme.background}>
    {props.children}
  </box>
}

/** One line of code. Every line on screen hears each cursor move. Most of them answer the same, and repaint nothing. */
function Line(props: { readonly model: ReviewModel; readonly item: Accessor<LineItem>; readonly y: number; readonly palette: ReviewPalette; readonly pieces: (row: LineRow) => readonly Piece[] | undefined }) {
  const { theme } = useTheme()
  const state = createMemo(() => props.model.inSpan(props.item()) ? "span" as const : props.model.cursorKey() === props.item().key ? "cursor" as const : "plain" as const)
  const hovered = createMemo(() => props.model.hovered() === props.item().key)
  const marked = createMemo(() => props.model.markedPart(props.item()), undefined, { equals: (a, b) => a?.[0] === b?.[0] && a?.[1] === b?.[1] })
  const pieces = createMemo(() => props.pieces(props.item().entry.row))
  const content = createMemo(() => lineText({
    row: props.item().entry.row, digits: props.model.digits(), width: props.model.codeWidth(), state: state(), offersComment: hovered(), pieces: pieces(),
    marks: wordMarks(props.model.view(pathOf(props.item().key))?.entries() ?? [], props.item().index),
    marked: marked(), palette: props.palette, markedColors: { fg: theme.selectionForeground, bg: theme.selectionBackground },
  }))
  return <Frame y={props.y} height={props.item().height} palette={props.palette}>
    <box height="100%" backgroundColor={props.palette.row(props.item().entry.row.change, state())}>
      <text selectable={false} wrapMode="none" ref={(element: TextRenderable) => { createEffect(() => { element.content = content() }) }} />
    </box>
  </Frame>
}

/** Only gaps have arrows. A hunk at the beginning of a file has nothing to open. */
function Row(props: { readonly model: ReviewModel; readonly palette: ReviewPalette; readonly id: string; readonly y: number; readonly text: string; readonly icon?: string }) {
  const active = createMemo(() => props.model.cursorKey() === props.id)
  const width = () => gutterColumns(props.model.digits()) - 4
  return <Frame y={props.y} height={1} palette={props.palette}>
    <box flexDirection="row" height={1} backgroundColor={props.icon ? props.palette.hunk : props.palette.row("same", "plain")}>
      <text selectable={false} flexShrink={0} width={width()} wrapMode="none" bg={props.icon ? props.palette.expand : undefined} fg={props.palette.numberActive}>
        {`${active() ? "▌" : " "}${(props.icon ?? "").padStart(Math.floor(width() / 2))}`.padEnd(width())}
      </text>
      <text selectable={false} wrapMode="none" fg={active() ? props.palette.numberActive : props.palette.number}>{`   ${truncateToWidth(props.text, props.model.codeWidth())}`}</text>
    </box>
  </Frame>
}

const styled = (chunks: Accessor<readonly TextChunk[]>) => (element: TextRenderable): void => { createEffect(() => { element.content = new StyledText([...chunks()]) }) }
const words = (color: RGBA, text: string): TextChunk => stFg(color)(text)

/** The name of a file with what the person did in it. It stays at the top of the screen while its lines scroll. */
function FileHeader(props: { readonly model: ReviewModel; readonly path: string; readonly y: number; readonly pinned?: boolean; readonly palette: ReviewPalette }) {
  const view = () => props.model.view(props.path)
  const active = createMemo(() => !props.pinned && props.model.cursorKey().startsWith(`${props.path}\0file`))
  const end = createMemo((): readonly TextChunk[] => {
    const found = view()
    if (!found) return []
    const { added, removed } = countWords(found.file)
    const drafts = found.comments().filter(({ sent }) => !sent).length
    const note = closedReason(found.file)
    const { palette } = props
    if (found.file.missing) return []
    const button = words(found.viewed() ? palette.added : palette.numberActive, viewedLabel(found.viewed()))
    return [
      ...(drafts > 0 ? [words(palette.bar, plural(drafts, "draft") + "  ")] : []),
      ...(note && !found.viewed() ? [words(palette.number, note + "  ")] : []),
      ...(added ? [words(palette.added, added + " ")] : []),
      ...(removed ? [words(palette.removed, removed + " ")] : []),
      words(palette.header, " "), palette.button ? stBg(palette.button)(button) : button,
    ]
  })
  const name = createMemo((): readonly TextChunk[] => {
    const found = view()
    if (!found) return []
    const { file } = found
    const status = [STATUS_WORDS[file.status], file.previous && `from ${file.previous}`].filter(Boolean).join(" ")
    const room = props.model.geometry().diffWidth - 6 - end().reduce((sum, { text }) => sum + displayWidth(text), 0)
    const path = pathEnd(file.path, room)
    const left = room - displayWidth(path) - 2
    return [
      words(props.palette.bar, active() ? "▌" : " "), words(props.palette.number, found.open() ? "▾ " : "▸ "),
      { ...words(found.open() ? props.palette.numberActive : props.palette.number, path), ...(found.open() ? { attributes: BOLD } : {}) },
      ...(status && left > 0 ? [words(props.palette.number, `  ${truncateToWidth(status, left)}`)] : []),
    ]
  })
  const framed = () => !props.pinned && view()?.open()
  return <Frame y={props.y} height={framed() ? 2 : 1} top={framed()} palette={props.palette} layer={props.pinned ? 2 : 0}>
    <box flexDirection="row" height={1} justifyContent="space-between" backgroundColor={props.palette.header}>
      <text selectable={false} wrapMode="none" ref={styled(name)} />
      <text selectable={false} flexShrink={0} wrapMode="none" ref={styled(end)} />
    </box>
  </Frame>
}

/** What stands between code rows, with a rail that sets it apart from them. */
function Rail(props: { readonly model: ReviewModel; readonly y: number; readonly height: number; readonly palette: ReviewPalette; readonly accent: RGBA; readonly over?: boolean; readonly children: JSX.Element }) {
  const { theme } = useTheme()
  return <Frame y={props.y} height={props.height} palette={props.palette} layer={props.over ? 4 : 0}>
    <box height="100%" backgroundColor={props.palette.row("same", "plain")} paddingLeft={gutterColumns(props.model.digits()) - 3}>
      <box flexDirection="column" paddingLeft={1} height="100%" border={["left"]} borderColor={props.accent} customBorderChars={VerticalBarBorder} backgroundColor={theme.backgroundRaised} selectable={false}>{props.children}</box>
    </box>
  </Frame>
}

function Card(props: { readonly model: ReviewModel; readonly palette: ReviewPalette; readonly item: ItemOf<"comment">; readonly y: number }) {
  const { theme } = useTheme()
  const active = createMemo(() => props.model.cursorKey() === props.item().key)
  const heading = () => {
    const { comment, outdated } = props.item()
    const place = `${comment.sent ? "Sent" : "Draft"} on ${spanWords(comment.anchor)}${outdated ? " · Outdated" : ""}${comment.resolved ? " · Resolved" : ""}`
    return truncateToWidth(comment.sent ? `${place}: ${comment.body.replaceAll(/\s+/g, " ")}` : place, props.model.codeWidth())
  }
  return <>
    <text position="absolute" top={props.y} left={1} zIndex={1} height={1} wrapMode="none" selectable={false} fg={props.palette.bar}>{active() ? "▌" : " "}</text>
    <Rail palette={props.palette} model={props.model} y={props.y} height={props.item().height} accent={active() ? theme.primary : theme.borderSubtle}>
      <text selectable={false} height={1} wrapMode="none" fg={active() ? theme.primary : props.item().outdated ? theme.warning : theme.textMuted}>{heading()}</text>
      <For each={props.item().lines}>{(line) => <text selectable={false} height={1} wrapMode="none" fg={theme.text}>{line || " "}</text>}</For>
    </Rail>
  </>
}

/** The box for a comment, under the last line that it is about. */
function Box(props: { readonly model: ReviewModel; readonly palette: ReviewPalette; readonly item: ItemOf<"editor">; readonly y: number }) {
  const { theme } = useTheme()
  return <Rail palette={props.palette} model={props.model} y={props.y} height={props.item().height} accent={theme.primary} over>
    <text selectable={false} height={1} flexShrink={0} wrapMode="none" fg={props.model.overLimit() ? theme.error : theme.primary}>
      {truncateToWidth(props.model.overLimit() ? `Use at most ${COMMENT_LIMIT.toLocaleString("en-US")} characters` : props.item().heading, props.model.codeWidth())}
    </text>
    <ComposerBody theme={theme} width={props.model.blockWidth()} lines={props.item().inputLines} text={props.model.text()} placeholder="Tell the agent what to change" attach={props.model.attach} onSubmit={props.model.save} />
  </Rail>
}
