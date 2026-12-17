import { describe, expect, it } from "bun:test"
import { Schema } from "effect"
import { hydrateDerivedOutputRange } from "../../../../src/orchestration/app-service/projections/output/transcript-queries.js"
import { HydratedOutputRangeSchema } from "../../../../src/protocol/transcript/transcript-protocol-schemas.js"
import { Database } from "bun:sqlite"
import { join } from "node:path"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths.js"
import { attachProjectionFoldCache, openProjectionFoldCache } from "../../../../src/infra/substrate/projection/projection-fold-cache.js"
import { ProjectionPageError } from "../../../../src/infra/substrate/projection/projection-pages.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, CorruptEventRowError, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { SessionTranscriptProjection } from "../../../../src/orchestration/session/conversation/transcript/transcript-projection"
import { OutputProjector } from "../../../../src/infra/substrate/output/projector/output-projector"
import { readDisplaySeed } from "../../../../src/orchestration/session/conversation/transcript/branch-history-builder"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { isEmptyChat } from "../../../../src/orchestration/session/conversation-records/empty-chat"
import { durableBranchHasUserMessage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { openExistingTree, transcriptFixture, transcriptStores } from "./_transcript-projection-fixtures"
import {
  createToolResultDisplayMetaCursorReader,
  createToolResultDisplayMetaSetReader,
  readToolResultDisplayMeta,
} from "../../../../src/orchestration/session/conversation/transcript/tool-result-meta"
import { createMutationEvidenceRecovery } from "../../../../src/orchestration/session/history/mutation-evidence-recovery.js"
import { readMutationEvidenceFiles } from "../../../../src/infra/substrate/file-mutations/mutation-evidence.js"
import { resolveRetainedPatch } from "../../../../src/orchestration/session/metadata/catalog/session-change-sources.js"
import { countStateRequests, factsRead } from "../../../helpers/state-requests.js"

function recoveredReader() {
  return createMutationEvidenceRecovery(asAsyncEventReadSurface(store), asAsyncEventWriter(store)).reader
}

let baseDir: string
let store: LocalSqliteEventStore
const { appendSessionFact, createChat } = transcriptFixture(() => store, () => baseDir)
transcriptStores((nextStore, directory) => {
  store = nextStore
  baseDir = directory
})

describe("transcript auxiliary cursor readers", () => {
  it.each([3, 100])("retains command-only history and joins late output across %i notices and a reopen", async (later) => {
    const { sessionId, conversationId } = await createChat()
    const tree = await openExistingTree({ sessionId, conversationId, store })
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    const reader = counter.reader
    const manager = createSessionManager({ projectRoot: baseDir, executionCwd: baseDir, store })
    const chat = await manager.read(sessionId)
    const options = { sessionId, conversationId, store: reader, executionCwd: "/other" }
    const projection = new SessionTranscriptProjection(options)
    const id = "person-shell:adcac643-efd9-46b3-865c-4c6cc36e5809"
    const shell = "PowerShell"
    const command = { toolUseId: id, processId: "proc", description: "Get-Location", startedAtMs: 100 }
    try {
      await tree.appendMessage({ kind: "system", content: "notice", displayOnly: true })
      expect(await isEmptyChat(chat, reader)).toBe(true)
      const content = JSON.stringify({ shell, projectRoot: baseDir, command: command.description })
      await tree.appendMessage({ kind: "system", content, displayOnly: true }, id)
      expect(await isEmptyChat(chat, reader)).toBe(false)
      expect(await durableBranchHasUserMessage(options)).toBe(true)
      expect(await tree.captureRawLiveMessages()).toEqual([])
      appendSessionFact(sessionId, { type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: { ...command, state: "running" } })
      await tree.appendMessages(Array.from({ length: later }, () => ({ kind: "system" as const, content: "after", displayOnly: true })))
      const history = await projection.read()
      expect(history?.indexOf(`tool:${id}`)).toBe(1)
      expect(await history?.readBlock(1)).toMatchObject({
        kind: "tool", id, name: "bash", status: "completed", background: true, timestamp: 100, executionCwd: baseDir,
        presentation: { name: `You · ${shell}`, detail: "Get-Location" }, personShell: { shell },
      })
      expect((await readDisplaySeed(history, 1)).watchCommands).toMatchObject([{ index: 1, block: { id } }])
      counter.take()
      appendSessionFact(sessionId, { type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: { ...command, state: "settled", status: "stopped", settledAtMs: 200 } })
      const stopped = await projection.read()
      expect(await stopped?.readBlock(1)).toMatchObject({ endedAt: 200, personShell: { outcome: "stopped" } })
      // Read only the change and this command's two records, not the intervening notices.
      expect(factsRead(counter.take())).toBe(3)
      const between = await readDisplaySeed(stopped, 1)
      const output = new OutputProjector({ executionCwd: baseDir, onChange: () => {} })
      output.seedBlocks(between.tail, between.blockCount - between.tail.length, between.watchCommands)
      output.drainChanges()
      output.apply({ type: "tool-execution-output-recorded", toolUseId: id, output: "retained" })
      expect(output.drainChanges().changes).toMatchObject([
        { kind: "upsert", index: 1, block: { id, content: "retained", personShell: { outcome: "stopped" } } },
      ])
      appendSessionFact(sessionId, { type: "tool.execution_output.recorded", version: 1, actor: "flywheel", payload: { toolUseId: id, output: "retained" } })
      const settled = await projection.read()
      expect(await settled?.readBlock(1, { omitLargeBodies: true })).toMatchObject({ id, content: "retained", endedAt: 200 })
      expect((await readDisplaySeed(settled, 1)).watchCommands).toBeUndefined()
    } finally {
      tree.dispose()
      await projection.dispose()
    }
    const reopened = new SessionTranscriptProjection(options)
    try {
      const history = await reopened.read()
      expect(history?.blockCount).toBe(later + 2)
      expect(await history?.readBlock(1)).toMatchObject({ id, content: "retained", personShell: { shell, outcome: "stopped" }, executionCwd: baseDir })
    } finally {
      await reopened.dispose()
    }
  })

  it("pages a watch independently of its notices and resumes its delivered count beyond the display seed", async () => {
    const { sessionId, conversationId } = await createChat()
    const tree = await openExistingTree({ sessionId, conversationId, store })
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    const projection = new SessionTranscriptProjection({ sessionId, conversationId, store: counter.reader, executionCwd: baseDir })
    const record = { toolUseId: "watch-call", processId: "proc", description: "tail", watch: true, startedAtMs: 1 }
    try {
      await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: record.toolUseId, name: "bash", input: { command: "tail", watch: true } }] })
      await tree.appendMessage({ kind: "toolResult", toolUseId: record.toolUseId, content: [{ type: "text", text: "started" }] })
      appendSessionFact(sessionId, { type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: { ...record, state: "running" } })
      const initial = await projection.read()
      expect(await initial?.readBlock(0)).toMatchObject({ watchCommand: { processId: "proc", lineCount: 0 } })
      const counts = []
      for (let index = 1; index <= 3; index++) {
        await tree.appendMessage({ kind: "user", origin: "system", content: "<watch_event><description>tail</description><output>\na\nb\n</output></watch_event>" }, `watch:proc:${index}`)
        counter.take()
        const history = await projection.read()
        expect(await history?.readBlock(index)).toMatchObject({ watch: { toolUseId: "watch-call", lineCount: index * 2 } })
        counts.push(factsRead(counter.take()))
      }
      expect(new Set(counts).size).toBe(1)
      await tree.appendMessage({ kind: "assistant", content: "unrelated" })
      const prior = await projection.read()
      if (!prior) throw new Error("Expected watch history")
      const output = new OutputProjector({ executionCwd: baseDir, onChange: () => {} })
      const seed = await readDisplaySeed(prior, 1)
      output.seedBlocks(seed.tail, seed.blockCount - seed.tail.length, seed.watchCommands)
      output.drainChanges()
      output.apply({ type: "push-system-message", id: "watch:proc:4", message: "c", timestamp: 4, watch: { kind: "event", processId: "proc", description: "tail" } })
      expect(output.getBlocks().at(-1)).toMatchObject({ watch: { toolUseId: "watch-call", lineCount: 7 } })
      expect(output.drainChanges().changes).toMatchObject([
        { kind: "upsert", index: 0, block: { id: "watch-call", watchCommand: { lineCount: 7 } } },
        { kind: "insert", index: 5 },
      ])
      output.apply({ type: "tool-execution-output-recorded", toolUseId: "watch-call", output: "retained output" })
      expect(output.drainChanges().changes).toMatchObject([{ kind: "upsert", index: 0, block: { content: "retained output" } }])
      appendSessionFact(sessionId, { type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: { ...record, state: "settled", status: "completed", settledAtMs: 55 } })
      await tree.appendMessage({ kind: "user", origin: "system", content: "<watch_ended><description>tail</description><summary>Done.</summary><dropped_events>2</dropped_events></watch_ended>" }, "watch:proc:end")
      const settled = await projection.read()
      if (!settled) throw new Error("Expected settled history")
      const readPage = async (entryId: string) => Schema.decodeUnknownSync(HydratedOutputRangeSchema)(
        await hydrateDerivedOutputRange(settled, { anchor: { kind: "around", entryId }, maxBlocks: 1, maxBytes: 4096 }),
        { onExcessProperty: "error" },
      )
      expect(await readPage("watch-call")).toMatchObject({ blocks: [{ endedAt: 55, watchCommand: { lineCount: 6, dropped: 2, outcome: "Done." } }] })
      expect(await readPage("watch:proc:end")).toMatchObject({ blocks: [{ message: "Done.", watch: { toolUseId: "watch-call", lineCount: 6 } }] })
      expect((await readDisplaySeed(settled, 1)).watchCommands).toBeUndefined()
      expect(await prior.readBlock(0)).toMatchObject({ watchCommand: { lineCount: 6 } })
      expect(await initial?.readBlock(0)).toMatchObject({ watchCommand: { lineCount: 0 } })
    } finally {
      tree.dispose()
      await projection.dispose()
    }
  })

  it("isolates corrupt tool-source rows to the selected session", async () => {
    const sources = createToolResultDisplayMetaSetReader(asAsyncEventReadSurface(store))
    appendSessionFact("healthy", {
      type: "tool.execution_output.recorded", version: 1, actor: "flywheel",
      payload: { toolUseId: "tool", output: "kept" },
    })
    await sources.replay(["healthy"])
    appendSessionFact("damaged", { type: "tool.result.recorded", version: 1, actor: "flywheel", payload: {} })
    const db = new Database(resolveEventStoreDbFile(baseDir))
    try {
      db.run("update event set payload = '{' where aggregate_id = ?", ["session:damaged"])
    } finally { db.close() }
    expect((await sources.replay(["healthy"])).get("healthy")?.sources.size).toBe(1)
    await expect(sources.replay(["damaged"])).rejects.toBeInstanceOf(CorruptEventRowError)
    expect((await sources.replay(["healthy"])).get("healthy")?.sources.size).toBe(1)
  })

  it.each([2, 20])("shares one advancing source cursor across changing subsets of %i children", async (children) => {
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    const sources = createToolResultDisplayMetaSetReader(counter.reader)
    const ids = Array.from({ length: children }, (_, index) => `child-${index}`)
    for (const id of ids) {
      for (let index = 0; index < children; index++) appendSessionFact(id, {
        type: "tool.execution_output.recorded", version: 1, actor: "flywheel",
        payload: { toolUseId: `tool-${index}`, output: "output" },
      })
      await sources.replay([id])
    }
    counter.take()
    appendSessionFact(ids[0]!, {
      type: "tool.execution_output.recorded", version: 1, actor: "flywheel",
      payload: { toolUseId: "latest", output: "new output" },
    })
    const caughtUp = await sources.replay(ids)
    expect(caughtUp.get(ids[0]!)?.sources.size).toBe(children + 1)
    const requests = counter.take()
    expect(factsRead(requests)).toBe(1)
    expect(requests.length).toBeLessThanOrEqual(1)
    await createToolResultDisplayMetaSetReader(counter.reader).replay(ids.slice(1))
    expect(factsRead(counter.take())).toBe(0)
  })

  it.each([2, 20])("seeds a named session from its own facts only, beside %i unrelated sessions", async (others) => {
    const toolFact = (toolUseId: string) => ({ type: "tool.execution_output.recorded", version: 1, actor: "flywheel" as const, payload: { toolUseId, output: "output" } })
    for (let session = 0; session < others; session++) {
      for (let index = 0; index < 5; index++) appendSessionFact(`unrelated-${session}`, toolFact(`tool-${index}`))
    }
    for (let index = 0; index < 3; index++) appendSessionFact("named", toolFact(`tool-${index}`))
    const counter = countStateRequests(asAsyncEventReadSurface(store))
    const sources = createToolResultDisplayMetaSetReader(counter.reader)
    expect((await sources.replay(["named"])).get("named")?.sources.size).toBe(3)
    expect(factsRead(counter.take())).toBe(3)
    for (let session = 0; session < others; session++) appendSessionFact(`unrelated-${session}`, toolFact("later"))
    appendSessionFact("named", toolFact("later"))
    expect((await sources.replay(["named"])).get("named")?.sources.size).toBe(4)
    // The cursor reads each new tool fact once; no unrelated session is indexed or seeded.
    expect(factsRead(counter.take())).toBe(others + 1)
  })

  it.each([3, 300])("restores %i nested sources across builds and folds only late results", async (count) => {
    const sessionId = "nested"
    const context = { presentation: "execute" as const, executionCwd: baseDir, idSuffix: "" }
    const input = (toolUseId: string, timestamp: number, parentToolUseId?: string) => store.append({
      aggregateId: `session:${sessionId}`, sessionId, timestamp, type: "tool.input.completed", version: 1, actor: "agent",
      payload: {
        toolUseId, toolName: parentToolUseId ? "bash" : "code", input: { command: "echo ready" },
        inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool",
        childHasOwnViewport: false, ...(parentToolUseId ? { parentToolUseId } : {}),
      },
    })
    input("parent", 1)
    for (let index = 0; index < count; index++) input(`call-${index}`, index + 3, "parent")
    appendSessionFact(sessionId, {
      type: "tool.background_command.recorded", version: 1, actor: "flywheel",
      payload: { toolUseId: "call-0", processId: "proc", description: "tail", watch: true, startedAtMs: 1, state: "running" },
    })
    const path = join(baseDir, "folds.sqlite")
    const local = asAsyncEventReadSurface(store)
    const first = { ...local }
    const saved = Promise.withResolvers<void>()
    const cache = openProjectionFoldCache(path, "first", { quietMs: 0, onPageSave: () => saved.resolve() })
    try {
      attachProjectionFoldCache([first], cache, "executor")
      await createToolResultDisplayMetaCursorReader(first, sessionId).replay()
      await saved.promise
    } finally { cache.close() }

    const counter = countStateRequests({ ...local })
    const reopened = openProjectionFoldCache(path, "second")
    try {
      attachProjectionFoldCache([counter.reader], reopened, "executor")
      const cursor = createToolResultDisplayMetaCursorReader(counter.reader, sessionId)
      const restored = await cursor.replay()
      expect(factsRead(counter.take())).toBe(0)
      expect(restored.watchCommands.get("call-0")).toMatchObject({ processId: "proc" })
      expect([...restored.changedParentsSince(restored.childLayoutPosition - 1)]).toEqual(["parent"])
      expect(restored.sessionChildren(context).totalCount).toBe(1)
      const children = restored.children("parent", context)
      expect(children.blockCount).toBe(count)
      expect(children.blockId(count - 1)).toBe(`tool:call-${count - 1}`)
      expect(factsRead(counter.take())).toBe(0)
      appendSessionFact(sessionId, {
        type: "tool.result.recorded", version: 1, actor: "flywheel",
        payload: { toolUseId: "call-1", outcome: "ok", content: "ready", contentPreview: "ready", parentToolUseId: "parent" },
      })
      const settled = await cursor.replay()
      expect(factsRead(counter.take())).toBe(1)
      expect(settled.parentPositions.get("parent")).toBe(settled.position)
      expect([...settled.changedParentsSince(restored.childLayoutPosition)]).toEqual([])
      expect(settled.children("parent", context).blockCount).toBe(count)
      expect(await settled.children("parent", context).readBlock(1)).toMatchObject({ content: "ready" })
      expect(factsRead(counter.take())).toBe(2)
      expect(await settled.sessionActivity(context).readBlock(0)).toMatchObject({ id: `call-${count - 1}` })
      counter.take()
      input("earlier", 2, "parent")
      input("equal", 3, "parent")
      const advanced = await cursor.replay()
      expect(factsRead(counter.take())).toBe(2)
      expect([...advanced.changedParentsSince(restored.childLayoutPosition)]).toEqual(["parent"])
      expect(advanced.childrenByParent.get("parent")?.slice(0, 3).map((source) => source.toolUseId)).toEqual(["earlier", "call-0", "equal"])
      expect([...restored.sources]).toHaveLength(count + 1)
      expect(restored.childrenByParent.get("parent")?.[1]?.positions).toHaveLength(1)
      expect(restored.children("parent", context).blockId(0)).toBe("tool:call-0")
      expect(await children.readBlock(1)).toMatchObject({ status: "pending" })
    } finally { reopened.close() }
  })

  it("seeds a session whose saved sources are damaged into new pages that the next open restores", async () => {
    const sessionId = "repaired"
    const context = { presentation: "execute" as const, executionCwd: baseDir, idSuffix: "" }
    const input = (toolUseId: string, timestamp: number, parentToolUseId?: string) => store.append({
      aggregateId: `session:${sessionId}`, sessionId, timestamp, type: "tool.input.completed", version: 1, actor: "agent",
      payload: {
        toolUseId, toolName: parentToolUseId ? "bash" : "code", input: { command: "echo ready" },
        inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool",
        childHasOwnViewport: false, ...(parentToolUseId ? { parentToolUseId } : {}),
      },
    })
    input("parent", 1)
    for (let index = 0; index < 40; index++) input(`call-${index}`, index + 2, "parent")
    const path = join(baseDir, "folds.sqlite")
    const local = asAsyncEventReadSurface(store)
    const counted = () => countStateRequests({ ...local })
    const open = async (build: string, use: (reader: ReturnType<typeof counted>, saved: Promise<void>) => Promise<void>) => {
      const counter = counted()
      const saved = Promise.withResolvers<void>()
      const cache = openProjectionFoldCache(path, build, { quietMs: 0, onPageSave: () => saved.resolve() })
      try {
        attachProjectionFoldCache([counter.reader], cache, "executor")
        await use(counter, saved.promise)
      } finally { cache.close() }
    }
    await open("first", async ({ reader }, saved) => {
      await createToolResultDisplayMetaCursorReader(reader, sessionId).replay()
      await saved
    })
    const damage = new Database(path)
    try {
      damage.run("update page_block set body = x'00' where hash not in (select hash from page_root where owner = '')")
    } finally { damage.close() }

    await open("second", async ({ reader, take }, saved) => {
      const cursor = createToolResultDisplayMetaCursorReader(reader, sessionId)
      const damaged = await cursor.replay()
      expect(() => damaged.children("parent", context)).toThrow(ProjectionPageError)
      take()
      expect((await cursor.replay()).children("parent", context).blockCount).toBe(40)
      expect(factsRead(take())).toBe(41)
      await saved
    })
    await open("third", async ({ reader, take }) => {
      expect((await createToolResultDisplayMetaCursorReader(reader, sessionId).replay()).children("parent", context).blockCount).toBe(40)
      expect(factsRead(take())).toBe(0)
    })
  })

  it("retains per-source positions and resolves only selected metadata", async () => {
    const sessionId = "tool-meta-session"
    const cursor = createToolResultDisplayMetaCursorReader(asAsyncEventReadSurface(store), sessionId)
    const empty = await cursor.replay()
    expect(empty.position).toBe(0)
    appendSessionFact(sessionId, {
      type: "tool.result.recorded",
      version: 1,
      actor: "flywheel",
      payload: { toolUseId: "ignored", outcome: "error", details: { diff: "unused" } },
    })
    const first = await cursor.replay()
    const position = first.sources.get("ignored")?.position
    if (position === undefined) throw new Error("Missing ignored source position")
    expect(first.position).toBe(position)
    expect(empty.position).toBe(0)
    expect(position).toBeGreaterThan(0)
    const unchanged = await cursor.replay()
    expect(unchanged.sources.get("ignored")?.position).toBe(position)
    expect(await unchanged.readMeta(unchanged.sources.get("ignored"))).toBeUndefined()

    appendSessionFact(sessionId, {
      type: "tool.result.recorded",
      version: 1,
      actor: "flywheel",
      payload: { toolUseId: "tool-1", outcome: "ok", details: { diff: "-a\n+b", filetype: "text", resultAction: "updated" } },
    })
    appendSessionFact(sessionId, {
      type: "tool.execution_output.recorded",
      version: 1,
      actor: "flywheel",
      payload: { toolUseId: "tool-1", output: "output" },
    })
    const caughtUp = await cursor.replay()
    const toolPosition = caughtUp.sources.get("tool-1")?.position
    if (toolPosition === undefined) throw new Error("Missing tool source position")

    expect(toolPosition).toBeGreaterThan(position)
    expect(caughtUp.position).toBe(toolPosition)
    expect(first.position).toBe(position)
    const meta = await caughtUp.readMeta(caughtUp.sources.get("tool-1"))
    expect(meta).toMatchObject({ diff: "-a\n+b", filetype: "text", resultAction: "updated", executionOutput: "output" })
    expect(meta).toEqual((await readToolResultDisplayMeta(asAsyncEventReadSurface(store), sessionId)).get("tool-1"))
    const reread = await cursor.replay()
    expect(reread.position).toBe(toolPosition)
    expect(reread.sources.get("tool-1")?.position).toBe(toolPosition)
  })

  it("ignores retired Code result details while preserving ordinary execution output", async () => {
    const sessionId = "code-meta-session"
    appendSessionFact(sessionId, {
      type: "tool.execution_output.recorded",
      version: 1,
      actor: "flywheel",
      payload: { toolUseId: "code-1", output: "ordinary output" },
    })
    appendSessionFact(sessionId, {
      type: "tool.result.recorded",
      version: 1,
      actor: "flywheel",
      payload: {
        toolUseId: "code-1",
        outcome: "ok",
        details: { containerKind: "code", source: "retired", result: { ok: true } },
      },
    })

    expect((await readToolResultDisplayMeta(asAsyncEventReadSurface(store), sessionId)).get("code-1")).toEqual({ executionOutput: "ordinary output" })
  })

  it("uses canonical mutation metadata when a durable fact also has legacy diffs", async () => {
    const sessionId = "dual-tool-meta-session"
    const mutation = { version: 1 as const, files: [], omissions: [{ path: ".env", reason: "sensitive" as const }] }
    appendSessionFact(sessionId, {
      type: "tool.result.recorded",
      version: 1,
      actor: "flywheel",
      payload: {
        toolUseId: "legacy-edit",
        outcome: "ok",
        details: {
          files: [{ path: ".env", diff: "-TOKEN=old\n+TOKEN=new", filetype: "text" }],
          mutation,
        },
      },
    })

    const reader = recoveredReader()
    const meta = (await readToolResultDisplayMeta(reader, sessionId)).get("legacy-edit")
    expect(meta).toEqual({ mutationEvidence: expect.objectContaining({ omissions: 1, retainedFiles: 0 }) })
    const files = await readMutationEvidenceFiles(meta!.mutationEvidence!, 0, 10, hash => reader.readSessionContentNode!(sessionId, hash))
    expect(files.kind === "available" ? files.files : []).toEqual([{ kind: "omitted", path: ".env", displayPath: ".env", reason: "sensitive" }])
  })

  it("keeps the edits a failed shell command landed, and nothing for a failed edit that published none", async () => {
    const sessionId = "failed-edits-tool-meta-session"
    const mutation = { version: 1 as const, files: [{ path: "a.ts", change: "modified" as const, unifiedDiff: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n" }], omissions: [] }
    const notApplied = [{ path: "c.ts", reason: "the command deleted it" }]
    appendSessionFact(sessionId, { type: "tool.result.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "timed-out-bash", outcome: "error", details: { background: false, exitCode: 124, durationMs: 5, mutation, conflictMarkers: ["a.ts"], notApplied } } })
    appendSessionFact(sessionId, { type: "tool.result.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "failed-edit", outcome: "error", details: { diff: "-a\n+b", filetype: "text" } } })

    const reader = recoveredReader()
    const meta = await readToolResultDisplayMeta(reader, sessionId)

    const evidence = meta.get("timed-out-bash")?.mutationEvidence
    expect(meta.get("timed-out-bash")).toEqual({ mutationEvidence: expect.objectContaining({ applied: 1, retainedFiles: 1, notApplied: 1, conflictMarkers: 1 }) })
    if (!evidence) throw new Error("Missing evidence")
    const files = await readMutationEvidenceFiles(evidence, 0, 10, hash => reader.readSessionContentNode!(sessionId, hash))
    if (files.kind !== "available") throw new Error("Missing files")
    const first = files.files[0]
    if (first?.kind !== "display" || first.file.patch.kind !== "retained") throw new Error("Missing display patch")
    expect(first.file.conflictMarkers).toBe(true)
    expect(await resolveRetainedPatch(reader, sessionId, { kind: "evidence", evidence: first.file })).toEqual({ kind: "patch", unifiedDiff: mutation.files[0]!.unifiedDiff })
    expect(files.files[1]).toEqual({ kind: "not_applied", ...notApplied[0]! })
    expect(meta.get("failed-edit")).toBeUndefined()
  })

  it("reads the legacy conflicts of an earlier edits command, from its result and from its settled record, as files it did not apply", async () => {
    // Before conflict markers, `conflicts` named the files a mutating command refused to publish.
    const sessionId = "legacy-conflicts-tool-meta-session"
    appendSessionFact(sessionId, { type: "tool.result.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "foreground-bash", outcome: "ok", details: { background: false, exitCode: 0, durationMs: 5, conflicts: ["b.ts"] } } })
    appendSessionFact(sessionId, { type: "tool.execution_output.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "background-bash", output: "", conflicts: ["b.ts"] } })

    const meta = await readToolResultDisplayMeta(recoveredReader(), sessionId)

    const notApplied = [{ path: "b.ts", reason: "project changed while the command ran" }]
    expect(meta.get("foreground-bash")).toEqual({ exitCode: 0, mutationEvidence: expect.objectContaining({ notApplied: 1, samples: notApplied.map(file => ({ kind: "not_applied", ...file })) }) })
    expect(meta.get("background-bash")).toEqual({ executionOutput: "", mutationEvidence: expect.objectContaining({ notApplied: 1, samples: notApplied.map(file => ({ kind: "not_applied", ...file })) }) })
  })

  it("marks a malformed historical artifact as a degraded fact instead of publishing decoration", async () => {
    const sessionId = "malformed-tool-meta-session"
    appendSessionFact(sessionId, {
      type: "tool.result.recorded",
      version: 1,
      actor: "flywheel",
      payload: {
        toolUseId: "broken-memory",
        outcome: "ok",
        details: { mutation: { version: 2, files: [], omissions: [] } },
      },
    })

    const reader = recoveredReader()
    const slice = await reader.readSlice({ sessionId, types: ["tool.result.recorded"] }, true)
    expect(slice.facts).toHaveLength(1)
    expect(slice.facts[0]).toBeInstanceOf(CorruptEventRowError)
    await expect(readToolResultDisplayMeta(reader, sessionId)).rejects.toThrow("Mutation evidence is unavailable")
  })

  it("keeps a legacy private-reach omission distinct from a result without an artifact", async () => {
    const sessionId = "legacy-tool-meta-session"
    appendSessionFact(sessionId, {
      type: "tool.result.recorded",
      version: 1,
      actor: "flywheel",
      payload: { toolUseId: "no-artifact", outcome: "ok", details: { diff: "-a\n+b", filetype: "text" } },
    })
    const legacy = { version: 1 as const, files: [], omissions: [{ path: "USER.md", reason: "private_reach" as const }] }
    appendSessionFact(sessionId, {
      type: "tool.result.recorded",
      version: 1,
      actor: "flywheel",
      payload: { toolUseId: "legacy-omission", outcome: "ok", details: { mutation: legacy } },
    })

    const reader = recoveredReader()
    const meta = await readToolResultDisplayMeta(reader, sessionId)

    expect(meta.get("no-artifact")).toMatchObject({ diff: "-a\n+b", filetype: "text" })
    expect(meta.get("no-artifact")?.mutationEvidence).toBeUndefined()
    const evidence = meta.get("legacy-omission")?.mutationEvidence
    if (!evidence) throw new Error("Missing omission evidence")
    const files = await readMutationEvidenceFiles(evidence, 0, 10, hash => reader.readSessionContentNode!(sessionId, hash))
    expect(files.kind === "available" ? files.files : []).toEqual([{ kind: "omitted", path: "USER.md", displayPath: "USER.md", reason: "private_reach" }])
  })

  it("omits an undecodable tool-result decoration and advances its cursor", async () => {
    const sessionId = "undecodable-tool-meta-session"
    let reads = 0
    const reader = {
      ...store,
      read: (...args: Parameters<LocalSqliteEventStore["read"]>) => {
        if (args[0]?.positions === undefined) reads += 1
        return store.read(...args)
      },
      readTolerant: (...args: Parameters<LocalSqliteEventStore["readTolerant"]>) => {
        if (args[0]?.positions === undefined) reads += 1
        return store.readTolerant(...args)
      },
    }
    appendSessionFact(sessionId, { type: "tool.result.recorded", version: 1, actor: "flywheel", payload: {} })
    appendSessionFact(sessionId, { type: "tool.execution_output.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "readable", output: "kept" } })
    const cursor = createToolResultDisplayMetaCursorReader(asAsyncEventReadSurface(reader), sessionId)

    const first = await cursor.replay()
    const second = await cursor.replay()

    expect(await first.readMeta(first.sources.get("readable"))).toEqual({ executionOutput: "kept" })
    expect(await second.readMeta(second.sources.get("readable"))).toEqual((await readToolResultDisplayMeta(asAsyncEventReadSurface(store), sessionId)).get("readable"))
    expect(reads).toBe(1)
    expect(second.sources.size).toBe(1)
    appendSessionFact(sessionId, { type: "tool.execution_output.recorded", version: 1, actor: "flywheel", payload: { toolUseId: "readable", output: "updated" } })
    const advanced = await cursor.replay()
    expect(await advanced.readMeta(advanced.sources.get("readable"))).toEqual({ executionOutput: "updated" })
    expect(reads).toBe(2)
  })

  it("reads a group child again after a failed source read", async () => {
    const sessionId = "group-child-session"
    appendSessionFact(sessionId, {
      type: "tool.input.completed",
      version: 1,
      actor: "agent",
      payload: {
        toolUseId: "child-1", toolName: "read", input: { path: "file" }, parentToolUseId: "parent",
        inputBytes: 2, inputSha256: "sha", inputPreview: "{}", executionMode: "foreground", traceKind: "tool", childHasOwnViewport: false,
      },
    })
    const surface = asAsyncEventReadSurface(store)
    let failures = 1
    const failOnce = <T>(read: () => Promise<T>): Promise<T> => failures-- > 0 ? Promise.reject(new Error("state read refused")) : read()
    const reader = {
      ...surface,
      readSlice: (...args: Parameters<typeof surface.readSlice>) => args[0].positions ? failOnce(() => surface.readSlice(...args)) : surface.readSlice(...args),
      readPage: (...args: Parameters<typeof surface.readPage>) => args[0].positions ? failOnce(() => surface.readPage(...args)) : surface.readPage(...args),
    }
    const context = { executionCwd: baseDir, idSuffix: "", presentation: "container" as const }
    const children = (await createToolResultDisplayMetaCursorReader(reader, sessionId).replay()).children("parent", context)

    await expect(Promise.resolve(children.readBlock(0))).rejects.toThrow("state read refused")
    expect(await children.readBlock(0)).toEqual(await (await createToolResultDisplayMetaCursorReader(surface, sessionId).replay()).children("parent", context).readBlock(0))
  })
})
