import { describe, expect, it } from "bun:test"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, type EventStoreAppend } from "../../../../src/infra/substrate/store/event-store-types.js"
import type { ConversationMessage } from "../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { FIXTURE_EXECUTION_CWD } from "../../../helpers/directories.js"
import { OutputProjector } from "../../../../src/infra/substrate/output/projector/output-projector.js"
import { checkpointFinalizedToolResult } from "../../../../src/orchestration/agent-runtime/loop/tool-calls/finalized-tool-result-checkpoint.js"
import { createSessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { createTranscriptProjectionCache } from "../../../../src/orchestration/app-service/projections/output/transcript-projection-cache.js"
import { readDisplaySeed } from "../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import { factsRead } from "../../../helpers/state-requests.js"
import { openExistingTree, withDerivedChatHistory } from "./_derived-chat-history.js"

describe("images of tool results in reopened and live history", () => {
  // PI-INTERACTION-223, ARCH-PROTOCOL-059
  it("states the images of direct and script calls in a reopened range and reads the saved bytes by row", async () => {
    await withDerivedChatHistory(scriptHistory([{ data: "Zmlyc3Q=", source: "home.png" }, { data: "c2Vjb25k" }]), async (projection, store) => {
      appendScriptCalls(store, ["page\n[image image/png]", "[image image/png]\nnotes", "[image image/png]"], ["code-1#1", "code-1#3"])
      const range = await projection.outputRange("session-1", { anchor: { kind: "tail" }, maxBlocks: 10, maxBytes: 1024 * 1024 })
      if (range.kind !== "ok") throw new Error("expected hydrated range")
      expect(range.blocks.map((block) => block.kind === "tool" ? [block.id, block.imageCount, block.imageText, block.contentOmittedLines] : block.kind)).toEqual([
        ["read-1", 1, "[image: shot.png]", 1], ["code-1", 2, "[image: home.png]\n[image: image/png]", undefined],
        ["code-1#1", 1, "[image: home.png]", 1], ["code-1#2", undefined, undefined, 2], ["code-1#3", 1, "[image: image/png]", undefined],
      ])
      expect(JSON.stringify(range)).not.toMatch(/aGk=|Zmlyc3Q=|c2Vjb25k/)
      const body = (id: string) => projection.outputBlockBody("session-1", { blockId: `tool:${id}` })
      expect(await body("read-1")).toEqual({ blockId: "tool:read-1", content: "(1x1)", images: [{ mediaType: "image/png", data: "aGk=" }] })
      expect(await body("code-1#1")).toMatchObject({ content: "page", images: [{ mediaType: "image/png", data: "Zmlyc3Q=" }] })
      // The file that this call read holds the text of an image line, and the call made no picture.
      expect(await body("code-1#2")).toEqual({ blockId: "tool:code-1#2", content: "[image image/png]\nnotes" })
      expect((await body("code-1#3")).images).toEqual([{ mediaType: "image/png", data: "c2Vjb25k" }])
    })
  })

  it("shows no picture on a script's calls when a result stored by an earlier build names no producer", async () => {
    await withDerivedChatHistory(scriptHistory([{ data: "Zmlyc3Q=" }]), async (projection, store) => {
      appendScriptCalls(store, ["[image image/png]"], undefined)
      const range = await projection.outputRange("session-1", { anchor: { kind: "tail" }, maxBlocks: 1, maxBytes: 1024 * 1024 })
      if (range.kind !== "ok" || range.blocks[0]?.kind !== "tool") throw new Error("expected the script's call")
      expect(range.blocks[0].id).toBe("code-1#1")
      expect(range.blocks[0].imageCount).toBeUndefined()
      expect(await projection.outputBlockBody("session-1", { blockId: "tool:code-1#1" })).toEqual({ blockId: "tool:code-1#1", content: "[image image/png]" })
    })
  })

  it("reads one call of a script, and its picture, with the same facts for 1 and 50 calls", async () => {
    const factsFor = async (calls: number) => {
      let facts = { row: 0, body: 0 }
      await withDerivedChatHistory(scriptHistory(Array.from({ length: calls }, (_, index) => ({ data: `picture-${index}` }))), async (projection, store, requests) => {
        appendScriptCalls(store, Array.from({ length: calls }, () => "[image image/png]"), Array.from({ length: calls }, (_, index) => `code-1#${index + 1}`))
        // The first read folds the history once.
        await projection.outputWindow("session-1", { anchor: { kind: "atIndex", blockIndex: 0 }, maxBlocks: 1, maxBytes: 1024 * 1024 })
        requests.take()
        const range = await projection.outputRange("session-1", { anchor: { kind: "tail" }, maxBlocks: 1, maxBytes: 1024 * 1024 })
        const row = factsRead(requests.take())
        expect(range.kind === "ok" && range.blocks).toMatchObject([{ id: `code-1#${calls}`, imageCount: 1 }])
        expect((await projection.outputBlockBody("session-1", { blockId: `tool:code-1#${calls}` })).images).toEqual([{ mediaType: "image/png", data: `picture-${calls - 1}` }])
        facts = { row, body: factsRead(requests.take()) }
      })
      return facts
    }
    const one = await factsFor(1)
    expect(one.row).toBeGreaterThan(0)
    expect(await factsFor(50)).toEqual(one)
  })

  it("reopens a tool result with an image without a source", async () => {
    await withDerivedChatHistory([
      { kind: "assistant", content: [{ type: "tool_use", id: "read-1", name: "read", input: { path: "shot.png" } }] },
      { kind: "toolResult", toolUseId: "read-1", content: [{ type: "image", mediaType: "image/png", data: "aGk=" }, { type: "text", text: "(1x1)" }] },
    ], async (projection) => {
      const range = await projection.outputRange("session-1", { anchor: { kind: "tail" }, maxBlocks: 1, maxBytes: 1024 * 1024 })
      expect(range.kind === "ok" && range.blocks).toMatchObject([{ id: "read-1", imageCount: 1, imageText: "[image: image/png]" }])
      expect((await projection.outputBlockBody("session-1", { blockId: "tool:read-1" })).images).toEqual([{ mediaType: "image/png", data: "aGk=" }])
    })
  })

  it("holds no image bytes in live rows or a reopened tail, and reads them from the stored result before and after its commit", async () => {
    const [call, readResult, scriptResult] = scriptHistory([{ data: "Zmlyc3Q=" }])
    if (!call || readResult?.kind !== "toolResult" || scriptResult?.kind !== "toolResult") throw new Error("expected a call and its results")
    const projector = new OutputProjector({ executionCwd: FIXTURE_EXECUTION_CWD })
    for (const [toolUseId, name] of [["read-1", "read"], ["code-1", "code"], ["code-1#1", "capture"]] as const) {
      projector.apply({ type: "tool-input-complete", toolUseId, name, input: {}, timestamp: 1, ...(toolUseId.includes("#") ? { parentToolUseId: "code-1", nestedInCode: true } : {}) })
    }
    projector.apply({ type: "tool-result", toolUseId: "code-1#1", parentToolUseId: "code-1", outcome: "ok", content: [{ type: "text", text: "[image image/png]" }], timestamp: 2 })
    projector.apply({ type: "tool-result", toolUseId: "read-1", outcome: "ok", content: readResult.content, timestamp: 2 })
    projector.apply({ type: "tool-result", toolUseId: "code-1", outcome: "ok", content: scriptResult.content, details: { imageCalls: ["code-1#1"] }, timestamp: 2 })
    expect(JSON.stringify(projector.getBlocks())).not.toMatch(/aGk=|Zmlyc3Q=/)
    await withDerivedChatHistory([call], async (projection, store) => {
      const pictures = async () => Promise.all(["read-1", "code-1#1"].map(async (id) => (await projection.outputBlockBody("session-1", { blockId: `tool:${id}` })).images?.map(({ data }) => data)))
      const writer = createSessionFactWriter({ sessionId: "session-1", writer: asAsyncEventWriter(store) })
      const settled = { conversationId: "conv-1", budgetExempt: false, turnBudgetChars: 1000, outcome: "ok" as const }
      const cells = [
        await checkpointFinalizedToolResult(writer, { ...settled, toolUseId: "read-1", toolName: "read", registrationOrdinal: 0, content: readResult.content }),
        await checkpointFinalizedToolResult(writer, { ...settled, toolUseId: "code-1", toolName: "code", registrationOrdinal: 1, content: scriptResult.content, details: { imageCalls: ["code-1#1"] } }),
      ]
      expect(await pictures()).toEqual([["aGk="], ["Zmlyc3Q="]])
      const tree = await openExistingTree({ conversationId: "conv-1", sessionId: "session-1", store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
      await tree.appendMessages([readResult, scriptResult])
      tree.dispose()
      for (const cell of cells) if (cell) await asAsyncEventWriter(store).dropInFlight("session-1", "finalized-tool-result", cell.key)
      appendScriptCalls(store, ["[image image/png]"], ["code-1#1"])
      expect(await pictures()).toEqual([["aGk="], ["Zmlyc3Q="]])
      const reader = asAsyncEventReadSurface(store)
      const cache = createTranscriptProjectionCache({ reader, projectionReader: reader, sessionStore: { get: () => undefined }, projectRoot: FIXTURE_EXECUTION_CWD })
      try {
        const { tail } = await readDisplaySeed(await cache.read("session-1", "conv-1", FIXTURE_EXECUTION_CWD))
        expect(tail.map((block) => block.kind === "tool" && block.imageCount)).toEqual([1, 1, 1])
        expect(JSON.stringify(tail)).not.toMatch(/aGk=|Zmlyc3Q=/)
      } finally { await cache.dispose() }
    }, () => projector.getBlocks())
  })
})

describe("the order of a script's calls", () => {
  // ARCH-PROTOCOL-054
  it.each([
    ["after its row", ["text", "code-1", "code-1#1", "read-1", "code-1#2"]],
    ["before its row", ["code-1#1", "text", "code-1", "read-1", "code-1#2"]],
    ["before its row, all of them", ["code-1#1", "code-1#2", "text", "code-1", "read-1"]],
  ] as const)("is the stored one when a live call arrives %s", async (_when, arrivals) => {
    const projector = new OutputProjector({ executionCwd: FIXTURE_EXECUTION_CWD, onChange: () => {} })
    for (const id of arrivals) {
      if (id === "text") projector.apply({ type: "push-text", text: "Both run.", timestamp: 1, blockKey: "reply" })
      else projector.apply({ type: "tool-input-complete", toolUseId: id, name: id === "code-1" ? "code" : id === "read-1" ? "read" : "capture", input: {}, timestamp: 1, ...(id.includes("#") ? { parentToolUseId: "code-1", nestedInCode: true } : {}) })
    }
    const order = (blocks: readonly { readonly kind: string; readonly id?: string }[]) => blocks.map((block) => block.kind === "tool" ? block.id : block.kind)
    await withDerivedChatHistory([
      { kind: "assistant", content: [{ type: "text", text: "Both run." }, { type: "tool_use", id: "code-1", name: "code", input: { code: "return 1" } }, { type: "tool_use", id: "read-1", name: "read", input: { path: "shot.png" } }] },
      { kind: "toolResult", toolUseId: "code-1", content: [{ type: "text", text: "done" }] },
      { kind: "toolResult", toolUseId: "read-1", content: [{ type: "text", text: "read" }] },
    ], async (projection, store) => {
      appendScriptCalls(store, ["one", "two"], undefined)
      const range = await projection.outputRange("session-1", { anchor: { kind: "tail" }, maxBlocks: 10, maxBytes: 1024 * 1024 })
      if (range.kind !== "ok") throw new Error("expected hydrated range")
      expect(order(range.blocks)).toEqual(["text", "code-1", "code-1#1", "code-1#2", "read-1"])
      expect(order(projector.getBlocks())).toEqual(order(range.blocks))
    })
  })
})

/** One read of an image, then a script whose result holds `images` as PNG parts. */
function scriptHistory(images: readonly { readonly data: string; readonly source?: string }[]): ConversationMessage[] {
  return [
    { kind: "assistant", content: [
      { type: "tool_use", id: "read-1", name: "read", input: { path: "shot.png" } },
      { type: "tool_use", id: "code-1", name: "code", input: { code: "return 1" } },
    ] },
    { kind: "toolResult", toolUseId: "read-1", content: [{ type: "text", text: "(1x1)" }, { type: "image", mediaType: "image/png", data: "aGk=", source: "shot.png" }] },
    { kind: "toolResult", toolUseId: "code-1", content: [{ type: "text", text: "done" }, ...images.map((image) => ({ type: "image" as const, mediaType: "image/png", ...image }))] },
  ]
}

/** The recorded calls of that script, one for each text, then its result, which can name the call that made each image. */
function appendScriptCalls(store: ReturnType<typeof createSqliteEventStore>, texts: readonly string[], imageCalls: readonly string[] | undefined): void {
  const append = (type: string, version: number, actor: "agent" | "flywheel", payload: EventStoreAppend["payload"], timestamp: number) =>
    store.append({ aggregateId: "session:session-1", sessionId: "session-1", type, version, actor, payload, timestamp })
  append("tool.input.completed", 2, "agent", {
    toolUseId: "code-1", providerCallId: "code-1", providerToolName: "code", modelRequestId: "request-1", toolName: "code", input: { code: "return 1" }, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
  }, 0)
  for (const [index, content] of texts.entries()) {
    const call = { toolUseId: `code-1#${index + 1}`, parentToolUseId: "code-1" }
    append("tool.input.completed", 2, "agent", {
      ...call, providerCallId: call.toolUseId, providerToolName: "capture", modelRequestId: "request-1", toolName: "capture", input: { page: "home" }, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
    }, index + 1)
    append("tool.result.recorded", 3, "flywheel", { ...call, outcome: "ok", content }, index + 1)
  }
  append("tool.result.recorded", 3, "flywheel", { toolUseId: "code-1", outcome: "ok", contentPreview: "done", ...(imageCalls ? { details: { imageCalls } } : {}) }, texts.length + 1)
}
