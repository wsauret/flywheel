/**
 * Parser for the FLYWHEEL_BOOT_TRACE stderr stream: `[boot +NNNms] <label>`
 * lines written by src/infra/diagnostics/startup-trace.ts. The elapsed value is measured
 * by the binary itself from its own module load, so it is immune to launch
 * and tmux overhead on the driver side.
 */
import { readFileSync } from "node:fs"

export interface BootPhase {
  elapsedMs: number
  label: string
}

const BOOT_LINE = /^\[boot \+(\d+)ms\] (.+)$/

export function parseBootTrace(stderrText: string): BootPhase[] {
  const phases: BootPhase[] = []
  for (const line of stderrText.split("\n")) {
    const match = BOOT_LINE.exec(line.trim())
    if (match) phases.push({ elapsedMs: Number(match[1]), label: match[2] ?? "" })
  }
  return phases
}

/** The phases a launch has written to its stderr file so far; none before the file exists. */
export function readBootPhases(stderrFile: string): BootPhase[] {
  try {
    return parseBootTrace(readFileSync(stderrFile, "utf8"))
  } catch {
    return []
  }
}

/** First occurrence wins: boot labels are emitted once per launch. */
export function phaseElapsedMs(phases: readonly BootPhase[], label: string): number | undefined {
  return phases.find((phase) => phase.label === label)?.elapsedMs
}

/** Emitted by src/tui/shell/terminal/terminal-shell.tsx on the first frame the renderer presents after
 *  the shell mounted, so the frame shows the shell and not an empty tree. */
const CONTENT_FRAME_PHASE = "content frame"
export const CHAT_INPUT_READY_PHASE = "chat input mode ready"
/** Emitted by src/tui/transcript/welcome-notice.tsx when the first welcome card shows its full title. */
export const SESSION_INTRO_VISIBLE_PHASE = "session intro visible"
export const SESSION_LIST_READY_PHASE = "session list ready"

export type PhaseReading =
  | { readonly kind: "ready"; readonly elapsedMs: number }
  | { readonly kind: "missing"; readonly phase: string }

/** When the first frame with content reached the screen. */
export function firstFrameMs(phases: readonly BootPhase[]): PhaseReading {
  return phaseReading(phases, CONTENT_FRAME_PHASE)
}

/** When a new chat looks ready to the user: the prompt accepts input AND the
 *  welcome card is on screen, so the later of the two phases. */
export function newChatReadyMs(phases: readonly BootPhase[]): PhaseReading {
  const inputReady = phaseReading(phases, CHAT_INPUT_READY_PHASE)
  if (inputReady.kind === "missing") return inputReady
  const introVisible = phaseReading(phases, SESSION_INTRO_VISIBLE_PHASE)
  if (introVisible.kind === "missing") return introVisible
  return { kind: "ready", elapsedMs: Math.max(inputReady.elapsedMs, introVisible.elapsedMs) }
}

/** Complete eager catalog hydration. */
export function sessionListReadyMs(phases: readonly BootPhase[]): PhaseReading {
  return phaseReading(phases, SESSION_LIST_READY_PHASE)
}

function phaseReading(phases: readonly BootPhase[], phase: string): PhaseReading {
  const elapsedMs = phaseElapsedMs(phases, phase)
  return elapsedMs === undefined ? { kind: "missing", phase } : { kind: "ready", elapsedMs }
}

/** Emitted by src/cli/remote-terminal.ts around each question of the remote
 *  project picker, which a launch with `--remote` asks before it attaches. */
export const REMOTE_QUESTION_SHOWN_PHASE = "remote project question shown"
export const REMOTE_QUESTION_ANSWERED_PHASE = "remote project question answered"

export type RemoteQuestions =
  | { readonly kind: "answered"; readonly firstShownMs: number; readonly answerWaitMs: number }
  | { readonly kind: "missing"; readonly phase: string }

/** When the remote picker first asked, and how long the person took to
 *  answer all its questions. The terminal does no startup work while a
 *  question waits, so a phase after the picker less the answer wait is the
 *  terminal's own time to it. Each question is one shown and answered pair,
 *  in that order. */
export function remoteQuestions(phases: readonly BootPhase[]): RemoteQuestions {
  let firstShownMs: number | undefined
  let shownMs: number | undefined
  let answerWaitMs = 0
  for (const phase of phases) {
    if (phase.label === REMOTE_QUESTION_SHOWN_PHASE) {
      firstShownMs ??= phase.elapsedMs
      shownMs = phase.elapsedMs
    } else if (phase.label === REMOTE_QUESTION_ANSWERED_PHASE && shownMs !== undefined) {
      answerWaitMs += phase.elapsedMs - shownMs
      shownMs = undefined
    }
  }
  if (firstShownMs === undefined) return { kind: "missing", phase: REMOTE_QUESTION_SHOWN_PHASE }
  if (shownMs !== undefined) return { kind: "missing", phase: REMOTE_QUESTION_ANSWERED_PHASE }
  return { kind: "answered", firstShownMs, answerWaitMs }
}
