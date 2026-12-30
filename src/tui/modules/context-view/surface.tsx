/** @jsxImportSource @opentui/solid */
import type { ScrollBoxRenderable } from "@opentui/core"
import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createRoot, For, Match, on, onCleanup, Show, Switch, type JSX } from "solid-js"
import { CONTEXT_ACTIONS, CONTEXT_NOTES, CONTEXT_VIEW_COMMAND_NAME } from "../../../protocol/modules/context-view.js"
import { Button } from "../../components/controls/button.js"
import { useHoverHighlight } from "../../components/controls/use-hover-highlight.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { MODAL_FRAME_CHROME_ROWS, MODAL_FRAME_HORIZONTAL_INSET, ModalFrame } from "../../components/modal/modal-frame.js"
import { ReadingView } from "../../components/modal/reading-view.js"
import type { ModalHandle } from "../../components/modal-stack.js"
import { useModalDimensions } from "../../components/modal/use-modal-dimensions.js"
import { useTheme } from "../../context/theme.js"
import { BOLD } from "../../terminal/text-attributes.js"
import { displayWidth, useWrappedLineCount } from "../../terminal/text.js"
import type { TuiControllerHost } from "../../tui-module.js"
import { createContextViewModel, requestHead, type ContextLine, type ContextViewHost, type ContextViewModel } from "./model.js"

const CONTROLS = ["↑↓ select · enter open/close · pageup/pagedown text · esc close"]
/** The columns of the offer beside its note: the button with its padding and hotkey, and the gap. */
const offerColumns = (label: string): number => displayWidth(label) + 5
/** The blank rows above and below the list. */
const GAPS = 2

/** The head and the offer keep their rows, and the list its height, so nothing that happens to the chat moves what the
 *  person reads (PI-INTERACTION-062). */
function ContextViewModal(props: { readonly model: ContextViewModel }): JSX.Element {
  const { theme } = useTheme()
  const wrappedLineCount = useWrappedLineCount()
  const contentWidth = () => modalWidth() - MODAL_FRAME_HORIZONTAL_INSET
  const head = createMemo(() => {
    const view = props.model.view()
    if (view === undefined || view.request === null) return []
    return [requestHead(view.request), CONTEXT_NOTES.estimates, ...view.resetSince ? [CONTEXT_NOTES.reset] : []]
  })
  const { modalWidth, listMaxHeight } = useModalDimensions(100, { reservedRows: MODAL_FRAME_CHROME_ROWS + GAPS, maxHeight: 44, footerRows: () => CONTROLS })
  const offerRows = createMemo(() => displayWidth(CONTEXT_NOTES.moved) + offerColumns(CONTEXT_ACTIONS.latest) > contentWidth() ? 1 + wrappedLineCount(CONTEXT_NOTES.moved, contentWidth()) : 1)
  /** A chat that sent nothing has one sentence to show, and no rows that a full height would hold in place. */
  const nothingSent = () => !props.model.hasChat || (props.model.view()?.request === null && props.model.view()?.own.length === 0)
  const listHeight = createMemo(() => nothingSent() ? wrappedLineCount(CONTEXT_NOTES.nothingSent, contentWidth()) : Math.max(4, listMaxHeight() - offerRows() - head().reduce((rows, line) => rows + wrappedLineCount(line, contentWidth()), 0)))
  const nothing = () => <text fg={theme.textMuted} wrapMode="word">{CONTEXT_NOTES.nothingSent}</text>
  onCleanup(() => props.model.detach())
  return (
    <ModalFrame title={CONTEXT_VIEW_COMMAND_NAME} width={modalWidth()} reading={{ of: props.model.readingText(), what: "the text", retryHotkey: "r" }} onClose={() => props.model.close()}>
      <For each={head()}>{(line, index) => <text fg={index() === 0 ? theme.text : theme.textMuted} flexShrink={0} wrapMode="word">{line}</text>}</For>
      <box height={1} />
      <scrollbox ref={(element: ScrollBoxRenderable) => props.model.attach(element)} height={listHeight()} viewportCulling={true} viewportOptions={{ paddingRight: 1 }}
        verticalScrollbarOptions={{ trackOptions: { foregroundColor: theme.border, backgroundColor: theme.backgroundElement } }}>
        <ReadingView of={props.model.latest()} what="the request" idle={nothing()} retry={{ hotkey: "r", run: props.model.refresh }}>{() =>
          <Show when={!nothingSent()} fallback={nothing()}><Key each={props.model.lines()} by={({ kind, key }) => `${kind} ${key}`}>{(line) => <Line line={line()} model={props.model} />}</Key></Show>
        }</ReadingView>
      </scrollbox>
      <box height={1} />
      <Offer model={props.model} rows={offerRows()} width={contentWidth()} />
      <ModalFooter rows={CONTROLS} align="left" />
    </ModalFrame>
  )
}

/** The one line that offers a newer request. It keeps its rows, so an offer moves nothing. */
function Offer(props: { readonly model: ContextViewModel; readonly rows: number; readonly width: number }): JSX.Element {
  const { theme } = useTheme()
  return (
    <box height={props.rows} flexShrink={0}>
      <Show when={props.model.moved()}>
        <box flexDirection={props.rows === 1 ? "row" : "column"} columnGap={1}>
          <text fg={theme.text} maxWidth={props.rows === 1 ? props.width - offerColumns(CONTEXT_ACTIONS.latest) : props.width} height={Math.max(1, props.rows - 1)} overflow="hidden" wrapMode={props.rows === 1 ? "none" : "word"} truncate>{CONTEXT_NOTES.moved}</text>
          <box flexShrink={0}><Button label={CONTEXT_ACTIONS.latest} hotkey="r" disabled={props.model.refreshing()} onPress={props.model.refresh} /></box>
        </box>
      </Show>
    </box>
  )
}

