import { describe, expect, it, spyOn } from "bun:test"
import { join } from "node:path"
import { attachProjectionFoldCache, openProjectionFoldCache, type ProjectionFoldCache } from "../../../../src/infra/substrate/projection/projection-fold-cache.js"
import type { EventStoreAppend, LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types"
import { SessionTranscriptProjection } from "../../../../src/orchestration/session/conversation/transcript/transcript-projection"
import { TreeBlockProjection } from "../../../../src/orchestration/session/conversation/transcript/conversation-block-projection"
import { conversationCorrectionFact } from "../../../../src/orchestration/session/conversation/tree/conversation-history-correction"
import { hydrateDerivedOutputBlockBody, hydrateDerivedOutputRange } from "../../../../src/orchestration/app-service/projections/output/transcript-queries"
import { extractToolContentFact } from "../../../../src/infra/substrate/runtime-facts/tool-content-extraction"
import type { ContentResolver } from "../../../../src/infra/substrate/runtime-facts/tool-content"
import type { IndexedTranscript } from "../../../../src/orchestration/session/conversation/transcript/branch-history-builder"
import { countStateRequests, factsRead } from "../../../helpers/state-requests.js"
import { blocks, openExistingTree, transcriptFixture, transcriptStores } from "./_transcript-projection-fixtures"

let baseDir: string
let store: LocalSqliteEventStore
const { createChat, publishWorkflowBinding, appendSessionFact } = transcriptFixture(() => store, () => baseDir)

const rowId = (block: Awaited<ReturnType<IndexedTranscript["readBlock"]>>) => "id" in block ? block.id : undefined

function appendLaunch(sessionId: string, conversationId: string, toolUseId: string, parentEntryId: string): void {
  appendSessionFact(sessionId, {
    type: "tool.runtime_invocation.recorded", version: 3, actor: "flywheel",
    payload: {
      toolUseId, initiator: "migration", parentConversationId: conversationId, parentEntryId,
      operation: { kind: "adoption", workflowSessionId: `workflow-child-${toolUseId}`, workflowDefinitionId: "implementation", summary: "Implement sessions" },
    },
  })
}
transcriptStores((nextStore, directory) => {
  store = nextStore
  baseDir = directory
})

describe("SessionTranscriptProjection restore", () => {
  it("states the directory in effect at each row, also from a saved fold", async () => {
    const ids = await createChat()
    const tree = await openExistingTree({ ...ids, store })
    const say = async (content: string) => `text:${await tree.appendMessage({ kind: "assistant", content })}`
    const worktree = join(baseDir, "worktree")
    const before = await say("Before")
    await tree.appendMessage({ kind: "user", origin: "human", content: "Move" })
    await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "move", name: "change_directory", input: { path: worktree } }] })
    await tree.appendMessage({ kind: "toolResult", toolUseId: "move", content: [{ type: "text", text: "moved" }], executionDirectory: worktree })
    const after = await say("After")
    const directories = async (build: string) => {
      const reader = asAsyncEventReadSurface(store)
      const saved = Promise.withResolvers<void>()
      const cache = openProjectionFoldCache(join(baseDir, "display.sqlite"), build, { quietMs: 0, afterFacts: 1, onPageSave: (key) => { if (key.startsWith("transcript-sources:")) saved.resolve() } })
      attachProjectionFoldCache([reader], cache, "executor")
      const projection = new SessionTranscriptProjection({ ...ids, store: reader, executionCwd: baseDir })
      try {
        const history = await projection.read()
        if (build === "initial") await saved.promise
        return [before, after, "text:unknown"].map((id) => history?.executionCwdOf(id))
      } finally {
        await projection.dispose()
        await cache.close()
      }
    }
    expect(await directories("initial")).toEqual([baseDir, worktree, undefined])
    expect(await directories("restored")).toEqual([baseDir, worktree, undefined])
  })

  it("opens mixed history and advances its tip without visiting earlier entries", async () => {
    const ids = await createChat()
    const tree = await openExistingTree({ ...ids, store })
    const first = await tree.appendMessage({ kind: "user", origin: "human", content: "Beginning" })
    const batch = await tree.appendMessages(Array.from({ length: 128 }, (_, index) => index % 2 ? { kind: "user" as const, content: "Next" } : ({
      kind: "assistant" as const, content: [{ type: "thinking" as const, thinking: "Thinking", signature: "sig" }, { type: "text" as const, text: `Answer ${index}` }],
    })))
    if (batch.kind !== "committed") throw batch.cause
    await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "call", name: "read", input: { path: "a.ts" } }] })
    const path = join(baseDir, "display.sqlite")
    const open = (build: string) => {
      const counter = countStateRequests({ ...asAsyncEventReadSurface(store) })
      const saved = new Set<string>()
      const sourcesSaved = Promise.withResolvers<void>()
      const cache = openProjectionFoldCache(path, build, { quietMs: 0, afterFacts: 1, onPageSave: (key) => {
        saved.add(key)
        if (key.startsWith("transcript-sources:")) sourcesSaved.resolve()
      } })
      attachProjectionFoldCache([counter.reader], cache, "executor")
      const projection = new SessionTranscriptProjection({ ...ids, store: counter.reader, executionCwd: baseDir })
      return { projection, counter, saved, sourcesSaved: sourcesSaved.promise, close: async () => { await projection.dispose(); await cache.close() } }
    }
    const initial = open("initial")
    try {
      expect((await initial.projection.read())?.blockCount).toBe(194)
      await initial.sourcesSaved
    } finally { await initial.close() }
    await tree.appendMessage({ kind: "toolResult", toolUseId: "call", content: [{ type: "text", text: "found" }] })
    const restored = open("new-build")
    try {
      const source = restored.projection["tree"]
      const replay = source.replay.bind(source)
      const visited = new Set<string>()
      const probe = spyOn(source, "replay").mockImplementation(async () => {
        const state = await replay()
        return { ...state, entriesById: new Proxy(state.entriesById, {
          get(target, key) {
            if (typeof key !== "string") return undefined
            visited.add(key)
            return target[key]
          },
        }) }
      })
      try {
        const hit = await restored.projection.read()
        expect(hit?.indexOfEntry(first)).toBe(0)
        expect(hit?.indexOf("tool:call")).toBe(193)
        expect(await hit?.readBlock(193)).toMatchObject({ content: "found", status: "completed" })
        expect(hit?.visibleMessageCount).toBe(129)
        const last = await tree.appendMessage({ kind: "assistant", content: "Done" })
        const advanced = await restored.projection.read()
        expect(advanced?.indexOfEntry(last)).toBe(194)
        expect(hit?.indexOfEntry(last)).toBe(-1)
        expect(advanced?.tipEntryId).toBe(last)
        expect(await advanced?.readBlock(0)).toMatchObject({ content: "Beginning" })
        expect(visited.size).toBeLessThan(12)
        expect(factsRead(restored.counter.take().filter(call => call.query?.aggregateId === `conversation:${ids.conversationId}`))).toBeLessThan(4)
        expect([...initial.saved].some(key => key.startsWith("transcript-sources:"))).toBe(true)
      } finally { probe.mockRestore() }
    } finally {
      await restored.close()
      tree.dispose()
    }
  })

  it.each(["rewind", "earlier launch", "correction"] as const)("keeps a range in flight on its revision across a %s that folds the branch again", async (change) => {
    const ids = await createChat()
    const tree = await openExistingTree({ ...ids, store })
    const first = await tree.appendMessage({ kind: "user", origin: "human", content: "first" })
    const second = await tree.appendMessage({ kind: "assistant", content: "second" })
    const third = await tree.appendMessage({ kind: "user", origin: "human", content: "third" })
    const reader = { ...asAsyncEventReadSurface(store) }
    const cache = openProjectionFoldCache(join(baseDir, "display.sqlite"), "build")
    attachProjectionFoldCache([reader], cache, "executor")
    const projection = new SessionTranscriptProjection({ ...ids, store: reader, executionCwd: baseDir })
    try {
      const old = (await projection.read())!
      const started = Promise.withResolvers<void>()
      const folded = Promise.withResolvers<void>()
      const range = hydrateDerivedOutputRange({ ...old, async readBlock(index) {
        started.resolve()
        await folded.promise
        return old.readBlock(index)
      } }, { anchor: { kind: "afterBlock", blockId: `userMessage:${first}` }, maxBlocks: 3, maxBytes: 4096 })
      await started.promise
      if (change === "rewind") await tree.moveTo(first)
      else if (change === "earlier launch") appendLaunch(ids.sessionId, ids.conversationId, "runtime-workflow", first)
      else {
        const restated = { kind: "message" as const, id: second, parentId: first, timestamp: new Date().toISOString(), message: { kind: "assistant" as const, content: "corrected" } }
        store.append({ aggregateId: `conversation:${ids.conversationId}`, sessionId: ids.sessionId, timestamp: Date.now(), ...conversationCorrectionFact(ids.conversationId, { cause: "unmatched-tool-results", exchanges: 1, entries: [restated] }) })
      }
      const next = (await projection.read())!
      folded.resolve()
      const reply = await range
      if (reply.kind !== "ok") throw new Error("expected the old range")
      expect(reply.consistencyToken).toBe(old.consistencyToken)
      expect(reply.blocks.map((block) => block.kind === "text" || block.kind === "userMessage" ? [block.id, block.content] : [rowId(block)])).toEqual([[first, "first"], [second, "second"], [third, "third"]])
      expect(old.indexOfEntry(third)).toBe(2)
      expect(next.consistencyToken).not.toBe(old.consistencyToken)
      expect((await blocks(next)).map((block) => block.kind === "text" || block.kind === "userMessage" ? block.content : rowId(block))).toEqual({
        rewind: ["first"],
        "earlier launch": ["first", "runtime-workflow", "second", "third"],
        correction: ["first", "corrected", "third"],
      }[change])
    } finally {
      await projection.dispose()
      await cache.close()
      tree.dispose()
    }
  })

  it("reopens a chat and publishes a message with work that grows with neither its settled subagent cards nor their runs", async () => {
    // Page boundaries follow digests of keys that hold session and entry ids,
    // so random ids would change the page counts from run to run.
    let issued = 0
    using _ids = spyOn(crypto, "randomUUID").mockImplementation(() => `${(issued++).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`)
    async function costOver(settled: number) {
      const ids = await createChat()
      const tree = await openExistingTree({ ...ids, store })
      const fact = (sessionId: string, type: string, version: number, actor: string, payload: EventStoreAppend["payload"]): EventStoreAppend =>
        ({ aggregateId: `session:${sessionId}`, sessionId, timestamp: Date.now(), type, version, actor, payload })
      const toolInput = (sessionId: string, toolUseId: string, toolName: string, input: { readonly [key: string]: unknown }) => fact(sessionId, "tool.input.completed", 2, "agent", {
        toolUseId, providerCallId: toolUseId, providerToolName: toolName, modelRequestId: "request-1", toolName, input, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
      })
      const input = { kind: "dispatch", persona: "explorer", description: "Read files" }
      /** A dispatch of a child that runs one operation, as its call, result, and facts. */
      const dispatch = (id: string) => {
        const child = `${ids.sessionId}-${id}`
        return { child, messages: [
          { kind: "assistant" as const, content: [{ type: "tool_use" as const, id, name: "subagent", input }] },
          { kind: "toolResult" as const, toolUseId: id, content: [{ type: "text" as const, text: "launched" }] },
        ], facts: [
          toolInput(ids.sessionId, id, "subagent", input),
          fact(ids.sessionId, "tool.result.recorded", 3, "flywheel", { toolUseId: id, outcome: "ok" }),
          fact(ids.sessionId, "session.child.linked", 1, "flywheel", { childSessionId: child, lastUpdated: new Date().toISOString() }),
          fact(child, "child_run.created", 4, "flywheel", {
            childSessionId: child, childRunId: id, conversationId: `${child}-conversation`, parentSessionId: ids.sessionId, parentConversationId: ids.conversationId, parentToolCallId: id,
            persona: { name: "explorer", kind: "persona" }, capabilityGrant: { operation: "subagent", required: [], capabilities: [], moduleIds: [], requireWorkflowConfirmation: false, workflowsMode: "off", identity: id },
            admittedModuleIds: [], skillsRevision: 0, model: "test", tools: [], executionCwd: baseDir, budget: { maxTurns: 1, maxTokens: 1 }, parentDepth: 0, description: "Read files",
          }),
          toolInput(child, `${id}-read`, "read", { path: "a" }),
        ] }
      }
      const calls = [...Array.from({ length: settled }, (_, index) => dispatch(`settled-${index}`)), dispatch("active"), dispatch("restarted")]
      const restarted = `${ids.sessionId}-restarted`
      const appended = await tree.appendMessages(calls.flatMap(({ messages }) => messages))
      if (appended.kind !== "committed") throw appended.cause
      store.appendBatch([
        ...calls.flatMap(({ facts }) => facts),
        ...calls.slice(0, settled).map(({ child }, index) => fact(child, "subagent.completed", 6, "flywheel", { publications: [],
          childRunId: `settled-${index}`, status: "completed", isError: false, durationMs: 10, totalTokens: 20, toolUses: 1, result: "Done", resultBytes: 4, resultSha256: "sha", resultPreview: "Done",
        })),
        fact(restarted, "subagent.interrupted", 1, "flywheel", { childRunId: "restarted", reason: "runtime_restarted", recoveryId: "recovery" }),
      ])
      const path = join(baseDir, `display-${settled}.sqlite`)
      const open = () => {
        const counter = countStateRequests({ ...asAsyncEventReadSurface(store) })
        const io = { reads: 0, bytes: 0 }
        const published = new Map<string, PromiseWithResolvers<void>>()
        const publication = (key: string) => {
          let held = published.get(key)
          if (!held) {
            held = Promise.withResolvers()
            published.set(key, held)
          }
          return held
        }
        // The fold saves that a fold requested and that have not ended. A
        // request coalesces with the next one of its key until its quiet
        // period ends; the save it runs then ends when the slot writes or
        // refuses it.
        const requested = new Set<string>()
        const running = new Map<string, number>()
        const changed = { next: Promise.withResolvers<void>() }
        const settle = () => {
          changed.next.resolve()
          changed.next = Promise.withResolvers()
        }
        const end = (key: string) => {
          const count = (running.get(key) ?? 0) - 1
          if (count > 0) running.set(key, count)
          else running.delete(key)
          settle()
        }
        const cache = openProjectionFoldCache(path, "build", {
          quietMs: 0, afterFacts: 1, onPageSave: (key) => publication(key.startsWith("transcript-sources:") ? "transcript-sources" : key).resolve(), onPageIO: (operation, bytes) => {
            if (operation !== "read") return
            io.reads += 1
            io.bytes += bytes
          },
        })
        const observed: ProjectionFoldCache = { ...cache, slot(role, key, version) {
          const slot = cache.slot(role, key, version)
          return { ...slot, folded(facts, foldMs, save) {
            requested.add(key)
            slot.folded(facts, foldMs, () => {
              requested.delete(key)
              running.set(key, (running.get(key) ?? 0) + 1)
              save()
            })
          }, accepts() {
            const accepted = slot.accepts()
            if (!accepted && running.has(key)) end(key)
            return accepted
          }, async save(fold) {
            try { return await slot.save(fold) } finally { end(key) }
          } }
        } }
        attachProjectionFoldCache([counter.reader], observed, "executor")
        const projection = new SessionTranscriptProjection({ ...ids, store: counter.reader, executionCwd: baseDir })
        const foldsSaved = async () => {
          while (requested.size > 0 || running.size > 0) await changed.next.promise
        }
        // A cost counts the saves that the reads started, which finish in the background.
        const cost = async () => {
          await foldsSaved()
          const spent = { facts: factsRead(counter.take()), pageReads: io.reads, pageBytes: io.bytes }
          io.reads = 0
          io.bytes = 0
          return spent
        }
        // The pages and folds that a warm open restores.
        const allSaved = async () => {
          await Promise.all([`conversation-tree:${ids.conversationId}`, `tool-display-sources:${ids.sessionId}`, `subagent-parent-runs:${ids.sessionId}`, "transcript-sources"].map((key) => publication(key).promise))
          await foldsSaved()
        }
        return { projection, cost, allSaved, close: async () => { await projection.dispose(); await cache.close() } }
      }
      const initial = open()
      try {
        await initial.projection.read()
        await initial.allSaved()
      } finally { await initial.close() }
      // A child that the saved fold holds as interrupted runs again.
      store.append(fact(restarted, "subagent.resumed", 2, "flywheel", { childRunId: "restarted", authorizationId: "authorization", continuation: 1 }))
      const warm = open()
      try {
        const history = await warm.projection.read()
        const reopen = await warm.cost()
        if (!history) throw new Error("expected a history")
        // The newest settled cards, as a person who scrolls up reads them first.
        const window = await Promise.all(Array.from({ length: WINDOW }, (_, index) => history.readBlock(history.indexOf(`tool:settled-${settled - 1 - index}`))))
        for (const card of window) expect(card).toMatchObject({ kind: "agentGroup", status: "completed", totalToolCount: 1 })
        const oldCards = await warm.cost()
        // Each running card lists its live child's operation; a settled card states its settled run.
        for (const id of ["active", "restarted"]) expect((await history.groupChildren(`tool:${id}`)).blockCount).toBe(1)
        expect(await history.readBlock(history.indexOf("tool:settled-0"))).toMatchObject({ kind: "agentGroup", status: "completed" })
        await warm.cost()
        await tree.appendMessage({ kind: "user", origin: "human", content: "One more" })
        await warm.projection.read()
        return { reopen, oldCards, send: await warm.cost() }
      } finally {
        await warm.close()
        tree.dispose()
      }
    }
    const WINDOW = 16
    // Both sizes keep every page index at the same depth, so a cost differs
    // between them only where page boundaries fall.
    const small = await costOver(400)
    const large = await costOver(800)
    expect({ reopen: large.reopen.facts, oldCards: large.oldCards.facts, send: large.send.facts }).toEqual({ reopen: small.reopen.facts, oldCards: small.oldCards.facts, send: small.send.facts })
    // The two sizes hold different keys, so one can read a page or two more or
    // fewer. A scan of every card read hundreds more at the larger size.
    for (const phase of ["reopen", "send"] as const) expect(Math.abs(large[phase].pageReads - small[phase].pageReads)).toBeLessThanOrEqual(3)
    // A card reads its row, its call, and its run by lookups in those indexes,
    // so the window reads at most one more page per card where boundaries
    // fall differently. An assignment over every card reads every card's
    // row and run, about twice as many pages at the larger size.
    expect(large.oldCards.pageReads).toBeLessThanOrEqual(small.oldCards.pageReads + WINDOW)
    expect(large.oldCards.pageBytes).toBeLessThanOrEqual(small.oldCards.pageBytes * 1.5)
  })

  it("pages tool rows over the live cap from a warm cache without their bodies, and reads one body when it expands", async () => {
    // Each kind shows a body from another source: the tree result, a read's
    // display text, a command's output, an error, and a formatted result.
    const kinds = [
      { name: "read", input: { path: "a.ts" }, display: "read" },
      { name: "search", input: { pattern: "x" }, display: "search" },
      { name: "bash", input: { command: "make" }, output: true },
      { name: "bash", input: { command: "make" }, isError: true },
      { name: "artifact", input: { action: "respond" }, replies: true },
      { name: "write", input: { path: "b.ts", content: "x" }, isError: true },
      { name: "read", input: { path: "c.ts" } },
      { name: "web", input: { open: [{ ref_id: "view1" }] }, display: "web", isError: true },
    ] as const
    const request = { anchor: { kind: "tail" as const }, maxBlocks: 64, maxBytes: 384 * 1024 }
    async function page(bodyBytes: number) {
      const ids = await createChat()
      const tree = await openExistingTree({ ...ids, store })
      const body = (label: string, lines = Math.ceil(bodyBytes / 14)) => `${label}\n${"sample output\n".repeat(lines)}`
      // A formatted result shows fewer, shorter lines than the text it formats.
      const replies = (label: string) => JSON.stringify({ replies: Array.from({ length: Math.ceil(bodyBytes / 14) }, () => ({ replied: true, reason: label })) }, null, 2)
      const record = (fact: Parameters<typeof extractToolContentFact>[0]) => {
        const { fact: stored, contentRows } = extractToolContentFact(fact)
        appendSessionFact(ids.sessionId, { ...stored, ...(contentRows ? { contentRows } : {}) })
      }
      for (const [index, kind] of [...kinds, ...kinds, ...kinds].entries()) {
        const id = `call-${index}`
        const ack = await tree.appendMessages([
          { kind: "assistant", content: [{ type: "tool_use", id, name: kind.name, input: kind.input }] },
          { kind: "toolResult", toolUseId: id, content: [{ type: "text", text: "replies" in kind ? replies(`result ${id}`) : body(`result ${id}`) }], ...("isError" in kind ? { isError: true } : {}) },
        ])
        if (ack.kind !== "committed") throw ack.cause
        appendSessionFact(ids.sessionId, { type: "tool.input.completed", version: 2, actor: "agent", payload: {
          toolUseId: id, providerCallId: id, providerToolName: kind.name, modelRequestId: "request-1", toolName: kind.name, input: kind.input, inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
        } })
        if ("output" in kind) record({ type: "tool.execution_output.recorded", version: 3, actor: "flywheel", payload: { toolUseId: id, output: body(`output ${id}`) } })
        // A display text has fewer lines than the model text it replaces.
        const display = body(`display ${id}`, Math.ceil(bodyBytes / 20))
        if ("display" in kind) record({ type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: id, outcome: "isError" in kind ? "error" : "ok", details: { displayContent: kind.display === "read" ? { text: display, startLine: 1 } : display } } })
      }
      const path = join(baseDir, `folds-${bodyBytes}.sqlite`)
      const open = () => {
        const io = { bytes: 0, content: 0 }
        const reader = { ...asAsyncEventReadSurface(store) }
        const counted = (content: ContentResolver): ContentResolver => ({ ...content, resolve: (sessionId, sha256) => {
          const text = content.resolve(sessionId, sha256)
          io.content += text?.length ?? 0
          return text
        } })
        const { readPage, readSlice, contentFor } = reader
        reader.readPage = async (...args) => { const read = await readPage(...args); return { ...read, toolContent: counted(read.toolContent) } }
        reader.readSlice = async (...args) => { const slice = await readSlice(...args); return { ...slice, toolContent: counted(slice.toolContent) } }
        reader.contentFor = async (facts) => counted(await contentFor(facts))
        const saved = new Set<string>()
        const cache = openProjectionFoldCache(path, "build", { quietMs: 0, afterFacts: 1, onPageIO: (kind, bytes) => { if (kind === "read") io.bytes += bytes }, onPageSave: (key) => saved.add(key) })
        attachProjectionFoldCache([reader], cache, "executor")
        const projection = new SessionTranscriptProjection({ ...ids, store: reader, executionCwd: baseDir })
        // A warm open restores the tree, the result meta, and the display
        // index, each from its own pages, which save in no fixed order.
        const allSaved = async () => {
          const pages = [`conversation-tree:${ids.conversationId}`, `tool-display-sources:${ids.sessionId}`, `transcript-sources:${ids.sessionId}:${ids.conversationId}:`]
          while (!pages.every((prefix) => [...saved].some((key) => key.startsWith(prefix)))) await Bun.sleep(1)
        }
        return { projection, io, allSaved, close: async () => { await projection.dispose(); await cache.close() } }
      }
      const cold = open()
      try {
        await cold.projection.read()
        await cold.allSaved()
      } finally { await cold.close() }
      const warm = open()
      try {
        const history = await warm.projection.read()
        if (!history) throw new Error("expected a transcript")
        const before = { ...warm.io }
        const range = await hydrateDerivedOutputRange(history, request)
        const read = { pageBytes: warm.io.bytes - before.bytes, contentBytes: warm.io.content - before.content }
        // A reader that returns every body gives the same wire rows.
        const full = await hydrateDerivedOutputRange({ ...history, readBlock: (index) => history.readBlock(index) }, request)
        const expanded = await hydrateDerivedOutputBlockBody(history, { blockId: "tool:call-0" })
        const failed = await hydrateDerivedOutputBlockBody(history, { blockId: `tool:call-${kinds.length - 1}` })
        expect(failed.content).toStartWith("display call-")
        return { range, full, read, expanded }
      } finally {
        await warm.close()
        tree.dispose()
      }
    }
    const small = await page(149)
    const large = await page(24_019)
    const huge = await page(240_019)
    for (const { range, full } of [small, large, huge]) {
      expect(range.kind).toBe("ok")
      expect(JSON.stringify(range)).toBe(JSON.stringify(full))
    }
    // Over the cap, the pages a range reads hold digests, so they do not grow with the bodies.
    for (const { read } of [large, huge]) expect(read.contentBytes).toBe(0)
    expect(huge.read.pageBytes).toBeLessThan(large.read.pageBytes + 1024)
    expect(large.expanded.content).toStartWith("display call-0\n")
    expect(large.expanded.content?.length).toBeGreaterThan(16_000)
  })

  it.each([200, 1000])("places a runtime workflow launch and its result at their anchor without folding %d exchanges again", async (exchanges) => {
    const ids = await createChat()
    await publishWorkflowBinding(ids.sessionId, ids.conversationId, "runtime-a")
    await publishWorkflowBinding(ids.sessionId, ids.conversationId, "runtime-b")
    const tree = await openExistingTree({ ...ids, store })
    for (let index = 0; index < exchanges; index += 1) {
      await tree.appendMessages([{ kind: "user", origin: "human", content: `question ${index}` }, { kind: "assistant", content: `answer ${index}` }])
    }
    const projection = new SessionTranscriptProjection({ ...ids, store: asAsyncEventReadSurface(store), executionCwd: baseDir })
    await projection.read()
    // A fold of the branch adds every entry again.
    const folds = spyOn(TreeBlockProjection.prototype, "add")
    const freshBlocks = async () => {
      const fresh = new SessionTranscriptProjection({ ...ids, store: asAsyncEventReadSurface(store), executionCwd: baseDir })
      try { return await blocks(await fresh.read()) } finally { await fresh.dispose() }
    }
    const work = async (step: () => Promise<void> | void) => {
      folds.mockClear()
      await step()
      const history = await projection.read()
      return { adds: folds.mock.calls.length, history }
    }
    try {
      // The launch commits with the anchor message it follows.
      const launched = await work(async () => {
        await tree.appendMessage({ kind: "user", origin: "human", content: "Launched A" }, "anchor-a")
        appendLaunch(ids.sessionId, ids.conversationId, "runtime-a", "anchor-a")
      })
      const settled = await work(() => appendSessionFact(ids.sessionId, {
        type: "tool.result.recorded", version: 3, actor: "flywheel", payload: { toolUseId: "runtime-a", outcome: "error", details: { displayContent: "Workflow failed exactly." } },
      }))
      const settledRows = await blocks(settled.history)
      expect(settledRows.filter((block) => block.kind === "agentGroup")).toEqual([expect.objectContaining({ id: "runtime-a", status: "error" })])
      expect(settledRows).toEqual(await freshBlocks())
      // A snapshot taken before the tree read sees the anchor first.
      await tree.appendMessage({ kind: "user", origin: "human", content: "Launched B" }, "anchor-b")
      await projection.read()
      const followed = await work(() => appendLaunch(ids.sessionId, ids.conversationId, "runtime-b", "anchor-b"))
      expect([launched, settled, followed].map(({ adds }) => adds)).toEqual([1, 0, 0])
      const actual = await blocks(followed.history)
      expect(actual).toEqual(await freshBlocks())
      expect(actual.slice(-4).map(rowId)).toEqual(["anchor-a", "runtime-a", "anchor-b", "runtime-b"])
    } finally {
      folds.mockRestore()
      await projection.dispose()
      tree.dispose()
    }
  })
})
