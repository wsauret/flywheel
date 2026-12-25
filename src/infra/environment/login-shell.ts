// Adapted from OpenClaw's src/infra/shell-env.ts: the trusted-shell rule and
// the probe environment.
import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import path from "node:path"

/** How every read of the person's login shell runs it: which shell, in which
 *  modes, with which environment, and for how long. A startup file can print
 *  text before the script runs, so a script frames its answer with NUL bytes. */

export const LOGIN_SHELL_TIMEOUT_MS = 15_000
const DEFAULT_SHELL = "/bin/sh"

interface LoginShellEnvironment {
  readonly [name: string]: string | undefined
}

/** The shell modes in the order that a read tries them. The interactive login
 *  shell is first, because people and tool installers export in interactive
 *  startup files such as `~/.zshrc`, which a login-only shell does not read.
 *  Standard input is closed by the owned runner, so a startup file that reads
 *  it sees end-of-file and cannot hold the shell. */
export const LOGIN_SHELL_MODES = [
  { mode: "interactive-login", flags: ["-i", "-l"] },
  { mode: "login", flags: ["-l"] },
] as const

type LoginShellMode = (typeof LOGIN_SHELL_MODES)[number]["mode"]

/** Where the shell and its environment come from. The defaults read this process and this machine. */
export interface LoginShellSource {
  readonly env?: () => LoginShellEnvironment
  readonly home?: () => string
  readonly registeredShells?: () => ReadonlySet<string> | null
}

/** What one mode gave: the value that the caller asked for, or why there is none. A reason never quotes output. */
export type LoginShellReading<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string }

export type LoginShellAnswer<T> =
  | { readonly ok: true; readonly shell: string; readonly mode: LoginShellMode; readonly value: T }
  | { readonly ok: false; readonly shell: string; readonly reasons: { readonly [mode in LoginShellMode]?: string } }

/** The shell to run: `$SHELL` only when it is an absolute, normalized path
 *  that `/etc/shells` lists, and `/bin/sh` otherwise. `/etc/shells` is the
 *  trust anchor, so a poisoned `$SHELL` cannot choose the program the service
 *  runs. A null registry means `/etc/shells` could not be read. */
export function resolveLoginShell(shell: string | undefined, registeredShells: ReadonlySet<string> | null): string {
  const candidate = shell?.trim()
  if (!candidate || !path.posix.isAbsolute(candidate) || path.posix.normalize(candidate) !== candidate) return DEFAULT_SHELL
  return registeredShells?.has(candidate) === true ? candidate : DEFAULT_SHELL
}

async function readEtcShells(): Promise<ReadonlySet<string> | null> {
  try {
    const entries = (await readFile("/etc/shells", "utf8"))
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#") && path.posix.isAbsolute(line))
    return new Set(entries)
  } catch {
    return null
  }
}

/** Startup-file resolution stays pinned to the real user home, and ZDOTDIR is
 *  removed so an inherited value cannot redirect zsh to other startup files. */
function pinnedEnvironment(env: LoginShellEnvironment, home: string): LoginShellEnvironment {
  const { ZDOTDIR: _redirect, HOME: _inherited, ...rest } = env
  const pinned = home.trim()
  return pinned ? { ...rest, HOME: pinned } : rest
}

/** Runs `script` in the person's login shell, one mode after the other, until
 *  `read` takes a value from one of them. `read` launches the command line that
 *  it is given within the given bound, so it alone holds the output. */
export async function askLoginShell<T>(
  source: LoginShellSource,
  script: string,
  read: (command: readonly string[], options: { readonly env: LoginShellEnvironment; readonly timeoutMs: number }) => Promise<LoginShellReading<T>>,
): Promise<LoginShellAnswer<T>> {
  const env = source.env?.() ?? process.env
  const shell = resolveLoginShell(env.SHELL, source.registeredShells === undefined ? await readEtcShells() : source.registeredShells())
  const options = { env: pinnedEnvironment(env, (source.home ?? homedir)()), timeoutMs: LOGIN_SHELL_TIMEOUT_MS }
  const reasons: { [mode in LoginShellMode]?: string } = {}
  for (const { mode, flags } of LOGIN_SHELL_MODES) {
    const reading = await read([shell, ...flags, "-c", script], options)
    if (reading.ok) return { ok: true, shell, mode, value: reading.value }
    reasons[mode] = reading.reason
  }
  return { ok: false, shell, reasons }
}
