import { describe, expect, it } from "bun:test"
import { asAsyncEventReadSurface, type EventStoreAppend, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { nestedFactProjectionEvents } from "../../../../src/orchestration/session-store/nested-fact-projection"
import { OutputProjector } from "../../../../src/infra/substrate/output/projector/output-projector"
import { foldTranscript } from "../../../../src/protocol/client/chat/transcript/transcript-model"
import { toolGroupSummaryParts } from "../../../../src/protocol/client/chat/transcript/tool-run-category"
import { projectFrontendOutputBlock, projectFrontendOutputBlocks } from "../../../../src/orchestration/app-service/projections/output/frontend-output-blocks"
import { launderToolError } from "../../../../src/infra/substrate/output/output-formatter"
import { blockIdentity } from "../../../../src/protocol/transcript/block-identity"
import { SessionTranscriptProjection } from "../../../../src/orchestration/session/conversation/transcript/transcript-projection"
import { hydrateDerivedOutputBlockBody, hydrateDerivedOutputRange } from "../../../../src/orchestration/app-service/projections/output/transcript-queries"
import { buildSubagentCompleted } from "../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers"
import { childRunCreated } from "../../../helpers/subagent-runs"
import { openExistingTree, transcriptFixture, transcriptStores } from "./_transcript-projection-fixtures"

let baseDir: string
let store: LocalSqliteEventStore
const { createChat, appendSessionFact } = transcriptFixture(() => store, () => baseDir)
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
  it.each([["after", false], ["before", true]] as const)("shows the same calls live and stored when they arrive %s the script anchor", async (_order, early) => {
    const { sessionId, conversationId } = await createChat()
    const tree = await openExistingTree({ conversationId, sessionId, store })
    const live = new OutputProjector({ executionCwd: baseDir })
    const source = (id: string) => `// @options: {"timeout_ms": 60000}\n// @input: note <<'END'\nconst hidden = 1\nEND\nconst ${id} = await tools.run({})\nreturn ${id}`
    const failure = "partial output\n\nScript error:\nError: boom\n    at <program>:5:1"
    const inputs = { bash: { command: "ls" }, subagent: { persona: "explorer", description: "Look", prompt: "Look" }, process: { action: "list" } }
    const scripts: readonly { readonly id: string; readonly calls: readonly (keyof typeof inputs)[]; readonly outcome: "ok" | "error" | "interrupted"; readonly background?: true }[] = [
      { id: "failedWithCalls", calls: ["bash"], outcome: "error" }, { id: "failedAlone", calls: [], outcome: "error" },
      { id: "aloneOk", calls: [], outcome: "ok" }, { id: "withCalls", calls: ["bash"], outcome: "ok" },
      { id: "backgroundAlone", calls: [], outcome: "ok", background: true },
      // Only the second launch has a stored run.
      { id: "withAgent", calls: ["subagent", "subagent"], outcome: "ok", background: true },
      // The transcript hides a list of background work, also when a script asks for it.
      { id: "withHiddenCall", calls: ["process"], outcome: "ok" }, { id: "withBoth", calls: ["process", "bash"], outcome: "ok", background: true },
      { id: "failedWithHiddenCall", calls: ["process"], outcome: "error" }, { id: "cutWithHiddenCall", calls: ["process"], outcome: "interrupted" },
    ]
    try {
      for (const { id, calls, outcome, background } of scripts) {
        const input = { input: source(id) }
        const start = () => live.apply({ type: "tool-input-complete", toolUseId: id, name: "code", input, timestamp: 1 })
        await tree.appendMessage({ kind: "assistant", content: [{ type: "text", text: "next" }, { type: "tool_use", id, name: "code", input }] })
        live.apply({ type: "push-text", text: "next", timestamp: 1, blockKey: `before-${id}` })
        if (!early) start()
        for (const [index, call] of calls.entries()) {
          const toolUseId = `${id}#${index + 1}`
          const facts = [
            { type: "tool.input.completed", version: 2, actor: "agent" as const, payload: {
              toolUseId, providerCallId: toolUseId, providerToolName: call, modelRequestId: "request-1", parentToolUseId: id, toolName: call, input: inputs[call], inputBytes: 2, inputSha256: "sha", inputPreview: "{}",
              executionMode: call === "subagent" ? "background" : "foreground", traceKind: call === "subagent" ? "subagent" : "tool", childHasOwnViewport: call === "subagent",
            } },
            { type: "tool.result.recorded", version: 3, actor: "flywheel" as const, payload: { toolUseId, outcome: "ok", contentPreview: "ok", parentToolUseId: id } },
          ]
          for (const fact of facts) {
            const stored = store.append({ ...fact, aggregateId: `session:${sessionId}`, sessionId, timestamp: 2 })
            for (const event of nestedFactProjectionEvents(stored)) live.apply(event)
          }
        }
        if (id === "withAgent") {
          appendSessionFact(sessionId, { type: "session.child.linked", version: 1, actor: "flywheel", payload: { childSessionId: "child", lastUpdated: new Date().toISOString() } })
          appendSessionFact("child", childRunCreated({ childSessionId: "child", childRunId: "run", parentSessionId: sessionId, parentConversationId: conversationId, parentToolCallId: "withAgent#2", description: "Look" }))
          appendSessionFact("child", buildSubagentCompleted({ childRunId: "run", status: "completed", isError: false, content: "done", durationMs: 25, totalTokens: 30 }))
        }
        if (early) start()
        const content = [{ type: "text" as const, text: outcome === "error" ? failure : "the result" }]
        const details = background ? { background, targetName: source(id) } : {}
        if (background) store.append({ aggregateId: `session:${sessionId}`, sessionId, timestamp: 3, type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: id, outcome, details } })
        live.apply({ type: "tool-result", toolUseId: id, outcome, content, details, source: "render", timestamp: 3 })
        await tree.appendMessage({ kind: "toolResult", toolUseId: id, content, ...(outcome === "ok" ? {} : { isError: true }), ...(outcome === "interrupted" ? { interrupted: true } : {}) })
      }
      const projection = new SessionTranscriptProjection({ conversationId, sessionId, store: asAsyncEventReadSurface(store), executionCwd: baseDir })
      try {
        const history = await projection.read()
        if (!history) throw new Error("Missing indexed transcript")
        const stored = await Promise.all(Array.from({ length: history.blockCount }, async (_, index) => projectFrontendOutputBlock(await history.readBlock(index))))
        const blocks = { live: projectFrontendOutputBlocks(live.getBlocks()), stored }
        const rowsOf = (shown: typeof stored) => foldTranscript(shown, false).rows.flatMap((row) => row.kind === "text" ? [] : [row.kind !== "toolStretch" ? [row.kind] : row.members.length === 0 ? [row.status]
          : [toolGroupSummaryParts(row.members).heading, toolGroupSummaryParts(row.members).failed, ...row.members.map((member) => member.kind === "tool" ? `${member.id} ${member.presentation.name} ${member.presentation.detail}` : member.kind)]])
        const expected = [
          ["Ran a command", 0, "failedWithCalls#1 Bash ls"], ["Ran a command", 0, "withCalls#1 Bash ls"],
          ["agentGroup"], ["Ran a command", 0, "withBoth#2 Bash ls"], ["interrupted"],
        ]
        const cardIndex = history.indexOf("tool:withAgent#2")
        expect(cardIndex).toBe(history.indexOf("tool:withAgent") + 2)
        expect(stored[cardIndex]).toMatchObject({
          kind: "agentGroup", id: "withAgent#2", toolUseId: "withAgent#2", label: "Explorer", description: "Look",
          status: "completed", linkUri: "flywheel://session/child", model: "test-model", totalTokens: 30,
        })
        expect((await history.groupChildren("tool:withAgent#2")).blockCount).toBe(0)
        // Without a recorded run, the first launch stays a tool row on reopen.
        for (const shown of [blocks.live, blocks.stored]) {
          const rows = rowsOf(shown)
          expect(rows.toSpliced(2, 1)).toEqual(expected)
          expect(rows[2]).toEqual(shown === blocks.live ? ["agentGroup"] : ["Used 1 tool", 0, "withAgent#1 Explorer Look"])
          expect(shown.filter(block => block.kind === "tool" && block.background).map(blockIdentity)).toEqual(["tool:backgroundAlone", "tool:withAgent", "tool:withBoth"])
        }
        const places = (shown: typeof stored) => ["withHiddenCall", "withBoth", "withBoth#2", "cutWithHiddenCall"].map((id) => shown.findIndex((block) => block.kind === "tool" && block.id === id))
        expect(places(blocks.live)).toEqual(places(blocks.stored))
        for (const shown of [blocks.live, blocks.stored]) {
          const anchor = shown.find((block) => block.kind === "tool" && block.id === "withCalls")
          expect(anchor).toBeDefined()
          expect(foldTranscript([anchor!], false).rows).toEqual([])
        }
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
