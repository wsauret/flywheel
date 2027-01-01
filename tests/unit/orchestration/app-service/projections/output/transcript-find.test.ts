import { describe, expect, it, jest } from "bun:test"
import { Schema } from "effect"
import { INITIALIZING_DESCRIPTION, type AgentGroupBlock, type AnyBlock } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { countFindMatches, findInTranscript } from "../../../../../../src/orchestration/app-service/projections/output/transcript-find.js"
import { indexOutputBlocks } from "../../../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import { createTranscriptFind, type FindPage } from "../../../../../../src/protocol/client/chat/transcript-find.js"
import { TranscriptFindRequestSchema, TranscriptFindResultSchema } from "../../../../../../src/protocol/transcript/transcript-protocol-schemas.js"
import type { TranscriptFindRequest } from "../../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { brokenReadingRule, type DrivenReading, type ReadingRuntime, type Scope } from "../../../../../helpers/reading-orders.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"

const text = (id: string, content: string): AnyBlock => ({ kind: "text", id, content, timestamp: 1 })
const user = (id: string, content: string, pending = false): AnyBlock => ({ kind: "userMessage", id, content, timestamp: 1, pending, injected: false })
const thinking = (id: string, content: string): AnyBlock => ({ kind: "thinking", id, content, status: "completed", timestamp: 1 })
const tool = (id: string, content: string): AnyBlock => ({ kind: "tool", id, name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "ls" }, status: "completed", content, timestamp: 1 })
const card = (id: string, childContent: string): AgentGroupBlock => ({
  kind: "agentGroup", containerKind: "subagent", id, toolUseId: id, label: "Reviewer", description: "check the plan", status: "completed", timestamp: 1, totalToolCount: 1,
  children: [{ kind: "tool", id: `${id}-child`, name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "" }, status: "completed", content: childContent, timestamp: 1 }],
})

// The find thread runs `countFindMatches`; the test runs it on its own thread.
const find = (blocks: readonly AnyBlock[], request: Partial<TranscriptFindRequest> & Pick<TranscriptFindRequest, "pattern">) =>
  findInTranscript(indexOutputBlocks(blocks), { regex: false, matchCase: false, includeThinking: true, fromBlockIndex: 0, ...request }, async (job) => countFindMatches(job))

/** The reader of the find bars. A choice is a pattern, and each new lane reports changed output, as a transcript does. */
function findReader({ client, read }: ReadingRuntime): DrivenReading {
  let chosen: Scope = "A"
  let page: FindPage | undefined
  let failure: unknown
  const reader = createTranscriptFind({
    query: ({ request }) => read(request.pattern === "A" ? "A" : "B", (answer) => ({ matches: [{ blockId: answer.text, blockIndex: 0, occurrence: 0 }], more: false, openFromBlockIndex: 0, blockCount: 1 })),
    publish: (next) => { page = next; failure = undefined },
    fail: (cause) => { failure = cause },
  })
  client.onLane(reader.outputChanged)
  const ask = () => reader.reset({ sessionId: "s", request: { pattern: chosen, regex: false, matchCase: false, includeThinking: true } })
  return {
    choose(scope) { chosen = scope; ask() },
    retry: ask,
    shown: () => ({ content: page?.matches[0] && { text: page.matches[0].blockId, current: !page.earlier }, failure }),
    dispose: () => reader.reset(),
  }
}

describe("createTranscriptFind", () => {
  it("keeps the rules of a reading in every short order of events", async () => {
    expect(await brokenReadingRule(findReader)).toBeUndefined()
  })
})

