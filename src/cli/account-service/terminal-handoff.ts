import { errorMessage } from "../../infra/diagnostics/error-message.js"
import type { ServeLane } from "../../infra/platform/cli-subprocess.js"
import type { LaunchFront, LaunchState } from "../../infra/update/distribution/launch-state.js"
import { entryName, recordedProject } from "../../infra/projects/project-records.js"
import { accountServeDir } from "../../infra/platform/files/paths.js"
import { shutdownSignals } from "../../infra/process/shutdown-signals.js"
import { REMOTE_HANDOFF_ENV } from "../../orchestration/module-contract/terminal-remote.js"
import type { LeftTerminal } from "../../tui/terminal/exit.js"
import { HANDOFF_SCREEN_ENV } from "../../tui/terminal/handoff-screen.js"

type Environment = { readonly [name: string]: string | undefined }

/** The program a terminal re-executes into: the build that serves, or its
 *  lane's entry after a restart. */
export interface TerminalSuccessor {
  /** The program and its leading arguments; the terminal's own arguments follow. */
  readonly command: readonly string[]
  /** What the program's own launcher would export before running it. */
  readonly env: { readonly [name: string]: string }
}

/** The successor's environment variable that names its launch-state file.
 *  The name rides the environment rather than an argument because the
 *  successor can be a build that predates it: such a build ignores a variable
 *  it does not know and starts plain, where an unknown argument would refuse
 *  to start. */
export const LAUNCH_STATE_ENV = "FLYWHEEL_LAUNCH_STATE"

export interface TerminalHandoffOptions {
  readonly lane: ServeLane
  readonly userDataRoot: string
  /** The project that this terminal opened first, which the successor opens
   *  when no place says which project is in front, or for a terminal attached
   *  to a remote machine the directory of its own state for that project. */
  readonly project: LaunchFront
  /** The project on a remote machine this terminal shows, which the
   *  successor opens through the relay instead of a local project root. */
  readonly remote?: string
  readonly sessionId?: string
  readonly allowPersistentProcesses: boolean
  readonly printLogs: boolean
  /** The place a predecessor handed this terminal, which it carries on when
   *  it must follow again before its shell has shown it. */
  readonly incoming: LaunchState | undefined
}

export interface TerminalHandoffSeams {
  readonly env?: Environment
  readonly leaveTerminal?: (options: { readonly blank: boolean }) => Promise<LeftTerminal>
  readonly platform?: NodeJS.Platform
  /** Replaces this process image. Absent where the platform cannot, which is
   *  Windows; the successor then runs as this terminal's child. */
  readonly replace?: ((command: readonly string[], env: Environment) => never) | undefined
  readonly runSuccessor?: (command: readonly string[], env: Environment) => Promise<number>
  readonly exit?: (code: number) => never
}

/** How a terminal becomes its successor (ARCH-RUNTIME-036, ARCH-DISTRIBUTION-031). */
export interface TerminalHandoff {
  /** Until the shell opens this chat, a successor must honor the same request. */
  readonly requestedSession?: { readonly id: string; opened(): void }
  /** Hands the person's place to the successor and becomes it, keeping the
   *  pid, the shell's foreground job, and the tty. Never settles once the
   *  successor runs; rejects when it cannot start, after the terminal is back.
   *  An exec that fails after this terminal gave up its renderer cannot give
   *  the terminal back, so it names the failure and ends the process with
   *  status 1 instead. */
  follow(target: TerminalSuccessor): Promise<never>
  /** Adds one release of something this process image owns, run in order
   *  just before the image is replaced, or after a successor that ran as
   *  this terminal's child has ended: a live-build record, the launcher and
   *  the processes it owns, the log. */
  release(step: () => void | Promise<void>): void
}

/** Replacing the image skips the exit event, and its listeners release this
 *  process's temporary files, so they run first. */
function replaceProcess(command: readonly string[], env: Environment): never {
  const [file] = command
  if (file === undefined || process.execve === undefined) throw new Error("this platform cannot replace a process image")
  process.emit("exit", 0)
  return process.execve(file, command, { ...env })
}

