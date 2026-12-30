/** @jsxImportSource @opentui/solid */

import type { ScrollBoxRenderable } from "@opentui/core"
import { Key } from "@solid-primitives/keyed"
import { useTerminalSize } from "@tui/context/terminal-size.js"
import { useTheme } from "@tui/context/theme"
import { createMemo, createSignal, Show, type JSX } from "solid-js"
import { KERNEL_COMMAND_NAMES } from "../../../protocol/commands/command-names.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import { MODAL_CONTROL_COPY, MODAL_FRAME_WIDTHS } from "../../components/modal/modal-copy.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import { ModalFrame, MODAL_FRAME_HORIZONTAL_INSET } from "../../components/modal/modal-frame.js"
import { computeModalWidth, computeResponsivePaneLayout } from "../../components/modal/modal-layout.js"
import { useListSelectionReveal } from "../../components/modal/scroll/use-list-selection-reveal.js"
import { useModalDimensions } from "../../components/modal/use-modal-dimensions.js"
import { HINT_SEPARATOR } from "../../terminal/hint-lines.js"
import { PROJECTS_VIEW_KEYS } from "../../terminal/keymap/projects-view-keys.js"
import type { SessionListKey } from "../../terminal/keymap/session-list-keys.js"
import { displayWidth } from "../../terminal/text.js"
import { ProjectPane } from "./project-pane.js"
import { ProjectColumns, ProjectRow } from "./project-row.js"
import type { ProjectsView } from "./projects-modal-types.js"
import { firstReadWords } from "../../../protocol/runtime/reading.js"

/** The frame, the blank lines above the panes and above the footer, and one
 *  line that stays free on the screen. */
const RESERVED_ROWS = 8
const MAX_HEIGHT = 24
/** The search field, its blank line, and the names of the columns. */
const LIST_CHROME_ROWS = 3
const LIST_MIN_ROWS = 3
/** The names and the numbers need more columns than the facts beside them. */
const LIST_SHARE = 0.6

const hintRow = (keys: readonly SessionListKey[], short: boolean): string =>
  keys.map(({ key, label, shortLabel }) => `${key} ${short ? shortLabel ?? label : label}`).join(HINT_SEPARATOR)

const { newChat, add, place, delete: remove, close } = PROJECTS_VIEW_KEYS
/** The most that a row offers. No other row's footer is wider. */
const WIDEST_KEYS = [newChat, add, place, remove, close]

/** Every project of this machine: a list with a search, and beside it the
 *  facts of the selected project or the act on it (PI-INTERACTION-257). */
