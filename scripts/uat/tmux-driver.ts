import { spawnSync } from "node:child_process"
import { basename, dirname } from "node:path"

import { stopHarnessProcesses } from "../../tests/helpers/real-process-fixture.js"

/** The space excludes both the pending prompt's dots and the interrupt
 *  hint's comma. It also matches the shortcut on older release baselines. */
export const READY_PROMPT = "Send a message "

const PANE_WIDTH = "160"
const PANE_HEIGHT = "40"

interface ProgramOptions {
  /** Socket of the private tmux server that holds the session. See `tmuxCommand`. */
  server: string
  sessionName: string
  binaryPath: string
  workDir: string
  /** Absent for a program whose stderr belongs on the screen, such as a shell. */
  stderrFile?: string
  home?: string
  projectRoot?: string
  env?: { [name: string]: string }
  /** Command-line arguments after the binary, such as `--remote`. */
  args?: readonly string[]
}

export interface LaunchOptions extends ProgramOptions {
  stderrFile: string
}

/** A second window of the session, with a size and terminal colors of its own. */
export interface WindowOptions extends ProgramOptions {
  window: string
  columns: number
  rows: number
  /** The colors that the terminal reports to its program. Absent leaves tmux's own. */
  colors?: TerminalColors
}

export interface TerminalColors {
  background: string
  foreground: string
  /** The sixteen ANSI colors, in their order. */
  palette: readonly string[]
}

export interface PollOutcome {
  elapsedMs: number
  capture: string
}

export class PanePollError extends Error {
  constructor(message: string, readonly lastCapture: string) {
    super(message)
  }
}

export type SgrMouseAction = "hover" | "press" | "release" | "wheel-up"

export interface TmuxApp {
  /** Whether the session still holds the app pane, independent of its reaper. */
  hasPane(): boolean
  capture(): string
  captureHistory(): string
  /** The pane with its SGR styles and with the spaces at the ends of its rows. */
  captureStyled(): string
  resize(columns: number, rows: number): void
  sendKeys(...keys: string[]): void
  sendLiteral(text: string): void
  submit(): Promise<void>
  sendText(text: string): Promise<void>
  /** Send an SGR mouse action at one-based pane coordinates. */
  mouse(action: SgrMouseAction, column: number, row: number): void
  /** Click at one-based pane coordinates. */
  click(column: number, row: number): void
  /** Click visible text. The last match can select a modal over transcript text. */
  clickText(text: string, last?: boolean): void
  /** Hover at one-based pane coordinates. */
  hover(column: number, row: number): void
  pollPane(label: string, predicate: (pane: string) => boolean, timeoutMs: number, intervalMs?: number): Promise<PollOutcome>
  dispose(keepSession?: boolean): void
}

/** One tmux client invocation: its arguments and working directory. */
export interface TmuxCommand {
  argv: string[]
  cwd: string | undefined
}

/** How to run one tmux command against the private server whose socket is
 *  `server`: the argv and the working directory of the tmux client.
 *
 *  A pane starts with its server's global environment, which is the
 *  environment of whatever process first started that server. On the shared
 *  default server, another run's variables, such as FLYWHEEL_AUTH_PROFILE,
 *  reached every launch. A server of its own gives a pane only the harness
 *  environment and the launch prefix. The server exits with its last session;
 *  tmux leaves the socket file in the run directory.
 *
 *  A unix socket path holds at most 104 bytes on macOS, and a run directory
 *  under a scratchpad or the macOS temporary directory is longer than that.
 *  tmux binds and connects the path exactly as given, so the client runs in
 *  the socket's directory and names the socket relative to it.
 *
 *  psmux, which provides tmux on Windows, accepts `-S` but still puts the
 *  session in its default namespace (verified with psmux 3.3.8), so Windows
 *  passes no socket. psmux runs one server per session, and in the same probe
 *  that server's global environment held only psmux's own variables, so no
 *  other run's environment reaches a Windows pane. */
export function tmuxCommand(server: string, args: readonly string[], platform: NodeJS.Platform = process.platform): TmuxCommand {
  if (platform === "win32") return { argv: [...args], cwd: undefined }
  return { argv: ["-S", basename(server), ...args], cwd: dirname(server) }
}

function tmux(server: string, args: string[]): string {
  const { argv, cwd } = tmuxCommand(server, args)
  const result = spawnSync("tmux", argv, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    // Standby shells retain the disposable directory after the pane is closed.
    env: process.platform === "win32" ? { ...process.env, PSMUX_NO_WARM: "1" } : undefined,
  })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`tmux ${args.join(" ")} failed (${result.status}): ${result.stderr}`)
  return result.stdout
}