function Line(props: { readonly line: ContextLine; readonly model: ContextViewModel }): JSX.Element {
  const { theme } = useTheme()
  const indent = () => 2 * props.line.depth
  /** The line while it has the kind `kind`. The list gives each kind its own element, so the kind of
   *  one never changes, also where a failed page takes the place and the key of "Show more". */
  function as<Kind extends ContextLine["kind"]>(kind: Kind): Extract<ContextLine, { readonly kind: Kind }> | undefined {
    const { line } = props
    const matches = (candidate: ContextLine): candidate is Extract<ContextLine, { readonly kind: Kind }> => candidate.kind === kind
    return matches(line) ? line : undefined
  }
  return (
    <Switch>
      <Match when={as("heading")}>{(line) => <box id={line().key} flexShrink={0} paddingTop={1}><text fg={theme.text} attributes={BOLD}>{line().text}</text></box>}</Match>
      <Match when={as("row")}>{(line) => (
        <Choice line={line()} model={props.model} indent={indent()} size={line().size}>{`${line().open ? "▾" : "▸"} ${line().name}`}</Choice>
      )}</Match>
      <Match when={as("action")}>{(line) => <Choice line={line()} model={props.model} indent={indent() + 2}>{line().label}</Choice>}</Match>
      <Match when={as("reading")}>{(line) => <Unread line={line()} model={props.model} indent={indent() + 2} />}</Match>
      <Match when={as("switch")}>{(line) => (
        <box id={line().key} flexShrink={0} paddingLeft={indent() + 4}>
          <Button label={CONTEXT_ACTIONS.openSwitch} {...props.model.selected() === line().row ? { hotkey: "s" } : {}} onPress={() => props.model.openSwitch(line().row)} />
        </box>
      )}</Match>
      <Match when={as("text")}>{(line) => (
        <text id={line().key} flexShrink={0} paddingLeft={indent() + 4} wrapMode="word" fg={line().tone === "muted" ? theme.textMuted : theme.text}>{line().text}</text>
      )}</Match>
    </Switch>
  )
}

/** A line that the cursor can rest on. Its name gives way to its size. */
function Choice(props: { readonly line: ContextLine; readonly model: ContextViewModel; readonly indent: number; readonly size?: string; readonly children: string }): JSX.Element {
  const { theme } = useTheme()
  const hover = useHoverHighlight()
  const selected = createMemo(() => props.model.selected() === props.line.key)
  return (
    <box id={props.line.key} selectable={false} flexDirection="row" height={1} flexShrink={0} paddingLeft={props.indent}
      backgroundColor={selected() ? theme.backgroundElement : hover.background()} {...hover.handlers} onMouseDown={() => props.model.activate(props.line)}>
      <text selectable={false} flexShrink={0} fg={theme.primary}>{selected() ? "› " : "  "}</text>
      <text selectable={false} flexGrow={1} flexShrink={1} minWidth={0} wrapMode="none" truncate fg={selected() ? theme.primary : theme.text} attributes={selected() ? BOLD : undefined}>{props.children}</text>
      <Show when={props.size}>{(size) => <text selectable={false} flexShrink={0} paddingLeft={2} fg={theme.textMuted}>{size()}</text>}</Show>
    </box>
  )
}

/** A line for content that is not read yet, which the cursor can rest on. Only the button takes a press, because a press
 *  on it also reaches the line. It names Enter while the cursor is here, where Enter reads again. */
function Unread(props: { readonly line: Extract<ContextLine, { readonly kind: "reading" }>; readonly model: ContextViewModel; readonly indent: number }): JSX.Element {
  const { theme } = useTheme()
  const selected = createMemo(() => props.model.selected() === props.line.key)
  return (
    <box id={props.line.key} flexDirection="row" flexShrink={0} paddingLeft={props.indent} backgroundColor={selected() ? theme.backgroundElement : undefined}>
      <text selectable={false} flexShrink={0} fg={theme.primary}>{selected() ? "› " : "  "}</text>
      <box flexGrow={1} flexShrink={1} minWidth={0}>
        <ReadingView of={props.line.of} what={props.line.what} retry={{ hotkey: selected() ? "enter" : "", run: () => props.model.activate(props.line) }}>{() => null}</ReadingView>
      </box>
    </box>
  )
}

/** The cached opener gives each opening its own model, which closes with the chat that it shows. */
export function createContextViewSurface(host: ContextViewHost & Pick<TuiControllerHost, "modal" | "foregroundId">): () => void {
  let handle: ModalHandle | undefined
  createEffect(on(host.foregroundId, () => handle?.close(), { defer: true }))
  onCleanup(() => handle?.close())
  return () => {
    const sessionId = host.foregroundId()
    createRoot((dispose) => {
      const model = createContextViewModel(host, sessionId, () => opening.close())
      const opening = host.modal.replace(() => <ContextViewModal model={model} />, { onKey: model.key, onClose: dispose })
      handle = opening
    })
  }
}
