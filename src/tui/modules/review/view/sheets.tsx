/** @jsxImportSource @opentui/solid */
import type { ScrollBoxRenderable } from "@opentui/core"
import { createEffect, createMemo, For, Match, on, onCleanup, Switch, type JSX } from "solid-js"
import { ModalFooter } from "../../../components/modal/modal-footer.js"
import { ModalFrame, MODAL_FRAME_CHROME_ROWS, MODAL_FRAME_HORIZONTAL_INSET } from "../../../components/modal/modal-frame.js"
import { createModalScrollController } from "../../../components/modal/scroll/modal-scroll-controller.js"
import { useTheme } from "../../../context/theme.js"
import { displayWidth, truncateToWidth } from "../../../terminal/text.js"
import { placeWords, plural } from "../comment.js"
import { reviewKeys } from "../keys.js"
import type { ReviewComment } from "../../../../protocol/modules/review/index.js"
import { pathEnd, proseLines } from "../layout.js"
import type { ReviewModel } from "../model.js"

const SHEET_WIDTH = 100
/** The frame, the footer, and the empty rows around what scrolls. */
const SHEET_CHROME_ROWS = MODAL_FRAME_CHROME_ROWS + 3

/** What lies over the diff: the drafts before they are sent, or the keys. */
export function Sheets(props: { readonly model: ReviewModel }) {
  const keys = reviewKeys()
  const { theme } = useTheme()
  const warnings = createMemo(() => props.model.opened().warnings.flatMap(message => proseLines(message, sheetWidth(props.model) - MODAL_FRAME_HORIZONTAL_INSET - 2)))
  return <Switch>
    <Match when={props.model.sheet()?.kind === "send"}><SendSheet model={props.model} /></Match>
    <Match when={props.model.sheet()?.kind === "keys"}><Sheet model={props.model} title="Review" footer="esc back" rows={keys.length + warnings().length}>
      <For each={warnings()}>{line => <text fg={theme.warning} wrapMode="none" height={1} flexShrink={0}>{line}</text>}</For>
      <KeyList rows={keys} />
    </Sheet></Match>
  </Switch>
}

const sheetWidth = (model: ReviewModel) => Math.min(SHEET_WIDTH, model.geometry().diffWidth + (model.geometry().beside ? model.geometry().listWidth : 0))

function Sheet(props: { readonly model: ReviewModel; readonly title: string; readonly footer: string; readonly rows: number; readonly reveal?: () => number | undefined; readonly children: JSX.Element }) {
  const { theme } = useTheme()
  const scroll = createModalScrollController()
  // eslint-disable-next-line solid/reactivity -- the model outlives each sheet that it opens
  props.model.attachSheetScroll(scroll.scrollBy)
  let box: ScrollBoxRenderable | undefined
  createEffect(on(() => props.reveal?.(), (index) => {
    const row = index === undefined ? undefined : box?.getChildren()[index]
    if (row) scroll.scrollIntoView(row)
  }))
  onCleanup(scroll.detach)
  const height = () => Math.max(1, Math.min(props.rows, props.model.geometry().height - SHEET_CHROME_ROWS))
  return <box position="absolute" top={1} left={0} width="100%" height={props.model.geometry().height} zIndex={10} alignItems="center" justifyContent="center">
    <ModalFrame title={props.title} width={sheetWidth(props.model)} gap={1} onClose={props.model.closeSheet}>
      <scrollbox ref={(element: ScrollBoxRenderable) => { box = element; scroll.attach(element) }} height={height()} flexGrow={0} flexShrink={0} scrollX={false} viewportOptions={{ paddingRight: 1 }}
        verticalScrollbarOptions={{ trackOptions: { foregroundColor: theme.border, backgroundColor: theme.backgroundElement } }}>
        {props.children}
      </scrollbox>
      <ModalFooter rows={[props.footer]} align="left" />
    </ModalFrame>
  </box>
}

function SendSheet(props: { readonly model: ReviewModel }) {
  const inner = () => sheetWidth(props.model) - MODAL_FRAME_HORIZONTAL_INSET
  const chosen = createMemo(() => { const open = props.model.sheet(); return open?.kind === "send" ? open.chosen : undefined })
  return <Sheet model={props.model} title={`Send ${plural(props.model.drafts().length, "comment")} to this session`} reveal={chosen}
    footer={chosen() === undefined ? "enter send · ↓ choose a comment · esc back" : "enter go to it · e edit · dd delete · s send · esc back"}
    rows={props.model.drafts().reduce((sum, draft) => sum + 1 + proseLines(draft.body, inner() - 6).length, 0)}>
    <For each={props.model.drafts()}>{(draft, index) => <DraftRow model={props.model} draft={draft} active={chosen() === index()} width={inner() - 4} />}</For>
  </Sheet>
}

function DraftRow(props: { readonly model: ReviewModel; readonly draft: ReviewComment; readonly active: boolean; readonly width: number }) {
  const { theme } = useTheme()
  const mark = () => props.model.outdated(props.draft) ? "  Outdated" : ""
  const room = () => props.width - displayWidth(mark())
  return <box flexDirection="column" flexShrink={0} backgroundColor={props.active ? theme.backgroundElement : undefined} onMouseDown={() => { void props.model.showDraft(props.draft, false) }}>
    <text selectable={false} wrapMode="none" fg={props.active ? theme.text : theme.textMuted}>
      <span style={{ fg: theme.primary }}>{props.active ? "▌ " : "  "}</span>{pathEnd(placeWords(props.draft.anchor), Math.max(16, room()))}<span style={{ fg: theme.warning }}>{mark()}</span>
    </text>
    <For each={proseLines(props.draft.body, props.width - 2)}>{(line) => <text selectable={false} wrapMode="none" fg={theme.text}>{`    ${line}`}</text>}</For>
  </box>
}

const KEY_COLUMNS = 24

function KeyList(props: { readonly rows: ReturnType<typeof reviewKeys> }) {
  const { theme } = useTheme()
  return <For each={props.rows}>{([keys, action]) => <box flexDirection="row" flexShrink={0}>
    <text selectable={false} width={KEY_COLUMNS} flexShrink={0} wrapMode="none" fg={theme.primary}>{truncateToWidth(keys, KEY_COLUMNS - 1)}</text>
    <text selectable={false} wrapMode="word" fg={theme.text}>{action}</text>
  </box>}</For>
}