export function sleep(ms: number): Promise<void> {
  return Bun.sleep(ms)
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`
}

/** A PowerShell single-quoted literal: the one escape is a doubled quote. */
function powershellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

export function encodeSgrMouse(action: SgrMouseAction, column: number, row: number): string {
  if (!Number.isInteger(column) || !Number.isInteger(row) || column < 1 || row < 1) {
    throw new Error("mouse coordinates must be positive integers")
  }
  if (action === "hover") return `\u001b[<35;${column};${row}M`
  if (action === "wheel-up") return `\u001b[<64;${column};${row}M`
  return `\u001b[<0;${column};${row}${action === "press" ? "M" : "m"}`
}

/** Variables of the harness's own environment that never reach an installed
 *  launch. An agent shell's `bun` shim sets BUN_BE_BUN=1, which makes a
 *  packaged binary act as plain Bun and print Bun's help; the installed
 *  launcher sets the FLYWHEEL_ ones for the build that it runs. The tmux
 *  server keeps them, because the reaper window runs the harness's own
 *  executable, which can be that shim's binary. */
export const INSTALLED_LAUNCH_EXCLUDED_ENV = ["BUN_BE_BUN", "FLYWHEEL_NATIVE_DIR", "FLYWHEEL_INSTALL_DIR"] as const

/** Serialize a launch with owned isolation variables taking precedence over
 *  scenario settings, and without `INSTALLED_LAUNCH_EXCLUDED_ENV`. tmux hands
 *  the line to a POSIX shell; psmux, which provides tmux on Windows, hands it
 *  to PowerShell, which redirects a native program's stderr to a file byte for
 *  byte. */
export function launchCommand(options: ProgramOptions, platform: NodeJS.Platform = process.platform): string {
  const env = {
    FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS: process.env.FLYWHEEL_TEST_SUPPRESS_AUTO_DIALOGS ?? "1",
    ...options.env,
    HOME: options.home ?? options.workDir,
    FLYWHEEL_PROJECT_ROOT: options.projectRoot ?? options.workDir,
    FLYWHEEL_DISABLE_AUTOUPDATE: "1",
    FLYWHEEL_BOOT_TRACE: "1",
  }
  if (platform === "win32") {
    const assignments = [
      ...INSTALLED_LAUNCH_EXCLUDED_ENV.map((key) => `$env:${key}=$null;`),
      ...Object.entries(env).map(([key, value]) => `$env:${key}=${powershellQuote(value)};`),
    ].join(" ")
    return `${assignments} & ${[options.binaryPath, ...options.args ?? []].map(powershellQuote).join(" ")}${options.stderrFile === undefined ? "" : ` 2> ${powershellQuote(options.stderrFile)}`}`
  }
  const envPrefix = [
    ...INSTALLED_LAUNCH_EXCLUDED_ENV.map((key) => `-u ${key}`),
    ...Object.entries(env).map(([key, value]) => `${key}=${shellQuote(value)}`),
  ].join(" ")
  return `env ${envPrefix} ${[options.binaryPath, ...options.args ?? []].map(shellQuote).join(" ")}${options.stderrFile === undefined ? "" : ` 2>${shellQuote(options.stderrFile)}`}`
}

export function launchApp(options: LaunchOptions): TmuxApp {
  tmux(options.server, ["new-session", "-d", "-s", options.sessionName, "-n", "app", "-x", PANE_WIDTH, "-y", PANE_HEIGHT, "-c", options.workDir, launchCommand(options)])
  return attachApp(options.server, options.sessionName, options.home ?? options.workDir)
}

/** End the program in the app window and start it again there. */
export function relaunchApp(options: LaunchOptions): void {
  tmux(options.server, ["respawn-window", "-k", "-t", `${options.sessionName}:app`, "-c", options.workDir, launchCommand(options)])
}

/** Open a window beside the app. Its program starts in the same way, and `dispose` of the app ends both.
 *
 *  tmux runs the whole sequence before it reads what the program prints, so the
 *  window has its size and colors when the program asks for them. psmux, which
 *  provides tmux on Windows, takes no sequence, so Windows has no such window. */
export function openWindow(options: WindowOptions): TmuxApp {
  const { server, sessionName, window, columns, rows, colors, workDir } = options
  const target = `${sessionName}:${window}`
  const setOption = (name: string, value: string) => [";", "set-option", "-w", "-t", target, name, value]
  tmux(server, [
    "new-window", "-d", "-t", sessionName, "-n", window, "-c", workDir, launchCommand(options),
    ";", "resize-window", "-t", target, "-x", String(columns), "-y", String(rows),
    ...(colors === undefined ? [] : [
      ...setOption("window-style", `bg=${colors.background},fg=${colors.foreground}`),
      ...colors.palette.flatMap((color, index) => setOption(`pane-colours[${index}]`, color)),
    ]),
  ])
  return attachApp(server, sessionName, options.home ?? workDir, window)
}

/** Start an owned companion in the window `name`. Killing the session also ends this process. The window closes with
 *  the process, so `stderrFile` keeps what it said at its end, also of a native crash. POSIX only. */
export function startSessionCompanion(server: string, sessionName: string, name: string, command: string[], stderrFile?: string): void {
  const quote = process.platform === "win32" ? powershellQuote : shellQuote
  tmux(server, ["new-window", "-d", "-t", sessionName, "-n", name, `${process.platform === "win32" ? "& " : "exec "}${command.map(quote).join(" ")}${stderrFile === undefined ? "" : ` 2> ${quote(stderrFile)}`}`])
}

/** Whether the companion in the window `name` still runs. */
export function sessionCompanionRuns(server: string, sessionName: string, name: string): boolean {
  return tmux(server, ["list-windows", "-t", sessionName, "-F", "#{window_name}"]).split("\n").includes(name)
}

export function killTmuxSession(server: string, sessionName: string): void {
  const { argv, cwd } = tmuxCommand(server, ["kill-session", "-t", sessionName])
  spawnSync("tmux", argv, { cwd, windowsHide: true })
}

/** Attach without recreating the session or changing its selected window. */
export function attachApp(server: string, sessionName: string, home: string, window = "app"): TmuxApp {
  let disposed = false
  const target = `${sessionName}:${window}`

  const hasPane = (): boolean => tmux(server, ["list-panes", "-s", "-t", sessionName, "-F", "#{window_name}"]).trim().split("\n").includes(window)
  // tmux applies a synchronized frame to the grid as its bytes arrive, and
  // capture-pane reads the grid, so a capture inside the frame shows its new
  // top over the old bottom. The flag and the grid come from one invocation so
  // that they describe the same moment. tmux clears the flag after one second
  // even when the frame never ends, which bounds the wait. A tmux without the
  // format expands it to an empty line, which reads as not synchronized.
  // psmux 3.3.8, which provides tmux on Windows, expands the flag to an empty
  // line and prints a `;` sequence as message text, so Windows captures alone.
  const grid = (...options: string[]): string => {
    if (process.platform === "win32") return tmux(server, ["capture-pane", "-p", ...options, "-t", target])
    for (;;) {
      const output = tmux(server, ["display-message", "-p", "-t", target, "#{synchronized_output_flag}", ";", "capture-pane", "-p", ...options, "-t", target])
      const newline = output.indexOf("\n")
      if (output.slice(0, newline) !== "1") return output.slice(newline + 1)
      Bun.sleepSync(5)
    }
  }
  const capture = (): string => grid()
  const captureStyled = (): string => grid("-e", "-N")
  const captureHistory = (): string => tmux(server, ["capture-pane", "-p", "-S", "-", "-t", target])
  const resize = (columns: number, rows: number): void => {
    tmux(server, ["resize-window", "-t", target, "-x", String(columns), "-y", String(rows)])
  }
  const sendKeys = (...keys: string[]): void => {
    tmux(server, ["send-keys", "-t", target, ...keys])
  }
  const sendLiteral = (text: string): void => sendKeys("-l", "--", text)
  const submit = async (): Promise<void> => {
    await sleep(500)
    sendKeys("Enter")
  }

  async function sendText(text: string): Promise<void> {
    sendLiteral(text)
    await submit()
  }

  function mouse(action: SgrMouseAction, column: number, row: number): void {
    sendLiteral(encodeSgrMouse(action, column, row))
  }

  function click(column: number, row: number): void {
    mouse("press", column, row)
    mouse("release", column, row)
  }

  function hover(column: number, row: number): void {
    mouse("hover", column, row)
  }

  function clickText(text: string, last = false): void {
    if (text.length === 0) throw new Error("click text must not be empty")
    const pane = capture()
    const lines = pane.split("\n")
    const rows = last ? lines.map((_, row) => row).toReversed() : lines.map((_, row) => row)
    for (const row of rows) {
      const line = lines[row]!
      const offset = last ? line.lastIndexOf(text) : line.indexOf(text)
      if (offset < 0) continue
      // tmux captures Unicode text; terminal columns are display cells, not UTF-16 offsets.
      click(Bun.stringWidth(line.slice(0, offset)) + 1, row + 1)
      return
    }
    throw new PanePollError(`visible text not found: ${text}`, pane)
  }

  async function pollPane(label: string, predicate: (pane: string) => boolean, timeoutMs: number, intervalMs = 50): Promise<PollOutcome> {
    const start = performance.now()
    let last = ""
    while (performance.now() - start < timeoutMs) {
      try {
        last = capture()
      } catch (error) {
        throw new PanePollError(`pollPane(${label}) could not capture the pane: ${String(error)}`, last)
      }
      if (predicate(last)) return { elapsedMs: performance.now() - start, capture: last }
      await sleep(intervalMs)
    }
    throw new PanePollError(`pollPane(${label}) timed out after ${timeoutMs}ms; last pane:\n${last}`, last)
  }

  function dispose(keepSession = false): void {
    if (disposed) return
    const remaining = stopHarnessProcesses([home])
    if (remaining.length > 0) throw new Error(`sandbox processes survived stop: ${remaining.map(({ pid }) => pid).join(", ")}`)
    disposed = true
    if (!keepSession) killTmuxSession(server, sessionName)
  }

  return { hasPane, capture, captureHistory, captureStyled, resize, sendKeys, sendLiteral, submit, sendText, mouse, click, clickText, hover, pollPane, dispose }
}