export function ProjectsModal(props: { readonly view: ProjectsView }): JSX.Element {
  const dimensions = useTerminalSize()
  const contentWidth = createMemo(() => computeModalWidth(dimensions().width, MODAL_FRAME_WIDTHS.projects) - MODAL_FRAME_HORIZONTAL_INSET)
  const widest = () => props.view.canAdd ? WIDEST_KEYS : WIDEST_KEYS.filter((key) => key !== add)
  const shortKeys = createMemo(() => displayWidth(hintRow(widest(), false)) > contentWidth())
  const { modalWidth, listMaxHeight, footerLines, termWidth } = useModalDimensions(MODAL_FRAME_WIDTHS.projects, {
    reservedRows: RESERVED_ROWS, maxHeight: MAX_HEIGHT,
    footerVariants: () => [hintRow(widest(), shortKeys()), ...Object.values(MODAL_CONTROL_COPY.projects)].map((row) => [row]),
  })
  const layout = createMemo(() => computeResponsivePaneLayout(termWidth(), contentWidth(), listMaxHeight(), LIST_CHROME_ROWS + LIST_MIN_ROWS, LIST_SHARE))
  const beside = () => layout().mode === "split"
  // Below the list, an act takes the lines of the list too, so a small terminal shows all its words.
  const listShown = () => beside() || props.view.pane() === undefined
  const viewportHeight = () => Math.max(1, layout().listHeight - LIST_CHROME_ROWS)

  const footer = createMemo(() => {
    const pane = props.view.pane()
    if (pane !== undefined) return MODAL_CONTROL_COPY.projects[pane.kind]
    if (props.view.rows().length === 0) return props.view.canAdd ? hintRow([add, close], false) : MODAL_CONTROL_COPY.projects.none
    // Enter does what ctrl+r does where the folder is gone, and one name says it.
    const actions = props.view.actions().filter((action, index, all) => all.findIndex(({ label }) => label === action.label) === index)
    return hintRow([...actions, ...(props.view.canAdd ? [add] : []), close], shortKeys())
  })

  return (
    <ModalFrame title={KERNEL_COMMAND_NAMES.projects} width={modalWidth()} onClose={props.view.closeProjectsModal}>
      <box paddingTop={1} flexDirection={beside() ? "row" : "column"} gap={beside() ? layout().gap : 0}>
        <ProjectList view={props.view} visible={listShown()} width={layout().listWidth} height={layout().listHeight} viewportHeight={viewportHeight()} />
        {/* The rule above the pane takes the line of the gap. */}
        <ProjectPane view={props.view} beside={beside()} width={layout().previewWidth} height={listShown() ? layout().previewHeight + (beside() ? 0 : layout().gap) : listMaxHeight()} />
      </box>
      <box paddingTop={1}><ModalFooter rows={[footer()]} lines={footerLines()} /></box>
    </ModalFrame>
  )
}

function ProjectList(props: { readonly view: ProjectsView; readonly visible: boolean; readonly width: number; readonly height: number; readonly viewportHeight: number }): JSX.Element {
  const { theme } = useTheme()
  const [scrollbox, setScrollbox] = createSignal<ScrollBoxRenderable>()
  const ids = createMemo(() => props.view.rows().map((row) => row.id))

  useListSelectionReveal({
    viewport: scrollbox,
    revision: () => props.view.navigationRevision(),
    layout: () => [ids(), props.viewportHeight],
    fixedKeys: ids,
    selectedKey: () => ids()[props.view.cursor()],
    elements: () => [],
    reveal(viewport) {
      if (ids().length === 0) return false
      const line = props.view.cursor()
      if (line < viewport.scrollTop) viewport.scrollTo(line)
      else if (line >= viewport.scrollTop + props.viewportHeight) viewport.scrollTo(line - props.viewportHeight + 1)
      return true
    },
  })

  const nothing = () => {
    if (!props.view.ready()) return firstReadWords("Reading the projects")
    return props.view.filterPresentation().value.trim() === "" ? "No projects yet" : "No results found"
  }
  return (
    <box visible={props.visible} width={props.width} height={props.height} flexShrink={0} flexDirection="column">
      <box flexShrink={0} paddingLeft={2} paddingRight={2} paddingBottom={1}>
        <ControlledTextField presentation={props.view.filterPresentation()} focused={props.view.pane() === undefined} placeholder="Search" width={Math.max(1, props.width - 4)} textColor={theme.text} placeholderColor={theme.textMuted}
          selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} />
      </box>
      <Show when={ids().length > 0} fallback={<box paddingLeft={2}><text fg={theme.textMuted}>{nothing()}</text></box>}>
        <ProjectColumns width={props.width} />
        <scrollbox ref={(el: ScrollBoxRenderable) => { setScrollbox(el) }} height={props.viewportHeight} scrollbarOptions={{ visible: false }}>
          <Key each={props.view.rows()} by="id">{(row, index) => (
            <ProjectRow row={row()} path={props.view.pathOf(row().id)} selected={props.view.cursor() === index()} deleting={props.view.deleting().has(row().id)} now={props.view.now()} width={props.width} onSelect={() => props.view.selectRow(index())} />
          )}</Key>
        </scrollbox>
      </Show>
    </box>
  )
}