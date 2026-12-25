// Adapted from OpenClaw's src/infra/shell-env.ts: the login-shell probe and the
// NUL-framed parse.
import { errorMessage } from "../diagnostics/error-message.js"
import { doNotTrack } from "./do-not-track.js"
import { Log } from "../diagnostics/log.js"
import type { OwnedCommandRunner } from "../owned-command.js"
import { askLoginShell, LOGIN_SHELL_MODES, LOGIN_SHELL_TIMEOUT_MS, type LoginShellReading, type LoginShellSource } from "./login-shell.js"

/** The PATH a person's interactive login shell builds, as the base of every
 *  agent command's PATH.
 *
 *  A service that a manager starts (launchd, systemd) runs with the manager's
 *  minimal PATH, such as `/usr/bin:/bin:/usr/sbin:/sbin`, and a service that a
 *  terminal starts runs with that terminal's PATH. The shell's PATH is the
 *  same whatever started the service, so an agent command resolves the same
 *  binaries on every lane. The interactive login shell is probed first,
 *  because tool installers add their directories in interactive startup files
 *  such as `~/.zshrc`, which a login-only shell does not read. When that probe
 *  fails, the login-only shell is probed instead. Only PATH and whether
 *  DO_NOT_TRACK opts out are taken from the probe; every other variable stays
 *  the process's own. A service manager does not pass the shell's
 *  DO_NOT_TRACK to the service, so the probe is how the service honors a
 *  value that the person's startup files export. */

const PROBE_MAX_OUTPUT_BYTES = 2 * 1024 * 1024
const LOGIN_SHELL_ENV_COMMAND = "printf '\\0'; env -0"

type Logger = Pick<ReturnType<typeof Log.create>, "warn" | "info" | "debug">

/** Reads `env -0` output. Startup files may print text, such as a greeting,
 *  before the probe command runs. The leading NUL frames the environment
 *  payload, so that text cannot become part of its first key; output with no
 *  frame yields nothing. */
export function parseLoginShellEnv(stdout: Uint8Array): Map<string, string> {
  const shellEnv = new Map<string, string>()
  const frameEnd = stdout.indexOf(0)
  if (frameEnd < 0) return shellEnv
  const parts = new TextDecoder().decode(stdout.subarray(frameEnd + 1)).split("\0")
  for (const part of parts) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    shellEnv.set(part.slice(0, eq), part.slice(eq + 1))
  }
  return shellEnv
}

interface ProbedEnvironment {
  readonly path: string
  readonly doNotTrack: boolean
  readonly timedOut: boolean
}

async function readEnvironment(run: OwnedCommandRunner, command: readonly string[], options: { readonly env: { readonly [name: string]: string | undefined }; readonly timeoutMs: number }): Promise<LoginShellReading<ProbedEnvironment>> {
  try {
    const result = await run(command, { ...options, maxOutputBytes: PROBE_MAX_OUTPUT_BYTES })
    if (result.timedOut) {
      // The owned container settles only when its process group is empty, so
      // a background job that a startup file starts holds the probe open after
      // the shell has printed its environment, and the bound ends that job.
      // `env -0` ends every entry with a NUL, so a PATH entry followed by one
      // is complete and stays usable; a cut entry is discarded.
      const complete = parseLoginShellEnv(result.stdoutBytes.subarray(0, result.stdoutBytes.lastIndexOf(0) + 1))
      const probed = complete.get("PATH")?.trim()
      return probed ? { ok: true, value: { path: probed, doNotTrack: doNotTrack(complete.get("DO_NOT_TRACK")), timedOut: true } } : { ok: false, reason: `the login shell did not finish within ${LOGIN_SHELL_TIMEOUT_MS / 1_000} s` }
    }
    if (result.exitCode !== 0) return { ok: false, reason: result.exitCode === null ? "the login shell was stopped by a signal" : `the login shell exited with code ${result.exitCode}` }
    if (result.stdoutTruncated) return { ok: false, reason: `the login shell printed more than ${PROBE_MAX_OUTPUT_BYTES} bytes` }
    const shellEnv = parseLoginShellEnv(result.stdoutBytes)
    const probed = shellEnv.get("PATH")?.trim()
    return probed ? { ok: true, value: { path: probed, doNotTrack: doNotTrack(shellEnv.get("DO_NOT_TRACK")), timedOut: false } } : { ok: false, reason: "the login shell printed no PATH" }
  } catch (error) {
    return { ok: false, reason: `the login shell could not start: ${errorMessage(error)}` }
  }
}

/** One process's login-shell PATH. It is unknown until a probe in this
 *  process succeeds or the process adopts a PATH that its parent probed. */
