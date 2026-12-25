import { describe, expect, it } from "bun:test"
import { asAsyncEventReadSurface, type EventStoreAppend, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { nestedFactProjectionEvents } from "../../../../src/infra/substrate/output/nested-fact-projection"
import { OutputProjector } from "../../../../src/infra/substrate/output/projector/output-projector"
import { foldTranscript } from "../../../../src/protocol/client/chat/transcript/transcript-model"
import { toolGroupSummaryParts } from "../../../../src/protocol/client/chat/transcript/tool-run-category"
import { projectFrontendOutputBlock, projectFrontendOutputBlocks } from "../../../../src/orchestration/app-service/projections/output/frontend-output-blocks"
import { launderToolError } from "../../../../src/infra/substrate/output/output-formatter"
import { blockIdentity } from "../../../../src/protocol/transcript/block-identity"
import { SessionTranscriptProjection } from "../../../../src/orchestration/session/conversation/transcript/transcript-projection"
import { hydrateDerivedOutputBlockBody, hydrateDerivedOutputRange } from "../../../../src/orchestration/app-service/projections/output/transcript-queries"
import { openExistingTree, transcriptFixture, transcriptStores } from "./_transcript-projection-fixtures"

let baseDir: string
let store: LocalSqliteEventStore
const { createChat } = transcriptFixture(() => store, () => baseDir)
transcriptStores((nextStore, directory) => {
  store = nextStore
  baseDir = directory
})

describe("SessionTranscriptProjection nested Code rows", () => {
  it("finds the operations of each Code occurrence by the ids their producer gives them", async () => {
    const { sessionId, conversationId } = await createChat()
    const tree = await openExistingTree({ conversationId, sessionId, store })
    const append = (fact: Omit<EventStoreAppend, "aggregateId" | "sessionId" | "timestamp">) => store.append({ ...fact, aggregateId: `session:${sessionId}`, sessionId, timestamp: Date.now() })
    // A nested call is named `<parent>#<sequence>` (nested-tool-dispatch.ts).
    for (const id of ["P#1", "P#2"]) {
      append({ type: "tool.input.completed", version: 2, actor: "agent", payload: {
        toolUseId: id, providerCallId: id, providerToolName: "bash", modelRequestId: "request-1", parentToolUseId: "P", toolName: "bash", input: { command: `echo ${id}` }, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
      } })
      append({ type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: id, outcome: "ok", contentPreview: id } })
    }
    const code = { type: "tool_use" as const, id: "P", name: "code", input: { code: "return 1" } }
    await tree.appendMessage({ kind: "assistant", content: [code] })
    await tree.appendMessage({ kind: "toolResult", toolUseId: "P", content: [{ type: "text", text: "1" }] })
    await tree.appendMessage({ kind: "user", content: "between" })
    // A damaged branch repeats the call, whose rows carry the repeat suffix.
    await tree.appendMessage({ kind: "assistant", content: [code] })
    await tree.appendMessage({ kind: "toolResult", toolUseId: "P", content: [{ type: "text", text: "1" }] })
    await tree.appendMessage({ kind: "user", content: "after" })
    const projection = new SessionTranscriptProjection({ conversationId, sessionId, store: asAsyncEventReadSurface(store), executionCwd: baseDir })
    try {
      const history = await projection.read()
      if (!history) throw new Error("Missing indexed transcript")
      const rows = await Promise.all(Array.from({ length: history.blockCount }, (_, index) => history.readBlock(index)))
      const identities = rows.map(blockIdentity)
      expect(identities.map((identity) => identity.startsWith("tool:") ? identity : rows.length)).toEqual(["tool:P", "tool:P#1", "tool:P#2", 8, "tool:P#2", "tool:P#1#2", "tool:P#2#2", 8])
      // The second call and the first call's second operation share the id
      // `tool:P#2`; every other row has its own.
      for (const [index, identity] of identities.entries()) {
        if (identity !== "tool:P#2") expect(history.indexOf(identity)).toBe(index)
      }
      expect(history.indexOfEntry("P#1#2")).toBe(5)

      const around = await hydrateDerivedOutputRange(history, { anchor: { kind: "around", entryId: "P#1#2" }, maxBlocks: 3, maxBytes: 65_536 })
      if (around.kind !== "ok") throw new Error("Expected a range around the nested row")
      expect([around.window.startBlockIndex, around.window.endBlockIndex]).toEqual([4, 6])
      const jump = await hydrateDerivedOutputRange(history, { anchor: { kind: "atIndex", blockIndex: 6 }, maxBlocks: 1, maxBytes: 65_536 })
      if (jump.kind !== "ok") throw new Error("Expected a range at the nested row")
      expect(jump.blocks.map(blockIdentity)).toEqual(["tool:P#2#2"])
      expect(await hydrateDerivedOutputBlockBody(history, { blockId: "tool:P#2#2" })).toMatchObject({ blockId: "tool:P#2#2" })
    } finally {
      await projection.dispose()
      tree.dispose()
    }
  })

  // PI-INTERACTION-149
  it.each([["after", false], ["before", true]] as const)("gives a script that ended in its call the same rows live and stored, with its calls %s its own row", async (_order, early) => {
    const { sessionId, conversationId } = await createChat()
    const tree = await openExistingTree({ conversationId, sessionId, store })
    const live = new OutputProjector({ executionCwd: baseDir })
    const source = (id: string) => `// @options: {"timeout_ms": 60000}\n// @input: note <<'END'\nconst hidden = 1\nEND\nconst ${id} = await tools.run({})\nreturn ${id}`
    const failure = "partial output\n\nScript error:\nError: boom\n    at <program>:5:1"
    const scripts = [
      { id: "failedWithCalls", call: "bash", failed: true }, { id: "failedAlone", failed: true },
      { id: "aloneOk", failed: false }, { id: "withCalls", call: "bash", failed: false },
      // The live card of an agent names no script.
      { id: "withAgent", call: "subagent", failed: false },
      // A call that the transcript hides shows nobody that the script ran.
      { id: "withHiddenCall", call: "process", failed: false },
    ]
    try {
      for (const { id, call, failed } of scripts) {
        const input = { input: source(id) }
        const start = () => live.apply({ type: "tool-input-complete", toolUseId: id, name: "code", input, timestamp: 1 })
        await tree.appendMessage({ kind: "assistant", content: [{ type: "text", text: "next" }, { type: "tool_use", id, name: "code", input }] })
        live.apply({ type: "push-text", text: "next", timestamp: 1, blockKey: `before-${id}` })
        if (!early) start()
        if (call) {
          const toolInput = call === "bash" ? { command: "ls" } : call === "subagent" ? { persona: "explorer", description: "Look", prompt: "Look" } : { action: "list" }
          const facts = [
            { type: "tool.input.completed", version: 2, actor: "agent" as const, payload: {
              toolUseId: `${id}#1`, providerCallId: `${id}#1`, providerToolName: call, modelRequestId: "request-1", parentToolUseId: id, toolName: call, input: toolInput, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
            } },
            { type: "tool.result.recorded", version: 3, actor: "flywheel" as const, payload: { toolUseId: `${id}#1`, outcome: "ok", contentPreview: "ok", parentToolUseId: id } },
          ]
          for (const fact of facts) {
            const stored = store.append({ ...fact, aggregateId: `session:${sessionId}`, sessionId, timestamp: 2 })
            for (const event of nestedFactProjectionEvents(stored)) live.apply(event)
          }
        }
        if (early) start()
        const content = [{ type: "text" as const, text: failed ? failure : "the result" }]
        live.apply({ type: "tool-result", toolUseId: id, outcome: failed ? "error" : "ok", content, source: "render", timestamp: 3 })
        await tree.appendMessage({ kind: "toolResult", toolUseId: id, content, ...(failed ? { isError: true } : {}) })
      }
      const projection = new SessionTranscriptProjection({ conversationId, sessionId, store: asAsyncEventReadSurface(store), executionCwd: baseDir })
      try {
        const history = await projection.read()
        if (!history) throw new Error("Missing indexed transcript")
        const stored = await Promise.all(Array.from({ length: history.blockCount }, async (_, index) => projectFrontendOutputBlock(await history.readBlock(index))))
        const blocks = { live: projectFrontendOutputBlocks(live.getBlocks()), stored }
        const rowsOf = (shown: typeof stored) => foldTranscript(shown, false).rows.flatMap((row) => row.kind === "text" ? [] : [row.kind === "toolStretch"
          ? [toolGroupSummaryParts(row.members).heading, toolGroupSummaryParts(row.members).failed, ...row.members.map((member) => member.kind === "tool" ? `${member.id} ${member.presentation.name} ${member.presentation.detail}` : member.kind)]
          : [blockIdentity(row)]])
        const own = (id: string) => `${id} Code const ${id} = await tools.run({})`
        const expected = [
          ["Ran 2 commands", 1, own("failedWithCalls"), "failedWithCalls#1 Bash ls"], ["Ran a command", 1, own("failedAlone")],
          ["Ran a command", 0, own("aloneOk")], ["Ran a command", 0, "withCalls#1 Bash ls"],
        ]
        const last = ["Ran a command", 0, own("withHiddenCall")]
        expect([rowsOf(blocks.live).slice(0, 4), rowsOf(blocks.live).at(-1)]).toEqual([expected, last])
        expect([rowsOf(blocks.stored).slice(0, 4), rowsOf(blocks.stored).at(-1)]).toEqual([expected, last])
        for (const shown of [blocks.live, blocks.stored]) {
          expect(JSON.stringify(rowsOf(shown))).not.toContain("withAgent Code")
          const script = (id: string) => shown.find((block) => block.kind === "tool" && block.id === id)
          expect(script("failedAlone")).toMatchObject({ status: "error", errorMessage: "Boom", content: failure, invocationBodyOmittedBytes: source("failedAlone").length })
          expect(script("aloneOk")).toMatchObject({ status: "completed", content: "the result", invocationBodyOmittedBytes: source("aloneOk").length })
          // A window can end at the script: its own row says that its calls show.
          expect(foldTranscript([script("withCalls")!], false).rows).toEqual([])
        }
        expect(await hydrateDerivedOutputBlockBody(history, { blockId: "tool:failedAlone" })).toMatchObject({ content: failure, invocationBody: { content: source("failedAlone") } })
      } finally {
        await projection.dispose()
      }
    } finally {
      tree.dispose()
    }
  })

  // PI-INTERACTION-224: a file change keeps no result body, so its row alone can state why it failed.
  it("states the recorded reason of a file change that failed inside a script, as the live row does", async () => {
    const { sessionId, conversationId } = await createChat()
    const tree = await openExistingTree({ conversationId, sessionId, store })
    const append = (fact: Omit<EventStoreAppend, "aggregateId" | "sessionId" | "timestamp">) => store.append({ ...fact, aggregateId: `session:${sessionId}`, sessionId, timestamp: Date.now() })
    const calls = [
      { id: "P#1", toolName: "edit", input: { path: "a.ts", edits: [{ old_string: "a", new_string: "b" }] }, contentPreview: "Edit failed: no match" },
      { id: "P#2", toolName: "write", input: { path: "b.ts", content: "b" }, contentPreview: "Write refused: read the file first" },
    ]
    for (const { id, toolName, input, contentPreview } of calls) {
      append({ type: "tool.input.completed", version: 2, actor: "agent", payload: {
        toolUseId: id, providerCallId: id, providerToolName: toolName, modelRequestId: "request-1", parentToolUseId: "P", toolName, input, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
      } })
      append({ type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: id, outcome: "error", contentPreview } })
    }
    await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "P", name: "code", input: { code: "return 1" } }] })
    await tree.appendMessage({ kind: "toolResult", toolUseId: "P", content: [{ type: "text", text: "1" }] })
    const projection = new SessionTranscriptProjection({ conversationId, sessionId, store: asAsyncEventReadSurface(store), executionCwd: baseDir })
    try {
      const history = await projection.read()
      if (!history) throw new Error("Missing indexed transcript")
      for (const { id, contentPreview } of calls) {
        expect(await history.readBlock(history.indexOf(`tool:${id}`)!)).toMatchObject({ status: "error", errorMessage: launderToolError(contentPreview) })
      }
    } finally {
      await projection.dispose()
      tree.dispose()
    }
  })
})
