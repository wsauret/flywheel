import { closeSync, mkdirSync, openSync, readSync, statSync, writeFileSync } from "node:fs"
import { constants } from "node:os"
import { join } from "node:path"
import type { TerminationCause } from "../../../../infra/process/container/process-container.js"
import type { UnknownFields } from "../../../../infra/providers/llm/conversation/conversation-message.js"

/** Upstream's default and bounds for `timeout_s`, in seconds. */
const DEFAULT_TIMEOUT_S = 120
const MAX_TIMEOUT_S = 86_400
/** A tool result longer than this is cut in the middle; the saved file keeps all of it. */
const TOOL_OUTPUT_MAX_CHARS = 40_000
/** Output past this many bytes is read as its first and last halves of it, as upstream reads it. */
const READ_LIMIT_BYTES = 4_000_000

/** `text` cut in the middle to `limit` characters, naming how much was cut and where the full text is. */
export function truncateMiddle(text: string, limit: number, fullPath: string | undefined): string {
  if (limit <= 0 || text.length <= limit) return text
  const head = Math.floor(limit / 2)
  const tail = limit - head
  const removed = text.length - head - tail
  const where = fullPath === undefined ? "" : `; full output: ${fullPath}`
  return `${text.slice(0, head)}\n…[${removed} chars truncated${where}]…\n${text.slice(-tail)}`
}

/** Python's `int(float(value))` for the forms a JSON tool argument takes, or undefined where Python raises. */
function wholeSeconds(value: unknown): number | undefined {
  if (typeof value === "boolean") return value ? 1 : 0
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : undefined
  if (typeof value !== "string" || value.trim() === "") return undefined
  const parsed = Number(value.trim())
  return Number.isFinite(parsed) ? Math.trunc(parsed) : undefined
}

/** The timeout of one call in seconds, or the result text that refuses the call, worded as upstream words it. */
export function bashTimeout(value: unknown): { readonly seconds: number } | { readonly refusal: string } {
  if (value === undefined || value === null) return { seconds: DEFAULT_TIMEOUT_S }
  const seconds = wholeSeconds(value)
  if (seconds === undefined) return { refusal: `bash: timeout_s must be a number of seconds, got ${JSON.stringify(value).slice(0, 200)}; the command was not run` }
  if (seconds < 1 || seconds > MAX_TIMEOUT_S) return { refusal: `bash: timeout_s must be between 1 and ${MAX_TIMEOUT_S} seconds, got ${seconds}; the command was not run` }
  return { seconds }
}

/** The command and requested timeout of a call, or the result text that refuses it, as upstream checks a call before
 *  it parses the timeout. Flywheel hands every tool call its arguments as an object. */
function bashArguments(args: UnknownFields): { readonly command: string; readonly timeout: unknown } | { readonly refusal: string } {
  const command = args["command"]
  if (typeof command !== "string") return { refusal: `bash: missing or invalid argument(s) command; nothing was run. Received: ${JSON.stringify(args).slice(0, 500)}` }
  const timeout = args["timeout_s"]
  if (timeout !== undefined && timeout !== null && typeof timeout !== "number" && !(typeof timeout === "string" && /^\d+$/.test(timeout.trim()))) return { refusal: "bash: timeout_s must be a number of seconds; nothing was run" }
  return { command, timeout }
}

/** The file's text as upstream reads it: whole up to 4 MB, else its first and last 2 MB around a marker. */
function readOutput(path: string): string {
  const size = statSync(path).size
  const descriptor = openSync(path, "r")
  try {
    const read = (length: number, position: number): Buffer => {
      const buffer = Buffer.alloc(length)
      return buffer.subarray(0, readSync(descriptor, buffer, 0, length, position))
    }
    const half = READ_LIMIT_BYTES / 2
    const bytes = size <= READ_LIMIT_BYTES
      ? read(size, 0)
      : Buffer.concat([read(half, 0), Buffer.from(`\n…[${size - READ_LIMIT_BYTES} bytes omitted here; full output: ${path}]…\n`), read(half, size - half)])
    return new TextDecoder().decode(bytes)
  } finally {
    closeSync(descriptor)
  }
}

