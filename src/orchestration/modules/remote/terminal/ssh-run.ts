import { Redacted } from "effect"
import { closeSync, constants, mkdtempSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { runOwnedCommand } from "../../../../infra/owned-command.js"
import { errnoCode } from "../../../../infra/platform/files/system-error.js"
import type { LauncherScope } from "../../../../infra/process-supervisor.js"

/** The person's SSH command: its words from `ssh` on, and the variables it
 *  sets in SSH's environment, such as `AWS_PROFILE` for an SSM proxy. A run
 *  takes the remote command as one more word, the last one. */
export interface SshCommand {
  readonly words: readonly string[]
  readonly env: { readonly [name: string]: string }
  /** Private input to the remote command. SSH questions use the separate askpass pipes. */
  readonly stdin?: SshInput
}

/** The whole private input, or its parts in order. SSH takes each part
 *  before the next one is read, so an input of any size holds one part in
 *  memory, and a part can wait for what the remote command answers. */
type SshInput = Redacted.Redacted<Uint8Array> | AsyncIterable<Redacted.Redacted<Uint8Array>>

/** What one run of the person's SSH command reaches on this computer's terminal. */
export interface SshTerminal {
  /** One line the remote command writes to its output. */
  readonly output: (line: string) => void
  /** One line of SSH's own messages or of the remote command's error output,
   *  or a notice SSH shows while it waits, such as to touch a security key. */
  readonly say: (line: string) => void
  /** Asks a question SSH asks, such as whether to trust the host or the
   *  passphrase of a key, and resolves with the answer exactly as typed. A
   *  `secret` answer is never shown. A rejection refuses the question, which
   *  ends the run. `signal` aborts when the run ends before the answer. */
  readonly ask: (question: string, secret: boolean, signal: AbortSignal) => Promise<string>
}

/** One run of the person's SSH command. */
export interface SshRun {
  /** Settles with SSH's exit status once it ends: the remote command's
   *  status, or 255 when SSH itself failed. Null when a signal ended it.
   *  Rejects with the rejection of `ask` when the person refused a question,
   *  or with the error of an input that could not be read or sent whole, and
   *  each of them ends the run. Never waits for a question that is still open. */
  readonly exited: Promise<number | null>
  /** Ends SSH, and with it the remote command, unless it has ended. Never rejects. */
  end(): Promise<void>
}

export type SshRunner = (command: SshCommand, terminal: SshTerminal) => Promise<SshRun>

/** How long an answer waits for the askpass program to open the reply pipe. */
const ANSWER_OPEN_ATTEMPTS = 40
const ANSWER_OPEN_RETRY_MS = 25

/** The two pipes in the private directory through which SSH's askpass
 *  program asks and reads its answer. Their names are fixed before SSH
 *  starts, and only processes of this computer's user can open them. */
interface AskpassChannel {
  readonly request: string
  readonly reply: string
}

/** Runs `command` through `scope`: the person's own SSH command with the
 *  remote command as its last word. SSH runs in its own session with no
 *  terminal, so it asks each question through an askpass program, a POSIX
 *  shell script in a private temporary directory that writes the question to
 *  a request pipe there and reads the answer from a reply pipe there. SSH's
 *  error output only carries lines to show, because the remote machine
 *  controls its bytes once SSH has signed in. The directory is removed once
 *  SSH ends, or when the run cannot start, which includes `stopped` aborting
 *  before SSH starts. Throws on Windows, where no such program exists. */
export async function runSsh(scope: LauncherScope, command: SshCommand, terminal: SshTerminal, stopped?: AbortSignal): Promise<SshRun> {
  if (process.platform === "win32") throw new Error("Setup over SSH needs macOS or Linux on this computer.")
  const directory = mkdtempSync(join(tmpdir(), "flywheel-ssh-"))
  const channel: AskpassChannel = { request: join(directory, "request"), reply: join(directory, "reply") }
  let requests: number | undefined
  const release = (): void => {
    if (requests !== undefined) closeSync(requests)
    requests = undefined
    rmSync(directory, { recursive: true, force: true })
  }
  let child: Awaited<ReturnType<LauncherScope["spawnOwned"]>>
  try {
    const askpass = join(directory, "askpass")
    writeFileSync(askpass, askpassScript(channel), { mode: 0o700 })
    const made = await runOwnedCommand(scope, ["mkfifo", "-m", "600", channel.request, channel.reply])
    if (made.exitCode !== 0) throw new Error(`Setup could not make the pipes that carry SSH's questions. mkfifo said: ${made.stderr.trim()}`)
    // Open to read and to write, so the pipe never reads as ended between
    // one question and the next.
    requests = openSync(channel.request, constants.O_RDWR)
    stopped?.throwIfAborted()
    // Only SSH sets the kind of a question, so an inherited value never shows a secret.
    const { SSH_ASKPASS_PROMPT: _inherited, ...env } = { ...process.env, ...command.env }
    const words = command.stdin === undefined ? [...command.words.slice(0, -1), endedWithConnection(command.words.at(-1) ?? "")] : command.words
    child = await scope.spawnOwned(words, { env: { ...env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: "force" } })
  } catch (cause) {
    release()
    throw cause
  }
  const ended = new AbortController()
  const questions = Bun.file(requests).stream().getReader()
  let refusal: { readonly cause: unknown } | undefined
  void answerAskpass(questions, terminal, (answer) => answerQuestion(channel.reply, answer), ended.signal).catch(async (cause: unknown) => {
    refusal = { cause }
    await child.terminate()
  })
  // Read while SSH runs: the remote command shows the pairing link and then waits.
  const streams = Promise.all([readLines(child.stdout, terminal.output), readLines(child.stderr, terminal.say), (async () => {
    if (command.stdin === undefined || child.stdin === undefined) return
    try {
      await writeInput(child.stdin, command.stdin, child.exited)
      await child.stdin.end()
    } catch (cause) {
      // A failed SSH command can close its pipe before a large transfer drains.
      // Prefer its status, but never count an incomplete write as success.
      if (errnoCode(cause) === "EPIPE" && (await child.exited).code !== 0) return
      // The remote command waits for the rest of an input that failed here.
      await child.terminate()
      throw cause
    }
  })()])
  void streams.catch(() => {})
  const exited = (async () => {
    try {
      const exit = await child.exited
      if (refusal !== undefined) throw refusal.cause
      await streams
      return exit.code
    } finally {
      // An open question ends with the run, and nothing here waits for its answer.
      ended.abort()
      await questions.cancel()
      release()
    }
  })()
  // A caller reads a refusal from `exited` while it waits for the run, and
  // `end` absorbs it after that.
  void exited.catch(() => {})
  return {
    exited,
    async end() {
      await child.terminate()
      await exited.catch(() => {})
    },
  }
}

/** `command` for the machine's login shell, ended there once the connection
 *  closes. SSH tells a remote command of that only through its input and
 *  output, so one that uses neither, such as a sign-in that waits for a
 *  browser, would run on. SSH's input stays open here for the whole run, and
 *  its end on the machine ends the command, with the processes it started
 *  where `setsid` can group them. A command with an input of its own reads
 *  that end itself. */
function endedWithConnection(command: string): string {
  return `sh -c ${shellQuoted([
    "exec 3<&0",
    `$(command -v setsid) sh -c ${shellQuoted(command)} </dev/null 3<&- &`,
    "command=$!",
    `(while read -r _; do :; done; kill -- "-$command" || kill "$command") <&3 >/dev/null 2>&1 &`,
    "watch=$!",
    "exec 3<&-",
    `wait "$command"`,
    "status=$?",
    `kill "$watch" 2>/dev/null`,
    `exit "$status"`,
  ].join("\n"))}`
}

/** Writes `input` and waits for the pipe to take each part. An input in
 *  parts can wait for an answer that never comes once SSH has `exited`, so
 *  that ends it. One race covers all parts: a race for each part would keep
 *  every part in memory until SSH ends. */
async function writeInput(pipe: Pick<Bun.FileSink, "write" | "flush">, input: SshInput, exited: Promise<unknown>): Promise<void> {
  if (Redacted.isRedacted(input)) {
    pipe.write(Redacted.value(input))
    return
  }
  const pour = async (): Promise<void> => {
    for await (const part of input) {
      pipe.write(Redacted.value(part))
      await pipe.flush()
    }
  }
  await Promise.race([pour(), exited])
}

/** The askpass program. SSH runs it with the question as its argument, sets
 *  `SSH_ASKPASS_PROMPT` to `confirm` for a question that asks permission,
 *  such as the use of an agent's key, and to `none` for a notice that SSH
 *  ends itself, and reads the answer from its output; a failed status
 *  cancels the question. SSH marks no other question, its question to trust
 *  a host included. A request is the kind, a line feed, and the question,
 *  ended by a NUL byte, which no argument can hold. */
function askpassScript(channel: AskpassChannel): string {
  return [
    "#!/bin/sh",
    `kind=\${SSH_ASKPASS_PROMPT-}`,
    `printf '%s\\n%s\\0' "$kind" "$1" > ${shellQuoted(channel.request)} || exit 1`,
    `[ "$kind" = none ] && exit 0`,
    `IFS= read -r reply < ${shellQuoted(channel.reply)} || exit 1`,
    `printf '%s\\n' "$reply"`,
    "",
  ].join("\n")
}

/** Reads the askpass program's requests until `requests` ends, and answers
 *  each in turn, as SSH asks one question at a time: a notice goes to `say`,
 *  and a question to `ask`, its answer shown only when SSH marks the question
 *  as asking permission and hidden otherwise, whatever its text says, and
 *  the answer to `reply`. Rejects with the rejection of `ask`, unless
 *  `signal` aborted the question. */
export async function answerAskpass(requests: ReadableStreamDefaultReader<Uint8Array>, terminal: SshTerminal, reply: (answer: Redacted.Redacted<string>) => Promise<void>, signal: AbortSignal): Promise<void> {
  const decoder = new TextDecoder()
  let buffered = ""
  for (;;) {
    const { value, done } = await requests.read()
    if (done) return
    buffered += decoder.decode(value, { stream: true })
    for (let end = buffered.indexOf("\0"); end !== -1; end = buffered.indexOf("\0")) {
      const request = buffered.slice(0, end)
      buffered = buffered.slice(end + 1)
      const newline = request.indexOf("\n")
      const kind = request.slice(0, newline)
      const question = request.slice(newline + 1)
      if (kind === "none") {
        for (const line of question.split("\n")) if (line.trim() !== "") terminal.say(line)
        continue
      }
      let answer: string
      try {
        answer = await terminal.ask(question, kind !== "confirm", signal)
      } catch (cause) {
        if (signal.aborted) return
        throw cause
      }
      await reply(Redacted.make(answer))
    }
  }
}

async function readLines(stream: ReadableStream<Uint8Array> | undefined, line: (text: string) => void): Promise<void> {
  if (stream === undefined) return
  const decoder = new TextDecoder()
  let buffered = ""
  const each = (text: string): void => {
    if (text.trim() !== "") line(text.replace(/\r$/, ""))
  }
  for await (const chunk of stream) {
    buffered += decoder.decode(chunk, { stream: true })
    const lines = buffered.split("\n")
    buffered = lines.pop() ?? ""
    for (const text of lines) each(text)
  }
  each(buffered)
}

/** Writes the answer into the reply pipe. The open does not block, and it
 *  succeeds only while the askpass program has the pipe open to read, so an
 *  answer never waits in the pipe for a later question, and an askpass that
 *  has ended leaves nothing waiting here. */
async function answerQuestion(pipe: string, answer: Redacted.Redacted<string>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const descriptor = openSync(pipe, constants.O_WRONLY | constants.O_NONBLOCK)
      try {
        writeSync(descriptor, `${Redacted.value(answer)}\n`)
      } finally {
        closeSync(descriptor)
      }
      return
    } catch (cause) {
      // The askpass program opens the reply pipe a moment after it asks.
      if (errnoCode(cause) !== "ENXIO" || attempt === ANSWER_OPEN_ATTEMPTS) return
      await Bun.sleep(ANSWER_OPEN_RETRY_MS)
    }
  }
}

/** `text` as one single-quoted word of a POSIX shell. */
export function shellQuoted(text: string): string {
  return `'${text.replaceAll("'", `'\\''`)}'`
}
