/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable } from "@opentui/core"
import { batch, createMemo, createSignal, For, onCleanup, onMount, Show, type Accessor } from "solid-js"
import { projectNameOf, settingScopeMark } from "../../../../protocol/client/format.js"
import { DEFAULT_HEADER_TABS } from "../../../../protocol/client/session/header/header-choice.js"
import { headerRowWords, type HeaderRow } from "../../../../protocol/client/session/header/header-composition.js"
import { KERNEL_COMMAND_NAMES } from "../../../../protocol/commands/command-names.js"
import { settingCatalogRow } from "../../../../protocol/settings/setting-catalog.js"
import type { SurfaceRequest } from "../../../commands/command-surfaces.js"
import { HEADER_ROWS } from "../../../components/chrome/header-layout.js"
import { useHoverHighlight } from "../../../components/controls/use-hover-highlight.js"
import type { ModalContext, ModalHandle } from "../../../components/modal-stack.js"
import { MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "../../../components/modal/modal-copy.js"
import { ModalFooter } from "../../../components/modal/modal-footer.js"
import { MODAL_FRAME_CHROME_ROWS, MODAL_FRAME_CLOSE_WIDTH, MODAL_FRAME_HORIZONTAL_INSET, ModalFrame, useModalContentWidth } from "../../../components/modal/modal-frame.js"
import { useKeyedListScroll } from "../../../components/modal/scroll/use-keyed-list-scroll.js"
import { createListModalKeys } from "../../../components/modal/select/modal-list-keys.js"
import { firstSelectableRow } from "../../../components/modal/select/modal-select-helpers.js"
import { useTerminalSize } from "../../../context/terminal-size.js"
import { useTheme } from "../../../context/theme.js"
import { fittedScopeMark } from "../../../modals/settings/scope-mark.js"
import type { HeaderDisplay } from "../../state/create-header-display.js"
import { wrapHintRows } from "../../../terminal/hint-lines.js"
import { BOLD } from "../../../terminal/text-attributes.js"
import { displayWidth, truncateToWidth } from "../../../terminal/text.js"

type EditedHeader = Pick<HeaderDisplay, "chosen" | "others" | "drawn" | "keptTabs" | "move" | "save" | "saving" | "setEditing">

type EditorLine =
  | { readonly kind: "reading"; readonly key: string; readonly row: HeaderRow; readonly shown: boolean }
  | { readonly kind: "tabs" | "reset" | "blank" | "heading"; readonly key: string; readonly text: string }

type ControlLine = Exclude<EditorLine, { readonly kind: "blank" | "heading" }>

/** The marker, the checkbox, and their spaces before a reading's name. */
const NAME_INDENT = 6

const SAVING = "Saving..."

function editorLines(header: EditedHeader): readonly EditorLine[] {
  const readings = (rows: readonly HeaderRow[], shown: boolean): EditorLine[] => rows.map((row) => ({ kind: "reading", key: `reading:${row.id}`, row, shown }))
  const chosen = header.chosen()
  const others = header.others()
  return [
    { kind: "heading", key: "heading:shown", text: "Shown, left to right" },
    ...(chosen.length > 0 ? readings(chosen, true) : [{ kind: "heading", key: "none", text: "  Nothing" } as const]),
    ...(others.length > 0 ? [{ kind: "blank", key: "blank:others", text: "" } as const, { kind: "heading", key: "heading:others", text: "Not shown" } as const] : []),
    ...readings(others, false),
    { kind: "blank", key: "blank:controls", text: "" },
    { kind: "tabs", key: "tabs", text: "Tabs always shown" },
    { kind: "reset", key: "reset", text: "Reset to default" },
  ]
}

const isControl = (line: EditorLine): line is ControlLine => line.kind !== "blank" && line.kind !== "heading"

/** Opens the header editor of the project at `projectRoot` under the header,
 *  which stays visible and open to the mouse, previews every chosen reading,
 *  and follows each change: over Settings from its Header row, which passes
 *  `push`, and alone from the header command (PI-INTERACTION-232). */
export function createHeaderEditor(deps: { readonly modal: Pick<ModalContext, "replace">; readonly header: EditedHeader; readonly projectRoot: Accessor<string> }): (request: SurfaceRequest) => void {
  const { header } = deps
  const dimensions = useTerminalSize()
  const width = () => Math.min(MODAL_FRAME_WIDTHS.header, dimensions().width - 2)
  return ({ push = deps.modal.replace }) => {
    const lines = () => editorLines(header)
    // The selection names a line, so it stays with a reading that an edit or a drag in the header moves.
    const [selected, setSelected] = createSignal(lines()[firstSelectableRow(lines(), isControl)]?.key)
    const cursor = () => {
      const at = lines().findIndex((line) => line.key === selected())
      return at === -1 ? firstSelectableRow(lines(), isControl) : at
    }

    function activate(index: number): void {
      const line = lines()[index]
      if (line === undefined || !isControl(line)) return
      setSelected(line.key)
      if (line.kind === "reading") void header.save({ kind: line.shown ? "remove" : "add", id: line.row.id })
      if (line.kind === "reset") batch(() => {
        void header.save({ kind: "reset" })
        void header.save({ kind: "tabs", count: DEFAULT_HEADER_TABS })
      })
    }

    function step(index: number, by: 1 | -1): void {
      const line = lines()[index]
      if (line === undefined || !isControl(line)) return
      setSelected(line.key)
      if (line.kind === "tabs") {
        const count = Math.max(0, header.keptTabs() + by)
        if (count !== header.keptTabs()) void header.save({ kind: "tabs", count })
      }
      if (line.kind === "reading" && line.shown) {
        const ids = header.chosen().map(({ id }) => id)
        const place = ids.indexOf(line.row.id) + by
        if (place >= 0 && place < ids.length) void header.save(header.move(line.row.id, ids.filter((id) => id !== line.row.id), place))
      }
    }

    const handle: ModalHandle = push(() => (
      <HeaderEditor header={header} project={projectNameOf(deps.projectRoot())} lines={lines} cursor={cursor()} width={width()} onActivate={activate} onStep={step} onClose={() => handle.close()} />
    ), {
      anchor: () => ({ left: Math.max(0, dimensions().width - width() - 1), top: HEADER_ROWS }),
      uncoveredRows: HEADER_ROWS,
      onKey: createListModalKeys({
        rows: lines, cursor, setCursor: (index) => setSelected(lines()[index]?.key), onSelect: activate, onClose: () => handle.close(), selectable: isControl,
        extra: (event) => {
          const { name } = event
          if (name !== "space" && name !== "left" && name !== "right") return false
          event.preventDefault?.()
          if (name === "space") activate(cursor())
          else step(cursor(), name === "left" ? -1 : 1)
          return true
        },
      }),
    })
  }
}

function HeaderEditor(props: {
  readonly header: EditedHeader
  readonly project: string
  readonly lines: Accessor<readonly EditorLine[]>
  readonly cursor: number
  readonly width: number
  readonly onActivate: (index: number) => void
  readonly onStep: (index: number, by: 1 | -1) => void
  readonly onClose: () => void
}) {
  const { theme } = useTheme()
  const dimensions = useTerminalSize()
  const [scrollbox, setScrollbox] = createSignal<ScrollBoxRenderable>()
  // Solid cleans up a replaced popup before the next one mounts, so opening the editor again keeps the preview on.
  onMount(() => props.header.setEditing(true))
  onCleanup(() => props.header.setEditing(false))
  const lines = createMemo(() => props.lines())
  const byKey = createMemo(() => new Map(lines().map((line, index) => [line.key, { line, index }])))
  const keys = createMemo(() => lines().map(({ key }) => key))
  const hints = () => {
    const kind = lines()[props.cursor]?.kind
    return kind === "tabs" || kind === "reset" ? MODAL_CONTROL_COPY.header[kind] : MODAL_CONTROL_COPY.header.reading
  }
  // The most lines that any of the hint rows takes, so the popup keeps its height while the selection moves.
  const footerLines = () => Math.max(...Object.values(MODAL_CONTROL_COPY.header).map((row) => wrapHintRows([row], props.width - MODAL_FRAME_HORIZONTAL_INSET).length))
  // The rest of the screen under the header, less the frame, a blank row, and the footer.
  const height = () => Math.max(1, Math.min(lines().length, dimensions().height - HEADER_ROWS - MODAL_FRAME_CHROME_ROWS - 1 - footerLines()))
  useKeyedListScroll({ scrollbox, keys, cursor: () => props.cursor, anchor: () => props.cursor, height })
  // The room of the saving note stays free, so the mark does not come and go with each save.
  const mark = () => fittedScopeMark(
    settingScopeMark(settingCatalogRow("header").scope, { project: props.project, profile: undefined }),
    props.width - MODAL_FRAME_HORIZONTAL_INSET - displayWidth(KERNEL_COMMAND_NAMES.header) - displayWidth(SAVING) - 1 - MODAL_FRAME_CLOSE_WIDTH,
  )
  return (
    <ModalFrame title={KERNEL_COMMAND_NAMES.header} width={props.width} onClose={() => props.onClose()}
      titleContent={<text wrapMode="none"><span style={{ fg: theme.primary, attributes: BOLD }}>{KERNEL_COMMAND_NAMES.header}</span><span style={{ fg: theme.textMuted }}>{mark()}</span></text>}
      titleAccessory={<Show when={props.header.saving()}><text fg={theme.textMuted}>{SAVING}</text></Show>}>
      <scrollbox ref={(element: ScrollBoxRenderable) => { setScrollbox(element) }} height={height()} scrollbarOptions={{ visible: false }}>
        <For each={keys()}>{(key) => (
          <Line header={props.header} entry={() => byKey().get(key)} selected={() => keys()[props.cursor] === key} onActivate={props.onActivate} onStep={props.onStep} />
        )}</For>
      </scrollbox>
      <box height={1} />
      <ModalFooter rows={[hints()]} lines={footerLines()} align="left" />
    </ModalFrame>
  )
}

function Line(props: {
  readonly header: EditedHeader
  readonly entry: Accessor<{ readonly line: EditorLine; readonly index: number } | undefined>
  readonly selected: Accessor<boolean>
  readonly onActivate: (index: number) => void
  readonly onStep: (index: number, by: 1 | -1) => void
}) {
  const { theme } = useTheme()
  const contentWidth = useModalContentWidth()
  const control = () => {
    const line = props.entry()?.line
    return line !== undefined && isControl(line) ? line : undefined
  }
  const hover = useHoverHighlight(() => control() !== undefined)
  const color = () => {
    const line = props.entry()?.line
    if (props.selected()) return theme.primary
    return line?.kind === "heading" || line?.kind === "reset" || (line?.kind === "reading" && !line.shown) ? theme.textMuted : theme.text
  }
  const valueColumn = createMemo(() => NAME_INDENT + 2 + Math.max(...[...props.header.chosen(), ...props.header.others()].map(({ label }) => displayWidth(label)), 0))
  const text = () => {
    const line = props.entry()?.line
    if (line === undefined || line.kind === "blank") return " "
    if (line.kind === "heading") return ` ${line.text}`
    const marker = props.selected() ? "› " : "  "
    if (line.kind !== "reading") return `${marker}${line.text}`
    const name = `${marker}[${line.shown ? "x" : " "}] ${line.row.label}`
    const words = headerRowWords(line.row, !line.shown || props.header.drawn().some(({ id }) => id === line.row.id))
    return truncateToWidth(name + " ".repeat(Math.max(2, valueColumn() - displayWidth(name))) + words, contentWidth())
  }
  const step = (by: 1 | -1) => {
    const entry = props.entry()
    if (entry !== undefined) props.onStep(entry.index, by)
  }
  return (
    <box flexDirection="row" height={1} flexShrink={0} selectable={false} backgroundColor={hover.background()} {...hover.handlers}
      onMouseDown={() => { const entry = props.entry(); if (entry !== undefined) props.onActivate(entry.index) }}>
      <text selectable={false} fg={color()} wrapMode="none" width={control()?.kind === "tabs" ? valueColumn() - 1 : undefined}>{text()}</text>
      <Show when={control()?.kind === "tabs"}>
        <box selectable={false} paddingLeft={1} paddingRight={1} onMouseDown={() => step(-1)}><text selectable={false} fg={color()}>‹</text></box>
        <text selectable={false} fg={color()}>{props.header.keptTabs()}</text>
        <box selectable={false} paddingLeft={1} paddingRight={1} onMouseDown={() => step(1)}><text selectable={false} fg={color()}>›</text></box>
      </Show>
    </box>
  )
}