interface ExitStatus {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

/** The part of an owned launcher that the runner uses. Every owned launch is hidden on Windows and contained, so its
 *  termination ends the whole process tree. A run gives the runner a launcher scope of its own and closes it when the
 *  run ends, which ends every job that a command left running. */
export interface CommandLauncher {
  spawnOwned(command: readonly string[], options: { readonly cwd: string; readonly stdin: "ignore" }): Promise<{
    readonly stdout: ReadableStream<Uint8Array> | undefined
    readonly exited: Promise<ExitStatus>
    terminate(cause: TerminationCause): Promise<ExitStatus>
  }>
}

export interface BashRunnerOptions {
  readonly launcher: CommandLauncher
  /** The bash executable. */
  readonly shell: string
  /** The directory that commands run in. */
  readonly workdir: string
  /** Where each call's full output is saved. */
  readonly outputDirectory: string
  /** Milliseconds per second of `timeout_s`. Only a unit test shortens it. */
  readonly msPerSecond?: number
}

/**
 * The script of one call's launch. `bash -lc COMMAND` runs with both streams in the output file, and its exit status
 * goes to standard output as one line. The script then stays while a process that the command left in the
 * container's process group runs, such as a job started with `nohup CMD &`, because the container ends what it holds
 * once the script exits. Upstream leaves such a job running past its call, and here it lives until the run ends.
 * Arguments: `$0` the bash executable, `$1` the command, `$2` the output file.
 */
const CALL_SCRIPT = [
  "\"$0\" -lc \"$1\" >>\"$2\" 2>&1",
  "echo \"$?\"",
  "group=$(ps -o pgid= -p \"$$\" | tr -d ' ')",
  // A process of the group that is not the container's supervisor (the group leader), this script, or a child of
  // this script (ps, awk, sleep) is one that the command left.
  "while ps -A -o pid=,pgid=,ppid= | awk -v g=\"$group\" -v s=\"$$\" '$2 == g && $1 != g && $1 != s && $3 != s { left = 1 } END { exit !left }'; do sleep 1; done",
].join("\n")

/** The first line of `stream`, or undefined when it ends first. Reads no further, so a writer that stays never
 *  holds the caller. */
async function firstLine(stream: ReadableStream<Uint8Array> | undefined): Promise<string | undefined> {
  if (stream === undefined) return undefined
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return undefined
      text += decoder.decode(value, { stream: true })
      const end = text.indexOf("\n")
      if (end >= 0) return text.slice(0, end)
    }
  } finally {
    reader.releaseLock()
  }
}

/** The exit status as Python's `Popen.returncode` states it: the code, or the negated number of the ending signal. */
function returnCode(exit: ExitStatus): number {
  if (exit.code !== null) return exit.code
  return exit.signal === null ? -1 : -(constants.signals[exit.signal] ?? 1)
}

/**
 * Runs one bash call as upstream runs it: `bash -lc COMMAND` in the work directory, standard input empty, standard
 * output and standard error together in `t<turn>_c<k>.txt` under `outputDirectory`. The call returns when the
 * command's shell exits; a job that the command started in the background keeps running in the call's container. A
 * command that outlives its timeout ends with its whole container, which holds every process it started. The result
 * is the output, cut in the middle past 40,000 characters, then `[exit RC, Ns]` or `[killed after Ns timeout]`.
 */
export function createBashRunner(options: BashRunnerOptions) {
  mkdirSync(options.outputDirectory, { recursive: true })
  const msPerSecond = options.msPerSecond ?? 1_000
  return async (args: UnknownFields, turn: number, call: number): Promise<string> => {
    const parsed = bashArguments(args)
    if ("refusal" in parsed) return parsed.refusal
    const { command } = parsed
    const timeout = bashTimeout(parsed.timeout)
    if ("refusal" in timeout) return timeout.refusal
    mkdirSync(options.workdir, { recursive: true })
    const outputPath = join(options.outputDirectory, `t${String(turn).padStart(3, "0")}_c${call}.txt`)
    const prefix = `$ ${command}\n`
    writeFileSync(outputPath, prefix)
    const started = performance.now()
    const owned = await options.launcher.spawnOwned([options.shell, "-c", CALL_SCRIPT, options.shell, command, outputPath], { cwd: options.workdir, stdin: "ignore" })
    let killed = false
    const timer = setTimeout(() => {
      killed = true
      void owned.terminate({ reason: "minimal agent bash timeout", evidence: { timeoutS: timeout.seconds } })
    }, timeout.seconds * msPerSecond)
    let reported: string | undefined
    try {
      reported = await firstLine(owned.stdout)
    } finally {
      clearTimeout(timer)
    }
    // Without a reported status the container ended before the command's shell did, and its exit states why.
    const rc = reported === undefined ? returnCode(await owned.exited) : Number(reported)
    const seconds = (performance.now() - started) / 1_000
    const full = readOutput(outputPath)
    const text = full.startsWith(prefix) ? full.slice(prefix.length) : full
    const shown = truncateMiddle(text, TOOL_OUTPUT_MAX_CHARS, outputPath)
    const status = killed ? `[killed after ${timeout.seconds}s timeout]` : `[exit ${rc}, ${seconds.toFixed(1)}s]`
    return (shown.trim() === "" ? "" : `${shown.replace(/\n+$/, "")}\n`) + status
  }
}
