import { describe, expect, test } from "bun:test"
import { Redacted } from "effect"

import { answerAskpass, type SshTerminal } from "../../../../../src/orchestration/modules/remote/terminal/ssh-run.js"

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
  test("shows only the answer to a question SSH marks as asking permission, hides every other answer whatever the question says, and sends each answer as typed", async () => {
    const run = terminal(["yes", "yes", " my passphrase "])
    const permission = "Allow use of key /home/me/.ssh/id_ed25519?\nKey fingerprint SHA256:abc."
    // SSH marks no question about a host's key, and a server's question may
    // say anything, a yes or no included.
    const host = "The authenticity of host 'box (203.0.113.7)' can't be established.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? "
    const server = "Password (yes/no): "
    await answerAskpass(requests(`confirm\n${permission}\0`, `\n${host}\0\n${server}`, "\0"), run.io, run.reply, new AbortController().signal)
    expect(run.asked).toEqual([{ question: permission, secret: false }, { question: host, secret: true }, { question: server, secret: true }])
    expect(run.replies).toEqual(["yes", "yes", " my passphrase "])
  })

  test("shows a notice SSH ends itself, such as to touch a security key, and asks nothing for it", async () => {
    const run = terminal([])
    await answerAskpass(requests("none\nConfirm user presence for key ED25519-SK SHA256:abc\0"), run.io, run.reply, new AbortController().signal)
    expect(run.said).toEqual(["Confirm user presence for key ED25519-SK SHA256:abc"])
    expect(run.asked).toEqual([])
    expect(run.replies).toEqual([])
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
