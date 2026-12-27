import type { ChildCancelOptions } from "../../../protocol/client/work/session-controls.js"
import { bg as stBg, fg as stFg, type MouseEvent, type TextChunk } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { batch, createSignal } from "solid-js"
import { blendToward } from "@tui/context/theme/color-contrast.js"
import type { TuiTheme } from "@tui/context/theme/tui-theme.js"
import { hitsDrawnContent } from "@tui/terminal/content-hit.js"
import { hasSelectedCells } from "@tui/terminal/selection.js"
import { useUnifiedToggle } from "./use-body-toggle.js"
import type { FrontendToolEntry } from "../../../protocol/runtime/app-service-types.js"
import { PROCESSOR_WAIT_NOTE, toolActivity, toolProcess, waitsForProcessor, type ProcessStatus } from "../../../protocol/client/chat/transcript/transcript-model.js"

/** Inline process control appended to a transcript row. The owning component
 * hit-tests mouse-up coordinates against the visible label before disclosure.
 * The padding is non-breaking (U+00A0) so the word-wrapper in tool-row-wrap
 * treats the whole label as one atomic word: it must wrap to the next line as
 * a unit, never split mid-button (which also broke the lastIndexOf hit test). */
const STOP_TEXT = "\u00a0Stop\u00a0"
const DETACH_TEXT = "\u00a0Detach\u00a0"
const CANCEL_TEXT = "\u00a0Cancel\u00a0"
const primaryLabels = {
  interrupt: "\u00a0Interrupt\u00a0",
  restart: "\u00a0Restart\u00a0",
  resume: "\u00a0Resume\u00a0",
} as const

/** Process actions available to every transcript row for one selected session. */
export interface RowProcessControls {
  /** The session's live process status. It is a plain read of the status the
   *  client holds and creates no computation, so a row may ask from a pointer
   *  handler, which has no reactive owner, as often as the pointer moves. */
  status: () => ProcessStatus | undefined
  onDetach: (toolUseId: string) => void
  onStop: (toolUseId: string) => void
  /** Cancels a linked child (a durable subagent or a workflow) by ending the
   *  parent's tool call it answers, the same Cancel every surface offers.
   *  It asks the person to confirm first, naming the child by `name`. */
  onStopChild?: (toolUseId: string, name: string, options?: ChildCancelOptions) => void
}

export interface RowProcessControl {
  label: typeof STOP_TEXT | typeof DETACH_TEXT | typeof CANCEL_TEXT | (typeof primaryLabels)[keyof typeof primaryLabels]
  dispatch: () => void
}

/** Pair a card's admitted action with the padded label used for display and hit testing. */
export function primaryProcessControl(kind: keyof typeof primaryLabels, dispatch: () => void): RowProcessControl {
  return { label: primaryLabels[kind], dispatch }
}

export function rowProcessControl(
  controls: RowProcessControls | undefined,
  toolUseId: string | undefined,
): RowProcessControl | undefined {
  if (controls === undefined || toolUseId === undefined) return undefined
  const process = toolProcess(controls.status(), toolUseId)
  // Only a shell command is ever held, so a held call offers Detach whatever its name.
  if (process.held) return { label: DETACH_TEXT, dispatch: () => controls.onDetach(toolUseId) }
  if (process.managed) return { label: STOP_TEXT, dispatch: () => controls.onStop(toolUseId) }
  return undefined
}

/** The Cancel of a linked child's card, named `name`: its parent's tool
 *  call, while the card `offered` it. */
export function childProcessControl(
  controls: RowProcessControls | undefined,
  toolUseId: string,
  name: string,
  linked: boolean,
  offered: boolean,
  options?: ChildCancelOptions,
): RowProcessControl | undefined {
  const onStopChild = controls?.onStopChild
  if (!offered || !linked || onStopChild === undefined) return undefined
  return { label: CANCEL_TEXT, dispatch: () => onStopChild(toolUseId, name, options) }
}