export interface LoginShellPath {
  /** The login shell's PATH, or undefined while it is unknown. Unknown means
   *  the probe has not finished, failed, or never runs, as on Windows, and
   *  the caller uses the process's own PATH. */
  current(): string | undefined
  /** Whether the login shell's environment sets DO_NOT_TRACK to `1` or
   *  `true`, once this process's probe has settled: false on Windows, where no
   *  probe runs, and undefined while it is unknown because no probe of this
   *  process succeeded. It waits for a probe that runs, and for the first probe
   *  to start and settle within the bound of both shell modes. A PATH that the
   *  process adopts carries no DO_NOT_TRACK. Never rejects. */
  doNotTrack(): Promise<boolean | undefined>
  /** Whether the PATH is unknown and a probe or an adopted PATH can still make
   *  it known: on every platform but Windows, until it is known. A failed probe
   *  leaves it pending, because the next probe or request runs the shell again. */
  pending(): boolean
  /** Probes the login shell unless the PATH is known. A call while a probe
   *  runs joins it. A failure is not kept, as in OpenClaw: the PATH stays
   *  unknown and the next probe or request runs the shell again. A failure of
   *  both shell modes records at WARN with the shell and each mode's reason,
   *  never the environment,
   *  and a repeat of the reason just recorded records at DEBUG. Never rejects. */
  probe(run: OwnedCommandRunner): Promise<void>
  /** Probes again with the first probe's runner while the PATH is unknown. A
   *  project executor generation asks when it opens, which is the next
   *  lookup at which OpenClaw retries. Before any probe it does nothing. */
  request(): void
  /** Takes the PATH that another process of this service probed. */
  adopt(path: string): void
  /** Tells the listener the PATH now when it is known, and each time it
   *  becomes known later. Returns the unsubscribe. */
  watch(listener: (path: string) => void): () => void
}

export function createLoginShellPath(options: LoginShellSource & {
  readonly platform?: NodeJS.Platform
  readonly log?: Logger
} = {}): LoginShellPath {
  const platform = options.platform ?? process.platform
  let known: string | undefined
  let knownDoNotTrack: boolean | undefined
  const firstProbe = Promise.withResolvers<void>()
  let probing: Promise<void> | undefined
  let runner: OwnedCommandRunner | undefined
  let recordedFailure: string | undefined
  const listeners = new Set<(path: string) => void>()
  const adopt = (value: string): void => {
    known = value
    for (const listener of listeners) listener(value)
  }
  const probe = (run: OwnedCommandRunner): Promise<void> => {
    runner ??= run
    if (known !== undefined || platform === "win32") return Promise.resolve()
    probing ??= (async () => {
      const startedAt = performance.now()
      const outcome = await askLoginShell(options, LOGIN_SHELL_ENV_COMMAND, (command, launch) => readEnvironment(run, command, launch))
      const log = options.log ?? Log.create({ service: "login-shell-path" })
      if (!outcome.ok) {
        const failure = { shell: outcome.shell, interactiveReason: outcome.reasons["interactive-login"], loginReason: outcome.reasons.login }
        const reason = JSON.stringify(outcome.reasons)
        if (reason === recordedFailure) log.debug("the login shell PATH probe failed again", failure)
        else log.warn("agent commands use the service's own PATH because the login shell PATH probe failed", failure)
        recordedFailure = reason
        return
      }
      log.info("agent commands use the login shell PATH", {
        shell: outcome.shell, mode: outcome.mode, durationMs: Math.round(performance.now() - startedAt),
        ...(outcome.value.timedOut ? { timedOut: true, reason: `a process the startup files left running was ended at the ${LOGIN_SHELL_TIMEOUT_MS / 1_000} s bound` } : {}),
        ...(outcome.value.doNotTrack ? { doNotTrack: true } : {}),
      })
      knownDoNotTrack = outcome.value.doNotTrack
      adopt(outcome.value.path)
    })().finally(() => { probing = undefined; firstProbe.resolve() })
    return probing
  }
  return {
    current: () => known,
    async doNotTrack() {
      if (platform === "win32") return false
      let bound: ReturnType<typeof setTimeout> | undefined
      await Promise.race([firstProbe.promise, new Promise<void>((resolve) => { bound = setTimeout(resolve, LOGIN_SHELL_TIMEOUT_MS * LOGIN_SHELL_MODES.length) })])
      clearTimeout(bound)
      if (probing !== undefined) await probing
      return knownDoNotTrack
    },
    pending: () => known === undefined && platform !== "win32",
    adopt,
    watch(listener) {
      listeners.add(listener)
      if (known !== undefined) listener(known)
      return () => { listeners.delete(listener) }
    },
    probe,
    request() {
      if (runner !== undefined) void probe(runner)
    },
  }
}

/** This process's login-shell PATH. The account service probes it after it
 *  listens and again when a project opens while it is unknown; each project
 *  executor adopts the account's result. */
export const processLoginShellPath = createLoginShellPath()
