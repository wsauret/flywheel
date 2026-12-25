import { createInterface } from "node:readline"
import { Writable } from "node:stream"

import { apiKeyHint } from "../infra/providers/auth/store/api-key-hint.js"
import type {
  StartupDirectoryFallback,
  StartupDirectoryFallbackCandidate,
} from "../infra/platform/files/directory-authorities.js"

/** How a person can end a prompt without an answer: an empty answer or the
 *  end of input (Ctrl+D, or a closed pipe), or an interrupt (Ctrl+C). */
type PromptCancelReason = "no-answer" | "interrupt"

/** A prompt that ended with no answer. The command that asked stops and exits
 *  non-zero, because nothing was chosen or stored. */
export class PromptCancelled extends Error {
  constructor(readonly reason: PromptCancelReason) {
    super(reason === "interrupt" ? "Interrupted" : "No answer was entered")
    this.name = "PromptCancelled"
  }
}

/** The exit status of a command that a prompt cancellation ended. An interrupt
 *  uses the shell convention for Ctrl+C. */
export function promptCancelledExitCode(cancelled: PromptCancelled): number {
  return cancelled.reason === "interrupt" ? 130 : 1
}

interface PromptOptions {
  /** Hides a secret key while it is typed. On a terminal, a row under the
   *  question shows how many characters arrived, and Enter confirms the key
   *  by its stored-key hint. */
  readonly secret?: boolean
  /** With `false`, Enter on a secret prints no stored-key hint, because the
   *  answer is a passphrase or a password and the hint shows its last four
   *  characters. */
  readonly keyHint?: false
  /** With `false`, the answer is the line exactly as typed, with its leading
   *  and trailing blanks, as a passphrase or a password is. */
  readonly trim?: false
  /** Ends the prompt with no answer when another source settled the question
   *  first, such as a browser that finished a login. */
  readonly signal?: AbortSignal
  /** The start of a login token that this question takes in place of the
   *  text it asks for, such as a code. An answer that holds it is hidden as a
   *  secret is, and only a count shows from then on; any other answer shows as
   *  it is entered. A terminal wraps a long token, so a copy of one can hold
   *  several rows: the answer is every row of the paste, joined, and a last
   *  row without a line end waits for Enter. */
  readonly tokenPrefix?: string
}

/** The streams a prompt reads and writes: the process terminal, or fakes in a test. */
interface PromptTerminal {
  readonly input: NodeJS.ReadableStream & { readonly isTTY?: boolean }
  readonly output: NodeJS.WritableStream & { readonly isTTY?: boolean, readonly columns?: number }
}

export type ReadlinePrompt = (question: string, options?: PromptOptions) => Promise<string>

const CLEAR_ROW = "\r\u001b[2K"

/** How long after a row of a login token the next row of the same paste can
 *  arrive. A connection such as SSH can deliver one paste in several parts. */
const PASTE_GAP_MS = 25

/** Asks one question on the terminal and resolves with the trimmed answer,
 *  or with `trim: false` the answer as typed.
 *  Rejects with `PromptCancelled` when input ends or the person presses
 *  Ctrl+C before an answer. A secret answer is never echoed. On a terminal,
 *  the question prints once on its own line, the row under it shows only the
 *  character count, and Enter prints the key's stored-key hint. Piped input
 *  or captured output gets no count and no hint. With `tokenPrefix`, an
 *  answer that holds a login token is hidden in the same way, without a hint. */