export function createTerminalHandoff(options: TerminalHandoffOptions, seams: TerminalHandoffSeams = {}): TerminalHandoff {
  const releases: (() => void | Promise<void>)[] = []
  // Bun on Windows defines `process.execve` but throws when it is called, so
  // the platform decides, not the function's presence.
  const replace = "replace" in seams ? seams.replace : (seams.platform ?? process.platform) === "win32" ? undefined : replaceProcess
  let failure: Error | undefined
  let pendingSessionId = options.sessionId

  /** Where the project's folder was opened last. It can have moved since this terminal opened it. */
  function rootOf(project: string): string {
    if (options.remote !== undefined) return options.project.root
    const { userDataRoot, project: { id, root } } = options
    const recorded = recordedProject(userDataRoot, entryName(project))?.root ?? (project === id ? root : undefined)
    if (recorded === undefined) throw new Error(`The project ${project} has no readable record, so no new build can open it.`)
    return recorded
  }

  async function follow(target: TerminalSuccessor): Promise<never> {
    // One failed handoff is the fault the person sees; a reconnect loop that
    // suspended and resumed the renderer on every attempt would be noise.
    if (failure !== undefined) throw new Error(failure.message, { cause: failure })
    const { removeLaunchState, writeLaunchState } = await import("../../infra/update/distribution/launch-state.js")
    const leaveTerminal = seams.leaveTerminal ?? (await import("../../tui/terminal/exit.js")).leaveTerminal
    // Only a successor that replaces this image gets a blank screen; a
    // Windows child draws on the console this process leaves it.
    // Snapshot the request alongside the place, before renderer suspension yields.
    const sessionId = pendingSessionId
    const left = await leaveTerminal({ blank: replace !== undefined })
    let statePath: string | undefined
    let exec: (() => never) | undefined
    let successorExitCode = 0
    let restoreSignals = (): void => {}
    try {
      const place = left.state ?? options.incoming
      // The requested chat is one of the first project's. An open sheet
      // belongs to the project that was in front, so it stays only with that one.
      const state = place !== undefined && sessionId !== undefined && place.front !== options.project.id
        ? { ...place, front: options.project.id, modal: { kind: "none" } as const }
        : place
      const frontRoot = rootOf(state?.front ?? options.project.id)
      if (state !== undefined) statePath = writeLaunchState(accountServeDir(options.userDataRoot, options.lane), state, frontRoot)
      // A pending --session must travel as an argument: a build that does
      // not support it must refuse it rather than open the wrong chat.
      // `--remote` is newer than some builds, but a relay terminal's
      // successor is always a later release, which parses it.
      const command = [
        ...target.command,
        ...(options.remote === undefined ? ["--project-root", frontRoot] : ["--remote"]),
        ...(sessionId === undefined ? [] : ["--session", sessionId]),
        ...(options.allowPersistentProcesses ? ["--allow-persistent-processes"] : []),
        ...(options.printLogs ? ["--print-logs"] : []),
      ]
      const { [LAUNCH_STATE_ENV]: _inherited, [REMOTE_HANDOFF_ENV]: _inheritedRemote, ...inherited } = seams.env ?? process.env
      const env = {
        ...inherited,
        ...target.env,
        ...(statePath === undefined ? {} : { [LAUNCH_STATE_ENV]: statePath }),
        ...(options.remote === undefined ? {} : { [REMOTE_HANDOFF_ENV]: options.remote }),
        ...(replace === undefined ? {} : { [HANDOFF_SCREEN_ENV]: "blank" }),
      }
      if (replace === undefined) {
        // The successor now owns the terminal, and the signals a terminal
        // sends reach it as well; this process only waits to hand its status
        // back, and releases what it owns once the successor has ended.
        restoreSignals = holdShutdownSignals()
        const { runForegroundSuccessor } = await import("../../infra/update/distribution/foreground-successor.js")
        successorExitCode = await (seams.runSuccessor ?? runForegroundSuccessor)(command, env)
      } else {
        exec = () => replace(command, env)
      }
      for (const step of releases) await step()
    } catch (error) {
      restoreSignals()
      if (statePath !== undefined) removeLaunchState(statePath)
      await left.resume()
      const failed = error instanceof Error ? error : new Error(String(error))
      failure = failed
      throw failed
    }
    const exit = seams.exit ?? process.exit
    if (exec !== undefined) {
      // No await from here to the exec: a settled renderer close would end
      // the TUI, and the CLI's own exit would race the exec.
      const restoreScreen = left.cede()
      try {
        return exec()
      } catch (error) {
        restoreScreen()
        if (statePath !== undefined) removeLaunchState(statePath)
        process.stderr.write(`flywheel: the terminal could not become the serving build: ${errorMessage(error)}\n`)
        return exit(1)
      }
    }
    // A suspended renderer needs no terminal restoration bytes. Close its
    // native owner before the exit handler tries to restore the Windows sink.
    try {
      await left.destroy()
    } finally {
      restoreSignals()
    }
    return exit(successorExitCode)
  }

  return {
    requestedSession: options.sessionId === undefined ? undefined : { id: options.sessionId, opened: () => { pendingSessionId = undefined } },
    follow,
    release: (step) => { releases.push(step) },
  }
}

function holdShutdownSignals(): () => void {
  const held = shutdownSignals(process.platform).map((signal) => ({ signal, listeners: process.listeners(signal) }))
  const ignore = (): void => {}
  for (const { signal } of held) {
    process.removeAllListeners(signal)
    process.on(signal, ignore)
  }
  return () => {
    for (const { signal, listeners } of held) {
      process.off(signal, ignore)
      for (const listener of listeners) process.on(signal, listener)
    }
  }
}
