// Module-scoped because the exit handler is process-global by nature; the terminal
// state, SIGINT handler, and renderer instance all have one-per-process identity.
// Converting to a factory + DI would thread props through the shell and app.tsx for
// no new capability (there is no second exit controller to inject). Consistent with
// the Dependency Inversion rule of docs/elegance.md: when a rule produces indirection without depth, don't.

import { errorDetail, errorMessage } from "../../infra/diagnostics/error-message.js"
import type { LaunchState } from "../../infra/update/distribution/launch-state.js"
import { Log } from "../../infra/diagnostics/log.js"
import { withDeadline } from "../../infra/timing/with-deadline.js"
import { armProcessWatchdog } from "../../infra/supervision/process-watchdog.js"
import { blankScreenForSuccessor, holdDisplay, releaseDisplay, releaseHandoffScreen } from "./handoff-screen.js"

const log = Log.create({ service: "tui-exit" })

let globalExit: (() => void) | "exiting" | null = null
const preExitCleanups: (() => Promise<void>)[] = []
let cleaning: Promise<unknown> = Promise.resolve()

/** The user must never be trapped in a dead TUI by a cleanup that hangs. */
const CLEANUP_DEADLINE_MS = 3_000

export function exitTUI(): void {
  armProcessWatchdog()
  // Renderer restoration is asynchronous. Repeated exit input must not
  // terminate the process between destroy() and renderer.closed.
  if (globalExit === "exiting") return
  if (!globalExit) {
    process.exit(0)
    return
  }
  const exit = globalExit
  globalExit = "exiting"

  void runPreExitCleanups().then(exit)
}

/** Runs every registered cleanup once, side by side. Resolves when all have
 *  settled or their deadline has passed, and never rejects: a cleanup that
 *  fails or overruns is logged. A call during a run waits for that run. */
export async function runPreExitCleanups(): Promise<void> {
  const cleanups = preExitCleanups.splice(0)
  if (cleanups.length > 0) {
    cleaning = Promise.all([cleaning, ...cleanups.map((fn) => withDeadline(fn(), CLEANUP_DEADLINE_MS).catch((err) => {
      log.warn("pre-exit cleanup failed", { error: errorMessage(err), errorDetail: errorDetail(err) })
    }))])
  }
  await cleaning
}

export function setExitHandler(handler: () => void): void {
  globalExit = handler
}

/** Runs `fn` when the exit begins, before the renderer goes. The returned
 *  release forgets it, for an owner that leaves before the terminal does. */
export function registerPreExitCleanup(fn: () => Promise<void>): () => void {
  preExitCleanups.push(fn)
  return () => {
    const index = preExitCleanups.indexOf(fn)
    if (index !== -1) preExitCleanups.splice(index, 1)
  }
}

/** The renderer's side of a handoff: give the terminal back in its original
 *  modes, take it again after failure, or release its suspended resources. */
export interface RendererHandoff {
  /** Finishes the frame in flight, runs `beforeRestore`, then gives the
   *  terminal back in its original modes. */
  suspend(beforeRestore?: () => void): Promise<void>
  resume(): Promise<void>
  /** Resolves after native cleanup. Rejects if the output owner fails to close. */
  destroy(): Promise<void>
  /** Destroys the suspended renderer synchronously and does not wait for its
   *  close to settle. The renderer writes nothing after `suspend`, and its
   *  teardown runs while its native session is still open, so no listener of
   *  the process exit event tears it down again against a closed session. */
  discard(): void
}

let rendererHandoff: RendererHandoff | null = null
let launchStateCapture: (() => LaunchState) | null = null

export function setRendererHandoff(handoff: RendererHandoff | null): void {
  rendererHandoff = handoff
}

/** The terminal names what the person is looking at, for a successor to restore. */
export function setLaunchStateCapture(capture: (() => LaunchState) | null): void {
  launchStateCapture = capture
}

export interface LeftTerminal {
  /** The place the terminal captured, or undefined before the shell mounted. */
  readonly state: LaunchState | undefined
  /** Takes the terminal back after a handoff that could not happen, leaving
   *  the blank screen first when the terminal was left blank. */
  resume(): Promise<void>
  /** Releases the suspended renderer without taking the terminal back.
   *  Resolves after native output and resource cleanup have finished. */
  destroy(): Promise<void>
  /** Gives the terminal to a successor that replaces this process image:
   *  discards the suspended renderer synchronously, so nothing runs between
   *  it and the exec. Call it last before the exec; after it, neither
   *  `resume` nor `destroy` may be called. Returns the step that gives the
   *  normal screen back when the image is not replaced. */
  cede(): () => void
}

/** Leaves the terminal to a successor process (ARCH-RUNTIME-036, ARCH-DISTRIBUTION-031): captures the place
 *  first, while the shell still runs, then suspends the renderer so the
 *  successor's first frame is the next one drawn. With `blank`, the screen
 *  goes blank the moment the renderer gives it back, so the shell history
 *  never shows while the successor starts, and an exit or a shutdown signal
 *  before `cede` gives the normal screen back. Without `blank`, an exit before
 *  `resume` ends this process without touching the terminal, which is no
 *  longer its. */
export async function leaveTerminal(options: { readonly blank: boolean }): Promise<LeftTerminal> {
  const state = launchStateCapture?.()
  const renderer = rendererHandoff
  try {
    await renderer?.suspend(options.blank ? holdDisplay : undefined)
  } catch (error) {
    if (options.blank) releaseDisplay()
    throw error
  }
  const restoreScreen = options.blank ? blankScreenForSuccessor() : () => {}
  const exit = globalExit
  globalExit = null
  return {
    state,
    resume: async () => {
      restoreScreen()
      await renderer?.resume()
      globalExit = exit
    },
    destroy: async () => { await renderer?.destroy() },
    cede: () => {
      renderer?.discard()
      // The exec path emits the exit event just before the exec. A hold still
      // in place would then show the shell history on every handoff.
      releaseHandoffScreen()
      return restoreScreen
    },
  }
}
