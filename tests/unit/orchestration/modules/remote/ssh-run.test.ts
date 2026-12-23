import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"
import { writeFileSync } from "node:fs"

import type { LauncherScope } from "../../../../../src/infra/process-supervisor.js"
import type { OwnedProcess, OwnedProcessExit } from "../../../../../src/infra/supervision/launch/owned-subprocess.js"
import { answerAskpass, runSsh, type SshTerminal } from "../../../../../src/orchestration/modules/remote/terminal/ssh-run.js"
import { refusingLauncher } from "../../../../helpers/launcher-fake.js"

/** The askpass channel of an SSH run (PI-REMOTE-037): requests that the
 *  askpass program writes to the request pipe, read here from memory. */

const encoder = new TextEncoder()

/** A reader over `chunks`, as the request pipe delivers them. */
function requests(...chunks: readonly string[]): ReadableStreamDefaultReader<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  }).getReader()
}

function terminal(answers: readonly string[]) {
  const said: string[] = []
  const asked: { readonly question: string; readonly secret: boolean }[] = []
  const replies: string[] = []
  const pending = [...answers]
  const io: SshTerminal = {
    output: () => {},
    say: (line) => { said.push(line) },
    ask: async (question, secret) => {
      asked.push({ question, secret })
      return pending.shift() ?? ""
    },
  }
  const reply = async (answer: Redacted.Redacted<string>): Promise<void> => { replies.push(Redacted.value(answer)) }
  return { io, said, asked, replies, reply }
}

describe("the askpass channel", () => {
  test("displays notices without answering, shows permission answers only, and sends each answer as typed", async () => {
    const run = terminal(["yes", "yes", " my passphrase "])
    const notice = "Confirm user presence for key ED25519-SK SHA256:abc"
    const permission = "Allow use of key /home/me/.ssh/id_ed25519?\nKey fingerprint SHA256:abc."
    // SSH marks no question about a host's key, and a server's question may
    // say anything, a yes or no included.
    const host = "The authenticity of host 'box (203.0.113.7)' can't be established.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? "
    const server = "Password (yes/no): "
    await answerAskpass(requests(`confirm\n${permission}\0`, `none\n${notice}\0\n${host}\0\n${server}`, "\0"), run.io, run.reply, new AbortController().signal)
    expect(run.said).toEqual([notice])
    expect(run.asked).toEqual([{ question: permission, secret: false }, { question: host, secret: true }, { question: server, secret: true }])
    expect(run.replies).toEqual(["yes", "yes", " my passphrase "])
  })

  test("rejects with the person's refusal, and ends without an answer once the run ended first", async () => {
    const refused = new Error("refused")
    const io: SshTerminal = { output: () => {}, say: () => {}, ask: async () => { throw refused } }
    await expect(answerAskpass(requests("\nPassword: \0"), io, async () => {}, new AbortController().signal)).rejects.toBe(refused)
    const ended = new AbortController()
    ended.abort()
    expect(await answerAskpass(requests("\nPassword: \0"), io, async () => {}, ended.signal)).toBeUndefined()
  })
})

/** A scope whose SSH takes its input and runs until it is ended, as a remote
 *  command that waits for more input does. */
function waitingSsh() {
  const taken: string[] = []
  const commands: (readonly string[])[] = []
  const exit = Promise.withResolvers<OwnedProcessExit>()
  const child = (overrides: Partial<OwnedProcess>): OwnedProcess => ({
    pid: 7, token: "owned:ssh", stdin: undefined, stdout: undefined, stderr: undefined,
    exited: Promise.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" }),
    terminate() { return this.exited },
    ...overrides,
  })
  const stdin: OwnedProcess["stdin"] = {
    write: (chunk) => taken.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)),
    flush: () => 0,
    end: () => 0,
    start: () => {},
    ref: () => {},
    unref: () => {},
  }
  const scope: LauncherScope = {
    ...refusingLauncher,
    async spawnOwned(command) {
      if (command[0] === "mkfifo") {
        // SSH asks nothing here, so an empty file stands for each pipe.
        for (const pipe of command.slice(-2)) writeFileSync(pipe, "")
        return child({})
      }
      commands.push(command)
      return child({
        stdin,
        exited: exit.promise,
        terminate() {
          exit.resolve({ code: null, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" })
          return exit.promise
        },
      })
    },
  }
  return { scope, taken, commands }
}

describe.skipIf(process.platform === "win32")("the input of an SSH run", () => {
  test("ends the run with the input's own error when a later part cannot be read", async () => {
    const ssh = waitingSsh()
    const unreadable = new Error("a part could not be read")
    async function* input() {
      yield Redacted.make(encoder.encode("part 1"))
      throw unreadable
    }
    const run = await runSsh(ssh.scope, { words: ["ssh", "box", "receive"], env: {}, stdin: input() }, terminal([]).io)
    await expect(run.exited).rejects.toBe(unreadable)
    expect(ssh.taken).toEqual(["part 1"])
  })
})

/** The last word of SSH's command as the machine's login shell runs it, with
 *  its input open for as long as the connection lasts. */
async function onMachine(command: string) {
  const ssh = waitingSsh()
  const run = await runSsh(ssh.scope, { words: ["ssh", "box", command], env: {} }, terminal([]).io)
  await run.end()
  return Bun.spawn(["sh", "-c", ssh.commands[0]?.at(-1) ?? ""], { windowsHide: true, stdin: "pipe", stdout: "pipe", stderr: "ignore" })
}

describe.skipIf(process.platform === "win32")("the remote command of an SSH run", () => {
  test("ends on the machine when the connection closes, although it never reads its input", async () => {
    const shell = await onMachine("echo $$; exec sleep 60")
    const { value } = await shell.stdout.getReader().read()
    const waiting = Number(new TextDecoder().decode(value))
    expect(process.kill(waiting, 0)).toBe(true)
    await shell.stdin.end()
    expect(await shell.exited).not.toBe(0)
    expect(() => process.kill(waiting, 0)).toThrow()
  })

  test("keeps the command's output and exit status", async () => {
    const shell = await onMachine("printf '%s' \"it's done\"; exit 3")
    expect(await new Response(shell.stdout).text()).toBe("it's done")
    expect(await shell.exited).toBe(3)
  })
})