export function promptFromReadline(question: string, options: PromptOptions = {}, terminal: PromptTerminal = { input: process.stdin, output: process.stdout }): Promise<string> {
  const { input, output } = terminal
  const { tokenPrefix } = options
  const secret = options.secret === true
  const onTerminal = input.isTTY === true && output.isTTY === true
  const rows: string[] = []
  const entered = () => rows.join("") + rl.line
  const holdsToken = () => tokenPrefix !== undefined && entered().includes(tokenPrefix)
  let hidden = secret
  let answered = false
  let drawPending = false
  let heldEcho = ""
  const draw = () => {
    drawPending = false
    if (answered) return
    if (!hidden && holdsToken()) {
      hidden = true
      if (onTerminal) output.write("\r\n")
    }
    if (!hidden) output.write(heldEcho)
    else if (onTerminal) output.write(`${CLEAR_ROW}${characterCountRow(entered().length, output.columns || 80)}`)
    heldEcho = ""
  }
  // The count redraws after every keystroke and every resize. A paste emits
  // one keypress for each character, so one microtask draws once after the
  // whole chunk, from the line that the editor holds after the last key.
  const scheduleDraw = () => {
    if (drawPending) return
    drawPending = true
    queueMicrotask(draw)
  }
  // The line editor writes the echo of an answer that can hold a secret into
  // this stream, never to the terminal. The echo of a possible login token
  // waits here for the end of its chunk, because the editor echoes the first
  // characters of a paste before the prefix is complete.
  const echo: NodeJS.WritableStream = !secret && tokenPrefix === undefined ? output : new Writable({
    write: (chunk, _encoding, done) => {
      if (!hidden) {
        heldEcho += String(chunk)
        scheduleDraw()
      }
      done()
    },
  })
  const resized = () => {
    if (hidden) scheduleDraw()
    else echo.emit("resize")
  }
  // The question prints before the line editor turns on raw mode, so a line
  // feed in the question also returns the carriage.
  if (secret) output.write(onTerminal ? `${question.trimEnd()}\r\n` : question)
  // The line editor wraps the echo that it draws at the width of its output.
  else if (echo !== output) Object.defineProperty(echo, "columns", { get: () => output.columns })
  // Each prompt has its own line editor, so a history only keeps the answer,
  // which for a secret is the key, in memory.
  const rl = createInterface({ input, output: echo, terminal: input.isTTY === true, historySize: 0, prompt: secret ? "" : question })
  // Raw mode can turn off the terminal's own carriage return on a line feed.
  const endRow = () => output.write(hidden && onTerminal ? "\r\n" : "\n")
  if (onTerminal && echo !== output) {
    input.on("keypress", scheduleDraw)
    output.on("resize", resized)
    // After Ctrl+Z and `fg`, the shell has written below the prompt, and the
    // line editor stays paused until something resumes it.
    rl.on("SIGCONT", () => {
      if (!hidden) return
      output.write(`${CLEAR_ROW}${question.trimEnd()}\r\n`)
      scheduleDraw()
      rl.resume()
    })
  }
  return new Promise((resolve, reject) => {
    let pasteEnd: ReturnType<typeof setTimeout> | undefined
    const cancel = (reason: PromptCancelReason) => {
      if (answered) return
      answered = true
      endRow()
      rl.close()
      reject(new PromptCancelled(reason))
    }
    const finish = () => {
      if (answered) return
      answered = true
      if (hidden) endRow()
      rl.close()
      const answer = rows.join("")
      const trimmed = answer.trim()
      if (secret && onTerminal && trimmed !== "" && options.keyHint !== false) output.write(`Received API key ${apiKeyHint(trimmed)}.\n`)
      resolve(options.trim === false ? answer : trimmed)
    }
    const settled = () => cancel("no-answer")
    rl.on("SIGINT", () => cancel("interrupt"))
    rl.on("close", () => {
      clearTimeout(pasteEnd)
      input.off("keypress", scheduleDraw)
      output.off("resize", resized)
      options.signal?.removeEventListener("abort", settled)
      // Input can end while a token still waits for more rows of its paste.
      if (rows.length > 0) finish()
      else cancel("no-answer")
    })
    if (options.signal?.aborted) {
      settled()
      return
    }
    options.signal?.addEventListener("abort", settled, { once: true })
    rl.on("line", (row) => {
      if (answered) return
      rows.push(row)
      // Enter in a paste chunk arrives before the chunk's scheduled draw.
      if (echo !== output) draw()
      if (!holdsToken()) {
        finish()
        return
      }
      clearTimeout(pasteEnd)
      pasteEnd = setTimeout(() => { if (rl.line === "") finish() }, PASTE_GAP_MS)
    })
    rl.prompt()
    if (echo !== output && !secret) draw()
  })
}

/** The count of characters that the line editor holds. The row is plain
 *  ASCII, a number and one word at most, and stays narrower than the
 *  terminal. It never shows a wide character, and only a window narrower
 *  than the row can wrap it, so one row clear replaces it after a resize. */
function characterCountRow(length: number, columns: number): string {
  if (length === 0) return ""
  const room = Math.max(0, columns - 1)
  const count = `${length} ${length === 1 ? "character" : "characters"}`
  return count.length <= room ? count : String(length).slice(0, room)
}

/** Presents the two startup fallback authorities before project services exist,
 * and a project on a paired machine as a third choice when this terminal is
 * paired with one (PI-REMOTE-016). Returns the selected semantic authority,
 * not its display position or path. An answer that names no choice asks
 * again; an empty answer, the end of input, or Ctrl+C rejects with
 * `PromptCancelled`. */
export async function chooseStartupDirectory(
  candidates: readonly StartupDirectoryFallbackCandidate[],
  prompt: ReadlinePrompt = promptFromReadline,
  options: { readonly pairedMachines?: number } = {},
): Promise<StartupDirectoryFallback | "another-machine"> {
  const gitRoot = candidates.find((candidate) => candidate.kind === "git-root")
  const startingDirectory = candidates.find((candidate) => candidate.kind === "starting-directory")
  if (!gitRoot || !startingDirectory) throw new Error("Project selection requires Git-root and starting-directory candidates")

  const elsewhere = (options.pairedMachines ?? 0) > 0
  const last = elsewhere ? 3 : 2
  let question = [
    "Select the Flywheel project root:",
    `  1. Git root: ${gitRoot.path}`,
    `  2. Starting directory: ${startingDirectory.path}`,
    ...(elsewhere ? ["  3. A project on a paired machine"] : []),
    `Choice [1-${last}]: `,
  ].join("\n")
  while (true) {
    const answer = await prompt(question)
    if (answer === "1") return "git-root"
    if (answer === "2") return "starting-directory"
    if (answer === "3" && elsewhere) return "another-machine"
    if (answer === "") throw new PromptCancelled("no-answer")
    question = `${answer} is not a choice. Enter ${elsewhere ? "1, 2, or 3" : "1 or 2"}: `
  }
}
