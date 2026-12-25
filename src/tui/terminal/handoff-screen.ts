import { writeSync } from "node:fs"
import { constants } from "node:os"

import { shutdownSignals, type ShutdownSignal } from "../../infra/process/shutdown-signals.js"

/** The blank screen between a terminal and the successor that replaces its
 *  process image (ARCH-RUNTIME-036). The predecessor enters the alternate
 *  screen and clears it just before the exec, so nothing shows between its
 *  last frame and the successor's first one. The successor's renderer enters
 *  the alternate screen again and draws over it, and leaving it at the final
 *  exit gives back the normal screen and cursor that the predecessor's entry
 *  saved. No cursor home: a home before the clear lands on the normal screen
 *  on a terminal that does not support the alternate screen, and overwrites
 *  its history. The cursor is hidden while the screen is blank.
 *
 *  The renderer gives the normal screen back as it suspends, and its suspend
 *  settles about 20 ms later. A synchronized update (DEC 2026) that starts
 *  before the suspend and ends with the blank screen keeps a terminal that
 *  supports it from showing the normal screen in between; other terminals
 *  ignore it. */
const HOLD_DISPLAY = "\x1b[?2026h"
const RELEASE_DISPLAY = "\x1b[?2026l"
const BLANK_ALTERNATE_SCREEN = `\x1b[?1049h\x1b[2J\x1b[?25l${RELEASE_DISPLAY}`
const NORMAL_SCREEN = "\x1b[?1049l\x1b[?25h"

/** Present in a successor's environment when its predecessor left the
 *  terminal on the blank alternate screen. */
export const HANDOFF_SCREEN_ENV = "FLYWHEEL_HANDOFF_SCREEN"

const STDOUT = 1

let held = false

function writeTerminal(bytes: string): void {
  writeSync(STDOUT, bytes)
}

/** Ends the process, so the exit listener gives the normal screen back. It
 *  writes nothing itself: a write to a closed terminal throws, and the
 *  process would then stay alive. */
function exitOnSignal(signal: ShutdownSignal): void {
  process.exit(128 + constants.signals[signal])
}

/** From here to `releaseHandoffScreen`, this process gives the normal screen
 *  back when it exits or gets a shutdown signal. */
function holdBlankScreen(): void {
  held = true
  process.on("exit", leaveHandoffScreen)
  for (const signal of shutdownSignals(process.platform)) process.on(signal, exitOnSignal)
}

/** Holds what the terminal shows until `blankScreenForSuccessor` or
 *  `releaseDisplay`. Call it after the renderer's last frame and before its
 *  suspend. */
export function holdDisplay(): void {
  writeTerminal(HOLD_DISPLAY)
}

/** Ends a hold that no blank screen follows. */
export function releaseDisplay(): void {
  writeTerminal(RELEASE_DISPLAY)
}

/** Blanks the screen for a successor that replaces this process image. The
 *  write is synchronous, so the bytes reach the terminal before the exec. A
 *  blank screen this process was itself handed is passed on, not restored.
 *  An exit or a shutdown signal gives the normal screen back until
 *  `releaseHandoffScreen`, which must come before the exec. Returns the step
 *  that gives the normal screen back if the image could not be replaced,
 *  also after that release. */
export function blankScreenForSuccessor(): () => void {
  releaseHandoffScreen()
  writeTerminal(BLANK_ALTERNATE_SCREEN)
  holdBlankScreen()
  return () => {
    releaseHandoffScreen()
    writeTerminal(NORMAL_SCREEN)
  }
}

/** In a successor that a predecessor left on the blank screen, removes the
 *  marker from `env`, so no process this one starts inherits it, and gives
 *  the normal screen back at an exit or a shutdown signal until the renderer
 *  takes the terminal. Without it, a successor that ends before its first
 *  frame would leave the person's shell on the blank screen. */
export function holdHandoffScreen(env: { [name: string]: string | undefined }): void {
  if (env[HANDOFF_SCREEN_ENV] === undefined) return
  Reflect.deleteProperty(env, HANDOFF_SCREEN_ENV)
  holdBlankScreen()
}

/** Ends this process's care for the blank screen without a write, because
 *  another owner gives the normal screen back from here: the renderer that
 *  has taken the terminal, or the successor that is about to run. */
export function releaseHandoffScreen(): void {
  held = false
  process.off("exit", leaveHandoffScreen)
  for (const signal of shutdownSignals(process.platform)) process.off(signal, exitOnSignal)
}

/** Gives the normal screen back now, while the blank screen is still held,
 *  so that a message written next stays visible on the normal screen. */
export function leaveHandoffScreen(): void {
  if (!held) return
  releaseHandoffScreen()
  writeTerminal(NORMAL_SCREEN)
}