/** Only the button under the pointer takes the full accent. */
export function processControlChunks(theme: TuiTheme, label: RowProcessControl["label"], hovered = false): TextChunk[] {
  const warning = label === STOP_TEXT || label === CANCEL_TEXT || label === DETACH_TEXT
  const accent = warning ? theme.warning : theme.primary
  const background = hovered ? accent : warning ? blendToward(theme.background, theme.text, 0.14) : blendToward(theme.background, theme.primary, 0.22)
  const foreground = hovered ? theme.background : warning ? theme.text : theme.primaryBright
  return [stFg(theme.text)("  "), stBg(background)(stFg(foreground)(label))]
}

/** A control owns just its padded cells. The rest of the row retains its usual toggle and selection behavior. */
export function useProcessToggle(
  clickable: () => boolean,
  toggle: () => void,
  bodyVisible: () => boolean,
  controlAt: (event: MouseEvent) => RowProcessControl | undefined,
  hits: (event: MouseEvent) => boolean = hitsDrawnContent,
) {
  const renderer = useRenderer()
  const row = useUnifiedToggle(clickable, toggle, bodyVisible, (event) => hits(event) || controlAt(event) !== undefined)
  const [label, setLabel] = createSignal<RowProcessControl["label"]>()
  const track = (event: MouseEvent) => batch(() => {
    setLabel(controlAt(event)?.label)
    row.handlers.onMouseMove(event)
  })
  return {
    body: row.body,
    hovered: () => label() === undefined && row.hovered(),
    background: () => label() === undefined ? row.background() : undefined,
    controlHovered: (value: RowProcessControl["label"]) => label() === value,
    handlers: {
      ...row.handlers,
      onMouseOver: track,
      onMouseMove: track,
      onMouseOut: (event: MouseEvent) => batch(() => {
        setLabel(undefined)
        row.handlers.onMouseOut(event)
      }),
      onMouseUp: (event: MouseEvent) => {
        const control = controlAt(event)
        if (control === undefined) row.handlers.onMouseUp(event)
        else if (!hasSelectedCells(renderer.getSelection())) {
          event.stopPropagation()
          control.dispatch()
        }
      },
    },
  }
}

/** The Detach label with every letter as its padding, so the blank cells wrap as the label does. */
const RESERVED_TEXT = DETACH_TEXT.replace(/\S/gu, DETACH_TEXT.charAt(0))

/** Whether the row of `entry` keeps the cells of a control that the call does not offer now. A shell call is held
 *  from its start to its result, and the status that says so travels apart from the transcript, so its Detach can
 *  arrive and leave while the row shows the call as running. With the cells kept, that never wraps or cuts the
 *  row's text. `awaited` says that the row is a line whose script has not ended, so its next call can join it:
 *  the line keeps the cells also between two calls. */
export function reservesProcessControl(
  controls: RowProcessControls | undefined,
  entry: Pick<FrontendToolEntry, "action" | "status"> | undefined,
  awaited = false,
): boolean {
  return controls !== undefined && entry?.action === "shell_exec" && (awaited || entry.status === "pending" || entry.status === "streaming")
}

export function reservedControlChunks(theme: TuiTheme): TextChunk[] {
  return [stFg(theme.text)("  "), stFg(theme.text)(RESERVED_TEXT)]
}

/** Whether the row of one call shows that its command waits for processor time. */
export function rowWaitsForProcessor(
  controls: RowProcessControls | undefined,
  entry: Pick<FrontendToolEntry, "id" | "status">,
): boolean {
  if (controls === undefined) return false
  const status = controls.status()
  return waitsForProcessor(toolActivity(entry, toolProcess(status, entry.id)), status?.processorHeldToolCallIds.includes(entry.id) ?? false)
}

/** The processor wait note is information, not a fault, so it takes the info
 *  color and never the muted color: a held command is still running work. */
export function processorWaitChunks(theme: TuiTheme): TextChunk[] {
  return [stFg(theme.text)(" "), stFg(theme.info)(PROCESSOR_WAIT_NOTE)]
}
