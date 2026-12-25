import { bg as stBg, fg as stFg, type TextChunk } from "@opentui/core"
import type { TuiTheme } from "@tui/context/theme/tui-theme.js"
import type { FrontendToolEntry } from "../../../protocol/runtime/app-service-types.js"
import { PROCESSOR_WAIT_NOTE, toolActivity, toolProcess, waitsForProcessor, type ProcessStatus } from "../../../protocol/client/chat/transcript/transcript-model.js"

/** Inline process control appended to a transcript row. The owning component
 * hit-tests mouse-up coordinates against the visible label before disclosure.
 * The padding is non-breaking (U+00A0) so the word-wrapper in tool-row-wrap
 * treats the whole label as one atomic word: it must wrap to the next line as
 * a unit, never split mid-button (which also broke the lastIndexOf hit test). */
const STOP_TEXT = "\u00a0stop\u00a0"
const DETACH_TEXT = "\u00a0detach\u00a0"
const CANCEL_TEXT = "\u00a0cancel\u00a0"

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
  onStopChild?: (toolUseId: string, name: string) => void
}

export interface RowProcessControl {
  label: typeof STOP_TEXT | typeof DETACH_TEXT | typeof CANCEL_TEXT
  dispatch: () => void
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
): RowProcessControl | undefined {
  const onStopChild = controls?.onStopChild
  if (!offered || !linked || onStopChild === undefined) return undefined
  return { label: CANCEL_TEXT, dispatch: () => onStopChild(toolUseId, name) }
}

export function processControlChunks(theme: TuiTheme, label: RowProcessControl["label"]): TextChunk[] {
  return [stFg(theme.warning)("  "), stBg(theme.warning)(stFg(theme.background)(label))]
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
