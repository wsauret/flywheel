/** @jsxImportSource @opentui/solid */

import { StyledText, fg as stFg, link as stLink, underline as stUnderline, type ColorInput, type TextRenderable } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import type { TuiTheme } from "@tui/context/theme/tui-theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { useHoverHighlight } from "@tui/components/controls/use-hover-highlight"
import { MODAL_FRAME_HORIZONTAL_INSET, ModalFrame } from "@tui/components/modal/modal-frame"
import { ModuleView } from "@tui/components/modal/reading-view"
import { ModalFooter } from "@tui/components/modal/modal-footer"
import { ControlledTextField } from "@tui/components/controls/controlled-text-field"
import { QrCode } from "@tui/components/image/qr-code"
import { displayWidth, useWrappedLineCount } from "@tui/terminal/text"
import { HINT_SEPARATOR, wrapHints } from "@tui/terminal/hint-lines"
import { qrCodeHeight, qrCodeWidth } from "../../../infra/substrate/output/text/qr-code.js"
import { createEffect, createMemo, For, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { lingerNotice } from "../../../protocol/client/copy/process-initiation-copy.js"
import type { RuntimeRemoteView } from "../../../protocol/modules/remote.js"
import type { RemoteRenameState } from "./use-remote-modal.js"
import { PAIR_FROM_INSTALLED_APP, REMOTE_COMMAND_NAME } from "../../../protocol/modules/remote.js"

export interface RemoteModalProps {
  readonly view: RuntimeRemoteView | undefined
  readonly cursor: number
  readonly now: number
  readonly currentProjectRoot: string
  readonly rename: RemoteRenameState | undefined
  readonly processInitiationPending: boolean
  readonly renameSaving?: (deviceId: string) => boolean
  readonly onSelect: (index: number) => void
  readonly onClose: () => void
  readonly onRenameBlur?: () => void
}

/** Remote is one of two views. While a pairing window is open it is the code
 *  alone, because the code is the whole credential and the person is holding
 *  a phone up to it. Otherwise it is the remote state: first what keeps
 *  remote access from working, with its cause, then whether a phone can start
 *  Flywheel here, the paired devices, and the projects a paired device can open.
 *  Every line shares one name column, so details read as one column too.
 *  Relay reachability is the composer border's reading, not repeated here. */

const REMOTE_CONTROLS = ["p pair · r rename · d unpair · ↑↓ navigate · esc close", "c cancel · esc close", "p pair · esc close", "enter/esc done · tab back", "d stop offering · p pair · ↑↓ navigate · esc close"] as const
/** The footers of the remote state that offer the process initiation key. */
const INITIATION_FOOTERS = [REMOTE_CONTROLS[0], REMOTE_CONTROLS[2], REMOTE_CONTROLS[4]] as const
type InitiationAction = "repair" | "turn off" | "turn on" | "repair in progress" | "change in progress"
const INITIATION_ACTIONS: readonly InitiationAction[] = ["repair", "turn off", "turn on", "repair in progress", "change in progress"]
/** The pairing view's rows around the code: its heading and the blank rows
 *  above and below the code. The lead, the installed-app line, the error,
 *  and the link wrap with the width, so the modal counts their rows apart. */
const PAIRING_FIXED_ROWS = 3
/** The pairing view's own padding on each side, inside the frame's. */
const PAIRING_INSET = 2
/** The remote state's tallest body, so a long device list scrolls. */
const STATUS_MAX_ROWS = 18
const INITIATION_LABEL = "Remote process initiation"
/** The cursor marker and its trailing space, before every name. */
const GUTTER = 2
const COLUMN_GAP = 3
/** Where a process initiation reading starts when it goes under its label:
 *  past the gutter and two columns in from the label. */
const INITIATION_DETAIL_INDENT = GUTTER + 2

export function RemoteModal(props: RemoteModalProps) {
  const wrappedLineCount = useWrappedLineCount()
  const { theme } = useTheme()
  const view = () => props.view
  const pairing = () => view()?.pairing ?? null
  const devices = () => view()?.devices ?? []
  const projects = () => view()?.projects ?? []
  const initiationFooter = (base: (typeof INITIATION_FOOTERS)[number], action: InitiationAction) =>
    view()?.processInitiation === undefined ? base : base.replace(" · esc close", ` · i ${action} · esc close`)
  const footer = () => {
    if (pairing()) return REMOTE_CONTROLS[1]
    if (props.rename) return REMOTE_CONTROLS[3]
    const project = projects()[props.cursor - devices().length]
    const base = project?.projectRoot !== undefined && project.projectRoot !== props.currentProjectRoot
      ? REMOTE_CONTROLS[4]
      : devices().length > 0 ? REMOTE_CONTROLS[0] : REMOTE_CONTROLS[2]
    const initiation = view()?.processInitiation
    return initiationFooter(base, props.processInitiationPending ? initiation === "unavailable" ? "repair in progress" : "change in progress" : initiation === "unavailable" ? "repair" : initiation === "on" ? "turn off" : "turn on")
  }
  // The remote state's footer follows the cursor, a rename, and the process
  // initiation state, so the body reserves the most lines any of them takes
  // and never moves (PI-INTERACTION-062).
  const footerVariants = () => pairing() ? [[REMOTE_CONTROLS[1]]] : [[REMOTE_CONTROLS[3]], ...INITIATION_FOOTERS.flatMap((base) => INITIATION_ACTIONS.map((action) => [initiationFooter(base, action)]))]
  // The body holds every line between the title and the footer, so a long
  // error or notice scrolls in it and the footer stays on screen. The remote
  // state stops at the usual list height; the code takes the whole screen.
  const { modalWidth, listMaxHeight, footerLines } = useModalDimensions(80, { footerVariants, maxHeight: Number.MAX_SAFE_INTEGER })
  const statusHeight = () => Math.min(STATUS_MAX_ROWS, listMaxHeight())
  // The width inside the frame's borders and side padding.
  const contentWidth = () => modalWidth() - MODAL_FRAME_HORIZONTAL_INSET
  const pairingWidth = () => contentWidth() - 2 * PAIRING_INSET
  const lead = createMemo(() => {
    const window = pairing()
    if (!window) return ""
    const seconds = Math.max(0, Math.round((window.expiresAt - props.now) / 1000))
    return `Scan with your phone's camera, or open the link on a phone or in a browser on another computer. The code expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.`
  })
  // A code that the body cannot show whole is not scannable; the link alone
  // is then the way in.
  const codeFits = createMemo(() => {
    const window = pairing()
    if (window === null) return false
    const error = view()?.lastError
    // The link is one unbroken string that wraps at any character.
    const textRows = wrappedLineCount(lead(), pairingWidth()) + wrappedLineCount(PAIR_FROM_INSTALLED_APP, pairingWidth()) + (error ? wrappedLineCount(error, pairingWidth()) : 0) + Math.ceil(displayWidth(window.code) / pairingWidth())
    return qrCodeWidth(window.code) <= pairingWidth() && qrCodeHeight(window.code) <= listMaxHeight() - PAIRING_FIXED_ROWS - textRows
  })
  const nameWidth = createMemo(() => {
    const names = [...(view()?.processInitiation === undefined ? [] : [INITIATION_LABEL]), ...devices().map((device) => device.label), ...projects().map((project) => project.projectLabel)]
    return Math.min(Math.max(0, ...names.map((name) => name.length)) + COLUMN_GAP, Math.floor(contentWidth() / 2))
  })
  const initiationDetail = () => {
    const state = view()?.processInitiation
    if (state === undefined) return ""
    return initiationReading(state, props.processInitiationPending)
  }
  // A reading too wide for the detail column goes under its label, where it
  // wraps whole hints, so its key is never cut (PI-INTERACTION-192).
  const initiationLines = createMemo(() => {
    const detail = initiationDetail()
    return displayWidth(detail) <= contentWidth() - GUTTER - nameWidth() ? [] : wrapHints(detail.split(HINT_SEPARATOR), contentWidth() - INITIATION_DETAIL_INDENT)
  })
  return (
    <ModalFrame title={REMOTE_COMMAND_NAME} width={modalWidth()} onClose={props.onClose} onMouseDown={props.onRenameBlur}>
      <box height={1} />
      <Show when={pairing()} fallback={
        // Each row of the view brings its own gutter, so only the first-read line takes one here.
        <box flexDirection="column" paddingLeft={view() ? 0 : GUTTER}><ModuleView of={view()} what="remote state">{() =>
          <scrollbox maxHeight={statusHeight()} scrollbarOptions={{ visible: false }}>
            <Show when={view()?.lastError}>{(problem) =>
              <box paddingLeft={GUTTER}><text fg={theme.warning} wrapMode="word">{problem()}</text></box>
            }</Show>
            <Show when={view()?.processInitiation}>{(state) => <>
              <GridLine gutter=" " name={INITIATION_LABEL} detail={initiationLines().length === 0 ? initiationDetail() : ""} nameWidth={nameWidth()} width={contentWidth()} theme={theme} nameColor={state() === "unavailable" ? theme.warning : undefined} detailColor={state() === "unavailable" ? theme.warning : undefined} />
              <For each={initiationLines()}>{(line) =>
                <box paddingLeft={INITIATION_DETAIL_INDENT}><text fg={state() === "unavailable" ? theme.warning : theme.textMuted} wrapMode="none">{line}</text></box>
              }</For>
              {/* The lingering notice starts after the gutter, where the label
                  and the headings start, and wraps across the content width. */}
              <Show when={view()?.lingerOffFor}>{(user) =>
                <box paddingLeft={GUTTER}><text fg={theme.warning} wrapMode="word">{lingerNotice(user())}</text></box>
              }</Show>
            </>}</Show>
            <Heading text="Devices" theme={theme} />
            <Show when={devices().length > 0} fallback={<Note text="None paired. Press p to pair a phone or a browser." theme={theme} />}>
              <Key each={devices()} by="id">{(device, index) => (
                <box selectable={false} backgroundColor={props.cursor === index() ? theme.backgroundElement : undefined} paddingLeft={2} paddingRight={1} onMouseDown={() => props.onSelect(index())}>
                  <Show when={props.rename?.deviceId === device().id ? props.rename : undefined} fallback={
                    <GridLine gutter={props.cursor === index() ? ">" : " "} name={device().label} detail={props.renameSaving?.(device().id) ? "Saving..." : deviceReading(device())} nameWidth={nameWidth()} width={contentWidth()} theme={theme} nameColor={props.cursor === index() ? theme.primary : theme.text} />
                  }>{(rename) => (
                    <box flexDirection="row" onMouseDown={(event) => event.stopPropagation()}>
                      <text fg={theme.primary}>{"> "}</text>
                      <ControlledTextField presentation={rename().presentation} focused width={nameWidth() - 1} textColor={theme.text} />
                      <text fg={rename().error ? theme.error : theme.textMuted} wrapMode="none" overflow="hidden">{" " + (rename().error ?? (rename().saving ? "Saving..." : deviceReading(device())))}</text>
                    </box>
                  )}</Show>
                </box>
              )}</Key>
            </Show>
            <Heading text="Available projects" theme={theme} />
            <Show when={projects().length > 0} fallback={<Note text="None yet. Opening a project while a phone is paired offers it." theme={theme} />}>
              <Key each={projects()} by="placementId">{(project, index) => {
                const rowIndex = () => devices().length + index()
                const selected = () => project().projectRoot !== props.currentProjectRoot && props.cursor === rowIndex()
                return (
                <box backgroundColor={selected() ? theme.backgroundElement : undefined} paddingLeft={2} paddingRight={1} onMouseDown={() => props.onSelect(rowIndex())}>
                  <GridLine gutter={selected() ? ">" : " "} name={project().projectLabel} detail={`${project().state} · ${project().displayPath}`} nameWidth={nameWidth()} width={contentWidth()} theme={theme} nameColor={selected() ? theme.primary : theme.text} />
                </box>
                )
              }}</Key>
            </Show>
          </scrollbox>
        }</ModuleView></box>
      }>{(window) => {
        const linkHover = useHoverHighlight()
        return (
          <scrollbox maxHeight={listMaxHeight()} scrollbarOptions={{ visible: false }}>
            <box flexDirection="column" paddingLeft={PAIRING_INSET} paddingRight={PAIRING_INSET}>
              <text fg={theme.text}>Pair a device</text>
              <text fg={theme.textMuted}>{lead()}</text>
              <text fg={theme.textMuted}>{PAIR_FROM_INSTALLED_APP}</text>
              <Show when={view()?.lastError}>{(error) => <text fg={theme.warning}>{error()}</text>}</Show>
              <box height={1} />
              <Show when={codeFits()} fallback={<text fg={theme.warning}>Enlarge the terminal to show the code, or open this link on a phone or in a browser on another computer:</text>}>
                <QrCode text={window().code} />
              </Show>
              <box height={1} />
              <text
                ref={(el: TextRenderable) => {
                  createEffect(() => {
                    const chunk = stLink(window().code)(stFg(linkHover.hovered() ? theme.primary : theme.textMuted)(window().code))
                    el.content = new StyledText([linkHover.hovered() ? stUnderline(chunk) : chunk])
                  })
                }}
                {...linkHover.handlers}
                wrapMode="char"
              />
            </box>
          </scrollbox>
        )
      }}</Show>
      <box paddingTop={1}><ModalFooter rows={[footer()]} lines={footerLines()} /></box>
    </ModalFrame>
  )
}

/** Whether a phone can start a runtime here while nothing is running, and how to change that. */
function initiationReading(state: NonNullable<RuntimeRemoteView["processInitiation"]>, pending: boolean): string {
  const value = state === "on" ? "On" : state === "off" ? "Off" : "unavailable"
  const action = state === "unavailable" ? "repair" : state === "on" ? "turn off" : "turn on"
  return pending ? `${value} · ${state === "unavailable" ? "repair" : "change"} in progress` : `${value} · press i to ${action}`
}

function deviceReading(device: RuntimeRemoteView["devices"][number]): string {
  const paired = `paired ${new Date(device.pairedAt).toLocaleDateString()}`
  return device.attached ? `attached now · ${paired}` : paired
}

function Heading(props: { text: string; theme: TuiTheme }) {
  return <box paddingTop={1} paddingLeft={2}><text fg={props.theme.text}>{props.text}</text></box>
}

function Note(props: { text: string; theme: TuiTheme }) {
  return <box paddingLeft={2 + GUTTER}><text fg={props.theme.textMuted}>{props.text}</text></box>
}

/** One line of the shared grid: the gutter, the name padded to the name
 *  column, then the detail, cut to the row. */
function GridLine(props: { gutter: string; name: string; detail: string; nameWidth: number; width: number; theme: TuiTheme; nameColor?: ColorInput; detailColor?: ColorInput }) {
  const content = createMemo(() => {
    const name = props.name.length > props.nameWidth - 1 ? `${props.name.slice(0, props.nameWidth - 2)}…` : props.name
    const detail = props.detail.slice(0, Math.max(0, props.width - GUTTER - props.nameWidth))
    return new StyledText([
      stFg(props.nameColor ?? props.theme.text)(`${props.gutter} ${name.padEnd(props.nameWidth)}`),
      stFg(props.detailColor ?? props.theme.textMuted)(detail),
    ])
  })
  return <text ref={(element: TextRenderable) => { createEffect(() => { element.content = content() }) }} overflow="hidden" wrapMode="none" />
}