describe("findInTranscript", () => {
  it("lists every occurrence in document order with its ordinal in the block, including a tool body a client sees truncated", async () => {
    const result = await find([user("u1", "Find the Needle"), text("a1", "needle and needle"), tool("t1", `${"line\n".repeat(500)}needle`)], { pattern: "needle" })
    expect(result.matches).toEqual([
      { blockId: "userMessage:u1", blockIndex: 0, occurrence: 0 },
      { blockId: "text:a1", blockIndex: 1, occurrence: 0 },
      { blockId: "text:a1", blockIndex: 1, occurrence: 1 },
      { blockId: "tool:t1", blockIndex: 2, occurrence: 0 },
    ])
    expect(result).toMatchObject({ more: false, openFromBlockIndex: 2, blockCount: 3 })
  })

  it("finds the image of a tool result by the name that its row's body leaves out", async () => {
    const shot: AnyBlock = { kind: "tool", id: "s1", name: "capture", action: "shell_exec", presentation: { name: "Capture", detail: "" }, status: "completed", imageCount: 1, imageText: "[image: art/boat.png]", timestamp: 1 }
    expect((await find([shot], { pattern: "boat.png" })).matches).toEqual([{ blockId: "tool:s1", blockIndex: 0, occurrence: 0 }])
  })

  it("matches case only when asked and reads a regular expression", async () => {
    const blocks = [text("a1", "Needle needle NEEDLE"), text("a2", "error: 42, error: 7")]
    expect((await find(blocks, { pattern: "Needle", matchCase: true })).matches).toHaveLength(1)
    const errors = await find(blocks, { pattern: "error: \\d+", regex: true, includeContext: true })
    // The RPC must carry the result as JSON before the client can decode it.
    expect(Schema.is(Schema.Json)(errors)).toBe(true)
    expect(errors.matches).toEqual([
      { blockId: "text:a2", blockIndex: 1, occurrence: 0, context: { offset: 0, before: "", match: "error: 42", after: ", error: 7" } },
      { blockId: "text:a2", blockIndex: 1, occurrence: 1, context: { offset: 11, before: "error: 42, ", match: "error: 7", after: "" } },
    ])
    expect((await find(blocks, { pattern: "error: \\d+" })).matches).toEqual([])
    await expect(find(blocks, { pattern: "(", regex: true })).rejects.toThrow("not a valid regular expression")
  })

  it("skips hidden thinking, queued messages, and the operations of an agent card", async () => {
    const blocks = [thinking("th1", "needle"), card("c1", "needle"), user("u2", "needle", true)]
    expect((await find(blocks, { pattern: "needle", includeThinking: false })).matches).toEqual([])
    expect((await find(blocks, { pattern: "needle" })).matches.map((match) => match.blockId)).toEqual(["thinking:th1"])
    expect((await find(blocks, { pattern: "plan" })).matches.map((match) => match.blockId)).toEqual(["tool:c1"])
  })

  it("finds a subagent by the goal that its line shows, and by its persona while no goal is stated", async () => {
    const shown = async (description: string, pattern: string) => (await find([{ ...card("c1", ""), description }], { pattern })).matches.length
    expect(await shown("Check **API** calls in `src`", "Check API calls in src")).toBe(1)
    expect(await shown("Check **API** calls", "Reviewer")).toBe(0)
    expect(await shown(INITIALIZING_DESCRIPTION, "Reviewer")).toBe(1)
    expect(await shown(INITIALIZING_DESCRIPTION, INITIALIZING_DESCRIPTION)).toBe(0)
  })

  it("matches and excerpts the same masked thinking even when a credential crosses the excerpt edge", async () => {
    const credential = `sk-${"a".repeat(50)}`
    const blocks = [thinking("th", `start ${credential} end`)]
    const result = await find(blocks, { pattern: "start|end", regex: true, includeContext: true })
    expect(result.matches.map(hit => hit.context)).toEqual([
      { offset: 0, before: "", match: "start", after: " [redacted secret] end" },
      { offset: 24, before: "start [redacted secret] ", match: "end", after: "" },
    ])
    expect((await find(blocks, { pattern: credential })).matches).toEqual([])
  })

  // PI-INTERACTION-149
  it("never finds a script by its title, code or result", async () => {
    const script = (background: boolean, endedAt?: number): AnyBlock => ({
      kind: "tool", id: "code-1", name: "code", action: "shell_exec", presentation: { name: "Code", detail: "const rows = 1" }, status: "completed", timestamp: 1,
      invocationBody: { content: "const rows = 1\nsecond line", filetype: "typescript" }, content: "a logged result", ...(background ? { background } : {}), ...(endedAt === undefined ? {} : { endedAt }),
    })
    const hits = async (block: AnyBlock, pattern: string) => (await find([block], { pattern })).matches.length
    for (const block of [script(false), script(true), script(true, 2)]) {
      expect(await Promise.all(["Code", "const rows", "second line", "logged result"].map(pattern => hits(block, pattern)))).toEqual([0, 0, 0, 0])
    }
    // Each new row of a running script moves the later matches, so a client asks again from the script on.
    const after = [text("a1", "needle"), text("a2", "end")]
    expect((await find([script(true), ...after], { pattern: "needle" })).openFromBlockIndex).toBe(0)
    expect((await find([script(true, 2), ...after], { pattern: "needle" })).openFromBlockIndex).toBe(2)
  })

  // PI-INTERACTION-179: a closed watch row is found by the label it shows, and by its hidden lines, each once.
  it("finds a watch row by its label and its lines", async () => {
    const watch = { processId: "bash-bg-1", description: "bun test --watch", summary: "Watch parser CI" }
    const blocks: AnyBlock[] = [
      { kind: "system", id: "watch:bash-bg-1:42", message: "check a passed\ncheck b passed", timestamp: 1, watch: { ...watch, kind: "event" } },
      { kind: "system", id: "watch:bash-bg-1:end", message: "The watched command exited with code 0 after 2m.", timestamp: 1, watch: { ...watch, kind: "end" } },
    ]
    expect((await find(blocks, { pattern: "Watch parser CI" })).matches).toHaveLength(2)
    expect((await find(blocks, { pattern: "2 new lines" })).matches).toHaveLength(1)
    expect((await find(blocks, { pattern: "check a passed" })).matches).toHaveLength(1)
    expect((await find(blocks, { pattern: "exited with code 0" })).matches).toHaveLength(1)
  })

  it("stops at the limit and says that more matches exist", async () => {
    const result = await find([text("a1", "x ".repeat(800)), text("a2", "x ".repeat(800))], { pattern: "x" })
    expect(result.matches).toHaveLength(1000)
    expect(result.more).toBe(true)
    expect(result.matches.at(-1)).toEqual({ blockId: "text:a2", blockIndex: 1, occurrence: 199 })
  })

  it.each([65, 513])("reads only the open part of a capped prefix across %i blocks and still notices a rewind", async size => {
    jest.useFakeTimers()
    const first = { kind: "tool", id: "first", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "" }, status: "streaming", content: "x".repeat(1001), timestamp: 1 } as const
    const blocks = [first, ...Array.from({ length: size - 1 }, (_, i) => text(String(i), ""))]
    let sequence = countStateRequests(indexOutputBlocks(blocks))
    const requests: number[] = []
    let next = Promise.withResolvers<FindPage>()
    const reader = createTranscriptFind({
      query: async ({ request }) => {
        requests.push(request.fromBlockIndex)
        const result = await findInTranscript(sequence.reader, Schema.decodeUnknownSync(TranscriptFindRequestSchema)(request), async job => countFindMatches(job))
        return Schema.decodeUnknownSync(TranscriptFindResultSchema)(result)
      },
      publish: page => { if (page) next.resolve(page) },
      fail: error => next.reject(error),
    })
    const settle = async () => {
      jest.advanceTimersByTime(600)
      const page = await next.promise
      next = Promise.withResolvers<FindPage>()
      return page
    }
    try {
      reader.reset({ sessionId: "s", request: { pattern: "x", regex: false, matchCase: false, includeThinking: true } })
      expect((await settle()).more).toBe(true)
      sequence = countStateRequests(indexOutputBlocks([tool(first.id, first.content), ...blocks.slice(1)]))
      reader.outputChanged()
      expect((await settle()).more).toBe(true)
      expect(sequence.take()).toHaveLength(1)
      for (let i = 0; i < 2; i++) {
        reader.outputChanged()
        const page = await settle()
        expect(sequence.take()).toHaveLength(0)
        expect(page.more).toBe(true)
        expect(page.matches).toHaveLength(1000)
      }
      expect(requests).toHaveLength(4)
      sequence = countStateRequests(indexOutputBlocks([first, text("later", "x")]))
      reader.outputChanged()
      expect((await settle()).more).toBe(true)
      sequence = countStateRequests(indexOutputBlocks([tool(first.id, ""), text("later", "x")]))
      reader.outputChanged()
      expect((await settle()).matches).toEqual([{ blockId: "text:later", blockIndex: 1, occurrence: 0 }])
      sequence = countStateRequests(indexOutputBlocks([text("new", "x")]))
      reader.outputChanged()
      expect((await settle()).matches).toEqual([{ blockId: "text:new", blockIndex: 0, occurrence: 0 }])
    } finally { reader.reset(); jest.useRealTimers() }
  })

  it("refuses a find while four others still count, and takes finds again once they answer", async () => {
    const held = Promise.withResolvers<readonly number[]>()
    const request = { pattern: "needle", regex: true, matchCase: false, includeThinking: true, fromBlockIndex: 0 }
    const slow = Array.from({ length: 4 }, () => findInTranscript(indexOutputBlocks([text("a1", "needle")]), request, () => held.promise))
    await expect(find([text("a1", "needle")], { pattern: "needle" })).rejects.toThrow("Too many finds are running")
    held.resolve([1])
    await Promise.all(slow)
    expect((await find([text("a1", "needle")], { pattern: "needle" })).matches).toHaveLength(1)
  })

  it("finds from a block on and names the first block that can still change", async () => {
    const running: AnyBlock = { kind: "tool", id: "t2", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "make" }, status: "pending", content: "needle", timestamp: 1 }
    const blocks = [user("u1", "needle"), text("a1", "needle"), running, text("a2", "needle"), text("a3", "done")]
    const result = await find(blocks, { pattern: "needle", fromBlockIndex: 1 })
    expect(result.matches.map((match) => match.blockIndex)).toEqual([1, 2, 3])
    expect(result.openFromBlockIndex).toBe(2)
    // With every block settled, only the last block can still grow.
    expect((await find(blocks.filter((block) => block !== running), { pattern: "needle", fromBlockIndex: 3 })).openFromBlockIndex).toBe(3)
  })
})
