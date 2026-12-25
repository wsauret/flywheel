import { describe, expect, it } from "bun:test"
import { answerToCopy, type AnswerCopy, type AnswerSource } from "../../../../../src/protocol/client/chat/answer-copy.js"
import type { FrontendOutputBlock } from "../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity.js"
import { runtimeQuery } from "../../../../helpers/runtime-dispatch.js"

const text = (id: string, content: string): FrontendOutputBlock => ({ kind: "text", id, content, timestamp: 1 })
const person = (id: string, fields: { readonly pending?: boolean } = {}): FrontendOutputBlock => ({ kind: "userMessage", id, content: "words", timestamp: 1, pending: false, injected: false, ...fields })
const tool = (id: string, fields: { readonly personShell?: { readonly shell: "Bash" } } = {}): FrontendOutputBlock => ({
  kind: "tool", id, name: "bash", presentation: { name: "Bash", detail: "ls" }, action: "shell_exec", timestamp: 1, status: "completed", ...fields,
})
const thinking: FrontendOutputBlock = { kind: "thinking", id: "thought", content: "", status: "completed", timestamp: 1 }

/** A runtime that serves `history` in pages, as `outputRange` does: a page
 *  before a block ends with that block, and holds at least one other. */
function runtime(history: readonly FrontendOutputBlock[], pageSize = 2) {
  const anchors: string[] = []
  const query = runtimeQuery({ outputRange: async ({ request: { anchor } }) => {
    anchors.push(anchor.kind)
    const end = anchor.kind === "beforeBlock" ? history.findIndex((block) => blockIdentity(block) === anchor.blockId) + 1 : history.length
    const start = Math.max(0, end - pageSize)
    return {
      kind: "ok", consistencyToken: "token", anchor, blocks: history.slice(start, end), streamingToolText: {}, streamingOutputChars: 0,
      window: { startBlockIndex: start, endBlockIndex: end - 1, hasBefore: start > 0, hasAfter: end < history.length, contentBytes: 0 },
    }
  } })
  return { anchors, client: { query } }
}

function copyOf(blocks: readonly FrontendOutputBlock[], argument?: string, source: Partial<AnswerSource> = {}): AnswerCopy | Promise<AnswerCopy> {
  return answerToCopy({ sessionId: "chat", held: { blocks, hasBefore: false, hasAfter: false }, running: false, client: runtime([]).client, ...source }, argument)
}

const THREE = "Intro\n\n```ts\nconst a = 1\n\nconst b = 2\n```\n\n1. Step\n\n   ```sh\n   bun test\n   ```\n\n````md\nOuter\n```js\ninner()\n```\n````\n"

describe("the text that the copy command takes", () => {
  it("is the source of the answer, with the way to one of its code blocks", () => {
    expect(copyOf([person("p"), text("a", "Plain **words**")])).toEqual({ kind: "copy", text: "Plain **words**", subject: "answer" })
    expect(copyOf([text("a", "Run\n\n```sh\nls\n```")])).toEqual({ kind: "copy", text: "Run\n\n```sh\nls\n```", subject: "answer", hint: "Use /copy 1 for its code block" })
    expect(copyOf([text("a", THREE)])).toEqual({ kind: "copy", text: THREE, subject: "answer", hint: "Use /copy 1 to /copy 3 for one code block" })
  })

  it("is one code block without its fence, counted from the top", () => {
    expect(copyOf([text("a", THREE)], "1")).toEqual({ kind: "copy", text: "const a = 1\n\nconst b = 2", subject: "code block" })
    expect(copyOf([text("a", THREE)], " 2 ")).toEqual({ kind: "copy", text: "bun test", subject: "code block" })
    expect(copyOf([text("a", THREE)], "3")).toEqual({ kind: "copy", text: "Outer\n```js\ninner()\n```", subject: "code block" })
  })

  it("is nothing for a number that the answer does not have, and the notice names those it has", () => {
    for (const argument of ["0", "4", "-1", "1.5", "two"]) expect(copyOf([text("a", THREE)], argument)).toEqual({ kind: "refused", notice: "The last answer has code blocks 1 to 3" })
    expect(copyOf([text("a", "```\nx\n```")], "2")).toEqual({ kind: "refused", notice: "The last answer has only code block 1" })
    expect(copyOf([text("a", "Plain")], "1")).toEqual({ kind: "refused", notice: "The last answer has no code block" })
  })

  it("is nothing without a chat or an answer", () => {
    const none = { kind: "refused", notice: "There is no answer to copy yet" } as const
    expect(copyOf([], undefined, { sessionId: undefined, held: undefined })).toEqual(none)
    expect(copyOf([person("p"), tool("t")], "2")).toEqual(none)
  })
})

describe("the last answer", () => {
  it("is the last text once the agent stopped, also when a call or a queued message follows it", () => {
    expect(copyOf([text("old", "Old"), person("p"), text("a", "Asked"), tool("t"), person("q", { pending: true })])).toMatchObject({ text: "Asked" })
  })

  it("leaves out the progress messages and the unfinished text of a running turn", () => {
    const running = [text("a", "Answer"), person("p"), text("progress", "Looking"), thinking, tool("t"), text("live", "Hal")]
    expect(copyOf(running, undefined, { running: true })).toMatchObject({ text: "Answer" })
    // A person's own command after the answer is not the agent's work.
    expect(copyOf([text("a", "Answer"), tool("ls", { personShell: { shell: "Bash" } }), tool("t")], undefined, { running: true })).toMatchObject({ text: "Answer" })
    expect(copyOf([person("p"), text("live", "Hal")], undefined, { running: true })).toEqual({ kind: "refused", notice: "There is no answer to copy yet" })
  })

  it("is read from the runtime when the client does not hold it", async () => {
    const history = [person("p0"), text("long", THREE), person("p1"), text("progress", "Looking"), tool("t1"), tool("t2"), tool("t3")]
    for (const held of [undefined, { blocks: history.slice(5), hasBefore: true, hasAfter: false }, { blocks: history.slice(0, 2), hasBefore: false, hasAfter: true }]) {
      const { client, anchors } = runtime(history)
      expect(await copyOf([], "2", { held, running: true, client })).toEqual({ kind: "copy", text: "bun test", subject: "code block" })
      expect(anchors[0]).toBe("tail")
    }
    expect(await copyOf([], undefined, { held: undefined, client: runtime([person("p"), tool("t1"), tool("t2")]).client })).toEqual({ kind: "refused", notice: "There is no answer to copy yet" })
  })

  it("says so when the runtime cannot serve it", async () => {
    const failed = { kind: "refused", notice: "Could not read the last answer. Try again" } as const
    const client = { query: runtimeQuery({ outputRange: async () => { throw new Error("offline") } }) }
    expect(await copyOf([], undefined, { held: undefined, client })).toEqual(failed)
  })
})
