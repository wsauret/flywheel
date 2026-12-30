/** @jsxImportSource @opentui/solid */
import type { ScrollBoxRenderable } from "@opentui/core"
import { Key } from "@solid-primitives/keyed"
import { createEffect, createMemo, createRoot, createSignal, Index, on, onCleanup, Show, untrack, type JSX } from "solid-js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { formatClock, formatDateTime } from "../../../protocol/client/format.js"
import { arriving, shownOf } from "../../../protocol/runtime/reading.js"
import { createReadRetry } from "../../../protocol/client/runtime/background-reads.js"
import { explainedByConnection, lostWithLane } from "../../../protocol/client/runtime/connection-failures.js"
import { UNANSWERED_ACTION } from "../../../protocol/client/runtime/copy/runtime-fault-copy.js"
import { CLOUD_AGENTS_COMMAND_NAME, cloudAgentsDomain, type CloudAgentsView } from "../../../protocol/modules/cloud-agents.js"
import { type CloudAgentsAction, cloudAgentsCountsTime, type CloudAgentsItem, type CloudAgentsRow, cloudAgentsRows, cloudAgentsScreen, cloudAgentsStart, keepCloudAgentsView } from "../../../protocol/modules/cloud-agents/surface.js"
import { driveCloudAgentsSurface } from "../../../protocol/modules/cloud-agents/surface-driver.js"
import { Button } from "../../components/controls/button.js"
import { createModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import { createListModalKeys, type ListModalKeyEvent } from "../../components/modal/select/modal-list-keys.js"
import { ModalSelect } from "../../components/modal/select/modal-select.js"
import { asksRetry, READING_RETRY_HOTKEY } from "../../components/modal/reading-retry.js"
import { ReadingView } from "../../components/modal/reading-view.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { ModalFrame } from "../../components/modal/modal-frame.js"
import type { ModalHandle } from "../../components/modal-stack.js"
import { useModalDimensions } from "../../components/modal/use-modal-dimensions.js"
import { useTheme } from "../../context/theme.js"
import { createKeyedListSelection } from "../../components/modal/select/create-keyed-list-selection.js"
import { copyNotice } from "../../terminal/clipboard.js"
import { BOLD } from "../../terminal/text-attributes.js"
import type { TuiControllerHost } from "../../tui-module.js"

type Host = Pick<TuiControllerHost, "client" | "onLane" | "read" | "modal" | "enabled" | "clipboard" | "showToast" | "runtimeOpensBrowser">
type Control = Extract<CloudAgentsItem, { readonly kind: "choice" | "switch" | "disclosure" | "action" }>

const isControl = (item: CloudAgentsItem): item is Control => item.kind === "choice" || item.kind === "switch" || item.kind === "disclosure" || item.kind === "action"

/** One opening: the shared driver holds what the surface shows, and this holds the two highlights and which list of choices is open. */
function createCloudAgentsModel(host: Host, argument: string | undefined, close: () => void) {
  const view = createMemo<CloudAgentsView | undefined>((last) => keepCloudAgentsView(last, host.read(cloudAgentsDomain) ?? undefined))
  const [state, setState] = createSignal(cloudAgentsStart(argument, untrack(view)))
  const [now, setNow] = createSignal(Date.now())
  const [list, setList] = createSignal<"profile" | "region">()
  const scroll = createModalScrollController()
  const pinnedScroll = createModalScrollController()

  const driver = driveCloudAgentsSurface({
    argument, view, client: { query: host.client.query, dispatch: host.client.dispatch, onLane: host.onLane }, createReadRetry, explainedByConnection, show: setState,
    copy: (text, subject) => { void host.clipboard.copy(text).then((outcome) => { host.showToast(copyNotice(outcome, subject)) }) },
    failure: (cause) => lostWithLane(cause) ? UNANSWERED_ACTION : errorMessage(cause),
  })
  onCleanup(driver.close)
  createEffect(on(view, () => { setNow(Date.now()); driver.viewChanged() }))
  createEffect(on(host.enabled, (enabled) => { if (!enabled) close() }, { defer: true }))
  const counts = createMemo(() => { const current = view(); return current !== undefined && cloudAgentsCountsTime(current) })
  createEffect(on(counts, (counting) => {
    if (!counting) return
    const ticker = setInterval(() => { setNow(Date.now()) }, 1_000)
    onCleanup(() => { clearInterval(ticker) })
  }))

  const reading = createMemo(() => cloudAgentsScreen(view(), state(), { now: now(), formatClock, formatDateTime, opensBrowser: host.runtimeOpensBrowser }))
  const screen = () => shownOf(reading())
  const retry = () => { driver.act("retry", { type: "again" }) }
  const page = createMemo(() => screen()?.page)
  const controls = createMemo(() => [...screen()?.items ?? [], ...screen()?.notUpdated?.ways ?? []].filter(isControl))
  const selection = createKeyedListSelection(() => controls().map(({ id }) => id))
  createEffect(on(page, () => { selection.reset(); scroll.scrollTo(0) }, { defer: true }))
  const refusal = createMemo(() => { const item = screen()?.refusal; return item?.kind === "text" ? item.text : undefined })
  createEffect(on(refusal, () => { pinnedScroll.scrollTo(0) }, { defer: true }))

  const listed = createMemo(() => { const open = list(); return open && controls().find((item) => item.kind === "choice" && item.id === open) })
  const options = createMemo(() => { const item = listed(); return item?.kind === "choice" ? item.options.map((value, rowIndex) => ({ kind: "option" as const, id: value, rowIndex, option: { id: value, title: value, value } })) : [] })
  const optionSelection = createKeyedListSelection(() => options().map(({ id }) => id))

  function activate(id: string): void {
    const index = controls().findIndex((control) => control.id === id)
    const item = controls()[index]
    if (item === undefined || !selection.claim(index)) return
    if (item.kind !== "choice") driver.act(item.id, item.act)
    else if (item.id === "scope") {
      const other = item.options.find((option) => option !== item.value)
      if (other !== undefined) driver.choose(item.id, other)
    } else {
      setList(item.id)
      optionSelection.choose(item.value)
    }
  }
  function choose(index: number): void {
    const open = list()
    const row = options()[index]
    if (open === undefined || row === undefined || !optionSelection.claim(index)) return
    setList(undefined)
    driver.choose(open, row.option.value)
  }
  function back(): void {
    const to = screen()?.back
    if (list() !== undefined) setList(undefined)
    else if (to !== undefined) driver.act("back", to)
    else close()
  }
  const canGoBack = () => list() !== undefined || screen()?.back !== undefined

  const pageKeys = createListModalKeys<Control>({
    rows: controls, cursor: selection.cursor, setCursor: selection.select, selectable: () => true,
    onSelect: () => { const id = selection.key(); if (id !== undefined) activate(id) },
    onClose: back,
    extra: (event) => {
      if (asksRetry(event, reading())) {
        event.preventDefault?.()
        retry()
        return true
      }
      const name = event.name.toLowerCase()
      const paged = name === "pageup" ? -1 : name === "pagedown" ? 1 : undefined
      const step = name === "left" || (name === "tab" && event.shift === true) ? -1 : name === "right" || name === "tab" ? 1 : undefined
      if (paged === undefined && step === undefined) return false
      event.preventDefault?.()
      // The reason is what the person reads first, and no other key reaches the rest of a long one.
      if (paged !== undefined) ((paged > 0 ? pinnedScroll.hasBelow() : pinnedScroll.hasAbove()) ? pinnedScroll : scroll).pageBy(paged)
      else if (step !== undefined && controls().length > 0) selection.select((selection.cursor() + step + controls().length) % controls().length)
      return true
    },
  })
  const listKeys = createListModalKeys({
    rows: options, cursor: optionSelection.cursor, setCursor: optionSelection.select, onSelect: choose, onClose: back,
  })
  const key = (event: ListModalKeyEvent): void => { (list() === undefined ? pageKeys : listKeys)(event) }
  return { reading, retry, screen, page, selected: selection.key, navigationRevision: selection.revision, listCursor: optionSelection.cursor, list, listed, options, choose, activate, back, canGoBack, key, close, scroll, pinnedScroll }
}
type CloudAgentsModel = ReturnType<typeof createCloudAgentsModel>

/** Lines that belong together stay together: the facts under their heading, and what a problem says with its advice. */
function startsGroup(previous: CloudAgentsRow | undefined, row: CloudAgentsRow): boolean {
  const kind = (of: CloudAgentsRow) => of.item === undefined ? "actions" : of.item.kind === "text" || of.item.kind === "reading" || of.item.kind === "list" || of.item.kind === "block" ? "prose" : of.item.kind === "heading" ? "heading" : "facts"
  if (previous === undefined || kind(previous) === "heading") return false
  return kind(previous) !== kind(row)
}

const FOOTER = { page: "↑↓ navigate · enter choose · pgup/pgdn scroll", list: "↑↓ navigate · enter choose · esc back" } as const

function CloudAgentsModal(props: { readonly model: CloudAgentsModel }) {
  const { theme } = useTheme()
  const footer = () => props.model.list() !== undefined ? FOOTER.list : `${FOOTER.page} · esc ${props.model.canGoBack() ? "back" : "close"}`
  const { modalWidth, listMaxHeight } = useModalDimensions(84, { footerVariants: () => [[`${FOOTER.page} · esc close`], [FOOTER.list]], maxHeight: 28 })
  const rows = createMemo(() => cloudAgentsRows(props.model.screen()?.items ?? []))
  const [viewport, setViewport] = createSignal<ScrollBoxRenderable>()
  createEffect(on(viewport, (scrollbox) => {
    if (scrollbox) props.model.scroll.attach(scrollbox)
    onCleanup(() => { props.model.scroll.detach(); props.model.scroll.reset() })
  }))
  // Only the person's own move scrolls. An update from the runtime leaves the reader where they are.
  createEffect(on([() => props.model.navigationRevision(), viewport], ([revision, scrollbox]) => {
    const id = props.model.selected()
    const element = revision === 0 || id === undefined ? undefined : scrollbox?.content.findDescendantById(controlId(id))
    if (element) props.model.scroll.scrollIntoView(element, { preferTop: true })
  }))
  // A page keeps one height while what it reads arrives, so nothing on it moves. The short first page has no reading.
  const height = () => props.model.page() === "intro" ? undefined : listMaxHeight()
  const title = () => { const page = props.model.screen()?.title; return page === undefined ? CLOUD_AGENTS_COMMAND_NAME : `${CLOUD_AGENTS_COMMAND_NAME} › ${page}` }
  return <ModalFrame title={title()} width={modalWidth()} onClose={props.model.close} back={props.model.canGoBack() ? { label: "Back", onPress: props.model.back } : undefined}>
    <box height={1} />
    {/* The page stays mounted below a list of choices, so it comes back with its place. */}
    <box flexDirection="column" visible={props.model.list() === undefined}>
      <ReadingView of={props.model.reading()} what="cloud agents" retry={{ hotkey: READING_RETRY_HOTKEY, run: props.model.retry }}>{() =>
        <box flexDirection="column" height={height()} maxHeight={listMaxHeight()}>
          <scrollbox ref={(element: ScrollBoxRenderable) => { setViewport(element) }} flexGrow={1} flexShrink={1} minHeight={1} scrollbarOptions={{ visible: false }}>
            <Key each={rows()} by="key">{(row, index) => <RowView row={row()} gap={startsGroup(rows()[index() - 1], row())} model={props.model} />}</Key>
          </scrollbox>
          <Pinned model={props.model} height={listMaxHeight()} />
        </box>
      }</ReadingView>
      <box paddingTop={1}><ModalFooter rows={[footer()]} /></box>
    </box>
    <Show when={props.model.list()}>
      <ModalSelect result={{ rows: props.model.options(), totalMatches: props.model.options().length, capped: false }} cursor={props.model.listCursor()} current={currentChoice(props.model.listed())} theme={theme} listMaxHeight={listMaxHeight()} onRowClick={props.model.choose} footerRows={[footer()]} />
    </Show>
  </ModalFrame>
}

/** The rows that every page keeps for the reason of a refused act, so the page does not move when one comes or goes. */
const REASON_ROWS = 2

/** Why the runtime refused the last act, and why the page above could not be read again, with the ways on. A longer
 *  refusal scrolls in its place. Only a failed reread takes more rows from the page, and the frame keeps its height. A
 *  long policy scrolls in at most half of `height`, so the page and the buttons stay in sight. */
function Pinned(props: { readonly model: CloudAgentsModel; readonly height: number }) {
  const rows = createMemo(() => { const shown = props.model.screen(); return cloudAgentsRows([...shown?.refusal ? [shown.refusal] : [], ...shown?.notUpdated ? [shown.notUpdated.reason, ...shown.notUpdated.ways] : []]) })
  const row = (shown: () => CloudAgentsRow) => <RowView row={shown()} gap={false} model={props.model} />
  const most = () => Math.max(1, Math.floor(props.height / 2) - 2)
  const place = () => Math.min(REASON_ROWS, most())
  onCleanup(() => { props.model.pinnedScroll.detach(); props.model.pinnedScroll.reset() })
  return <box flexDirection="column" flexShrink={0} paddingTop={1}>
    <scrollbox ref={(element: ScrollBoxRenderable) => { props.model.pinnedScroll.attach(element) }} height="auto" contentOptions={{ minHeight: 0 }} minHeight={place()} maxHeight={props.model.screen()?.notUpdated === undefined ? place() : most()}><Key each={rows().filter(({ item }) => item !== undefined)} by="key">{row}</Key></scrollbox>
    <Key each={rows().filter(({ actions }) => actions !== undefined)} by="key">{row}</Key>
  </box>
}

const controlId = (id: string): string => `cloud-agents-${id}`
const currentChoice = (item: CloudAgentsItem | undefined): string | undefined => item?.kind === "choice" ? item.value : undefined

function RowView(props: { readonly row: CloudAgentsRow; readonly gap: boolean; readonly model: CloudAgentsModel }): JSX.Element {
  return <box flexDirection="column" flexShrink={0} paddingTop={props.gap ? 1 : 0}>
    <Show when={props.row.actions}>{(shown) =>
      <box flexDirection="row" flexWrap="wrap" columnGap={1} paddingLeft={GUTTER}>
        <Key each={shown()} by="id">{(action) => <box id={controlId(action().id)}>
          <Button label={action().working ? `${action().label}...` : action().label} muted={action().look === "plain"} waiting={action().working || action().act === undefined} focused={props.model.selected() === action().id} onPress={() => { props.model.activate(action().id) }} />
        </box>}</Key>
      </box>
    }</Show>
    <Show when={props.row.item}>{(shown) => <ItemView item={shown()} model={props.model} />}</Show>
  </box>
}

/** The columns of the cursor before every line. */
const GUTTER = 2

function ItemView(props: { readonly item: Exclude<CloudAgentsItem, CloudAgentsAction>; readonly model: CloudAgentsModel }): JSX.Element {
  const { theme } = useTheme()
  const color = (tone: "muted" | "success" | "warning" | "error" | undefined) => tone === undefined ? theme.text : tone === "muted" ? theme.textMuted : theme[tone]
  const line = createMemo(() => {
    const { item } = props
    switch (item.kind) {
      case "fact": return { label: item.label, value: item.value, valueColor: color(item.tone), detail: item.detail }
      case "choice": return { label: item.label, value: item.id === "scope"
        ? item.options.map((option) => option === item.value ? `[${option}]` : option).join(" / ")
        : `${item.value ?? item.placeholder} ›`, valueColor: item.value === undefined ? theme.textMuted : theme.text, detail: undefined }
      case "switch": return { label: item.label, value: item.working ? "saving..." : item.on ? "On" : "Off", valueColor: item.working || item.act === undefined || !item.on ? theme.textMuted : theme.success, detail: item.detail }
      case "disclosure": return { label: item.label, value: `${item.value} ${item.open ? "▾" : "▸"}`, valueColor: theme.text, detail: undefined }
      default: return undefined
    }
  })
  const control = () => props.item.kind === "choice" || props.item.kind === "switch" || props.item.kind === "disclosure" ? props.item.id : undefined
  const selected = () => control() !== undefined && props.model.selected() === control()
  const prose = () => props.item.kind === "text" || props.item.kind === "heading" ? props.item : undefined
  return <>
    <Show when={prose()}>{(shown) => {
      const heading = () => shown().kind === "heading"
      const tone = () => { const current = shown(); return current.kind === "text" ? current.tone : undefined }
      return <box paddingLeft={GUTTER}><text fg={color(tone())} attributes={heading() ? BOLD : undefined} wrapMode="word">{shown().text}</text></box>
    }}</Show>
    <Show when={props.item.kind === "reading" ? props.item : undefined}>{(shown) =>
      <box paddingLeft={GUTTER}><ReadingView of={arriving(undefined)} what={shown().what} retry={{ hotkey: READING_RETRY_HOTKEY, run: props.model.retry }}>{() => <></>}</ReadingView></box>
    }</Show>
    <Show when={props.item.kind === "list" ? props.item : undefined}>{(list) =>
      <Index each={list().entries}>{(entry) => <box flexDirection="row" paddingLeft={GUTTER}><text flexShrink={0} fg={theme.text}>{"- "}</text><text flexShrink={1} fg={theme.text} wrapMode="word">{entry()}</text></box>}</Index>
    }</Show>
    <Show when={props.item.kind === "block" ? props.item : undefined}>{(block) =>
      <box marginLeft={GUTTER} paddingLeft={1} paddingRight={1} backgroundColor={theme.backgroundElement}><text fg={theme.text} wrapMode="char">{block().text}</text></box>
    }</Show>
    <Show when={line()}>{(shown) =>
      <box id={controlId(props.item.id)} flexDirection="column" backgroundColor={selected() ? theme.backgroundElement : undefined} onMouseDown={() => { const id = control(); if (id !== undefined) props.model.activate(id) }}>
        <box flexDirection="row" justifyContent="space-between" gap={2}>
          <text selectable={props.item.kind === "fact" || props.item.id.startsWith("file-")} flexShrink={1} minWidth={0} overflow="hidden" wrapMode="none" truncate>
            <span style={{ fg: theme.primary }}>{selected() ? "> " : "  "}</span>
            <span style={{ fg: theme.text }}>{shown().label}</span>
          </text>
          <text selectable={props.item.kind !== "switch" && control() !== "scope"} flexShrink={0} wrapMode="none" fg={shown().valueColor}>{shown().value}</text>
        </box>
        <Show when={shown().detail}>{(detail) => <box paddingLeft={GUTTER}><text fg={theme.textMuted} wrapMode="word">{detail()}</text></box>}</Show>
      </box>
    }</Show>
  </>
}

/** Each opening has a fresh owner, which its close releases. */
export function createCloudAgentsSurface(host: Host): (argument?: string) => void {
  let handle: ModalHandle | undefined
  onCleanup(() => handle?.close())
  return (argument) => {
    handle?.close()
    createRoot((dispose) => {
      const model = createCloudAgentsModel(host, argument, () => opening.close())
      const opening = host.modal.replace(() => <CloudAgentsModal model={model} />, { onKey: model.key, onClose: dispose })
      handle = opening
    })
  }
}
