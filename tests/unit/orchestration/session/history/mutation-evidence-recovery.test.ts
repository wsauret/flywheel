import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { temporaryDirectories } from "../../../../helpers/directories.js"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, asAsyncEventWriter, CorruptEventRowError, type StoredFact } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { buildMutationDiff, type MutationDiff } from "../../../../../src/infra/substrate/file-mutations/mutation-diff.js"
import { readMutationEvidenceFiles } from "../../../../../src/infra/substrate/file-mutations/mutation-evidence.js"
import { MutationEvidenceSchema } from "../../../../../src/infra/substrate/file-mutations/mutation-evidence-schema.js"
import { ManagedRuntime, Schema } from "effect"
import { Database } from "bun:sqlite"
import { createMutationEvidenceRecovery } from "../../../../../src/orchestration/session/history/mutation-evidence-recovery.js"
import { parseStoredSessionRuntimeFact } from "../../../../../src/infra/substrate/runtime-facts/runtime-fact-parser.js"
import { parseConversationTreeFact } from "../../../../../src/orchestration/session/conversation/conversation-facts.js"
import { parseFileMutationFact } from "../../../../../src/orchestration/session/file-mutations/file-mutation-facts.js"
import { resolveRetainedPatch } from "../../../../../src/orchestration/session/metadata/catalog/session-change-sources.js"
import { row, timestamp } from "../_session-change-fixtures.js"
import { encodeProjectStateResponse } from "../../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { extractContent } from "../../../../../src/infra/substrate/runtime-facts/tool-content.js"
import { hydrateToolContentFact } from "../../../../../src/infra/substrate/store/tool-content-hydration.js"
import { EventReaderService, EventStoreLive, EventStoreService, LocalEventStoreService } from "../../../../../src/infra/substrate/store/event-store-effect.js"
import { closeFixtures, fixture as stateChannelFixture } from "../../app-service/_project-state-worker-fixture.js"
import { asRecord } from "../../../../../src/infra/guards/record.js"

const directory = temporaryDirectories()
const stores: ReturnType<typeof createSqliteEventStore>[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })
afterEach(closeFixtures)

function fixture() {
  const path = join(directory("mutation-recovery-"), "facts.sqlite")
  const store = createSqliteEventStore(path)
  stores.push(store)
  const reader = asAsyncEventReadSurface(store)
  const recovery = createMutationEvidenceRecovery(reader, asAsyncEventWriter(store))
  return { store, path, reader: recovery.reader, recovery }
}

const mutation = buildMutationDiff([{ path: "/root/a", before: { kind: "text", text: "old\n" }, after: { kind: "text", text: "new\n" } }])
const endpoint = (text: string) => ({ bytes: Buffer.byteLength(text), sha256: new Bun.CryptoHasher("sha256").update(text).digest("hex"), preview: text })
const changed = {
  mutationId: "m", path: "/root/a", displayPath: "a", changeKind: "modified",
  before: endpoint("old\n"), after: endpoint("new\n"), toolUseId: "tool",
}
function value(fact: StoredFact | CorruptEventRowError): StoredFact {
  if (fact instanceof Error) throw fact
  expect(encodeProjectStateResponse({ id: 1, result: { kind: "fact-slice", facts: [fact], contentRows: [], encodedBytes: 0 } }).byteLength).toBeLessThan(65_536)
  return fact
}

describe("state-local mutation evidence recovery", () => {
  test("joins historical Undo endpoints once per selected recovery batch", async () => {
    const { store } = fixture()
    for (let index = 0; index < 8; index++) {
      const mutationId = `undo-${index}`
      store.append(row(index * 2 + 1, "file.changed", { ...changed, mutationId }, 2))
      store.append(row(index * 2 + 2, "file.artifact.recorded", {
        mutationId, artifactId: `artifact-${index}`, ownerKind: "runtime", ownerId: mutationId,
        artifactKind: "mutation_diff", path: "/root/a", mutation,
      }, 3))
    }
    const raw = asAsyncEventReadSurface(store)
    let endpointReads = 0
    const reader = createMutationEvidenceRecovery({
      ...raw, async readSlice(query, tolerant) {
        if (query.types?.includes("file.changed")) endpointReads++
        return raw.readSlice(query, tolerant)
      },
    }, asAsyncEventWriter(store)).reader
    const selected = await reader.readSlice({ sessionId: "s", types: ["file.artifact.recorded"] })
    expect(selected.facts).toHaveLength(8)
    expect(selected.facts.every(fact => !(fact instanceof Error) && fact.version === 4)).toBe(true)
    expect(endpointReads).toBe(1)
  })
  test("local composition shares the canonical channel view while retaining the raw connection and service identity", async () => {
    const channel = await stateChannelFixture()
    const original = channel.store.append(row(1, "tool.result.recorded", { toolUseId: "t", outcome: "ok", details: { mutation } }))
    let factoryCalls = 0
    let reads = 0
    let stages = 0
    let recovery: ReturnType<typeof createMutationEvidenceRecovery> | undefined
    const runtime = ManagedRuntime.make(EventStoreLive(channel.path, (raw, writer) => {
      factoryCalls += 1
      const observed = {
        ...raw,
        readSlice: (...args: Parameters<typeof raw.readSlice>) => { reads += 1; return raw.readSlice(...args) },
        readPage: (...args: Parameters<typeof raw.readPage>) => { reads += 1; return raw.readPage(...args) },
      }
      recovery = createMutationEvidenceRecovery(observed, {
        ...writer,
        async stageSessionContentNodes(sessionId, nodes) {
          stages += 1
          await writer.stageSessionContentNodes(sessionId, nodes)
        },
      })
      return recovery.reader
    }))
    try {
      const reader = await runtime.runPromise(EventReaderService)
      const state = await runtime.runPromise(EventStoreService)
      const raw = await runtime.runPromise(LocalEventStoreService)
      expect(reads).toBe(0)
      expect(stages).toBe(0)
      const current = row(2, "tool.result.recorded", { toolUseId: "current", outcome: "ok" }, 3)
      expect(await recovery!.normalizeFact(current)).toBe(current)
      expect(reads).toBe(0)
      expect(stages).toBe(0)
      expect(reader).toBe(state)
      expect(raw.read({ types: ["tool.result.recorded"] })).toEqual([original])
      const query = { aggregateId: "session:s", types: ["tool.result.recorded"] }
      const selected = await reader.readSlice(query)
      expect(selected.facts[0]).toMatchObject({ version: 3, payload: { details: { mutationEvidence: { retainedFiles: 1 } } } })
      expect(factoryCalls).toBe(1)
      expect((await channel.client.readSlice(query)).facts).toEqual(selected.facts)
      expect((await state.readPage(query, original.position, 0)).facts).toEqual(selected.facts)
      expect(await reader.readLatestByAggregateAndTypes(query.aggregateId, query.types)).toEqual(selected.facts.map(value))
      expect(value(selected.facts[0]!).payload).toEqual(JSON.parse((await reader.readLatestPayloadByAggregateAndType(query.aggregateId, query.types[0]!))!))
      expect(raw.read({ types: ["tool.result.recorded"] })).toEqual([original])
      expect(await reader.capturePosition()).toBe(original.position)
    } finally {
      await runtime.dispose()
    }
  })

  for (const version of [1, 2]) {
    for (const type of ["tool.result.recorded", "tool.execution_output.recorded"]) {
      test(`converts literal ${type} v${version} while retaining immutable identity and exact display bytes`, async () => {
        const { store, reader, recovery } = fixture()
        const text = "ordinary output\n".repeat(300)
        const ordinary = extractContent(text)
        if (ordinary.kind !== "reference") throw new Error("expected ordinary text reference")
        const payload = type === "tool.result.recorded"
          ? { toolUseId: "tool", outcome: "error", details: { mutation, filetype: "typescript" }, ...(version === 2 ? { content: ordinary.reference, parentToolUseId: "parent" } : {}) }
          : { toolUseId: "tool", output: version === 2 ? ordinary.reference : "tail", mutation }
        const stored = store.append({ ...row(1, type, payload, version), ...(version === 2 ? { contentRows: [ordinary.row] } : {}) })
        const raw = store.readLatestPayloadByAggregateAndType("session:s", type)
        const recovered = value(await recovery.normalizeFact(stored))
        expect(recovered).toMatchObject({ id: stored.id, seq: stored.seq, position: stored.position, aggregateId: stored.aggregateId, version: version === 1 ? 3 : 4 })
        parseStoredSessionRuntimeFact({ type, version: recovered.version, actor: recovered.actor, payload: recovered.payload })
        const details = type === "tool.result.recorded" ? recovered.payload.details : recovered.payload
        const summary = Schema.decodeUnknownSync(MutationEvidenceSchema)(asRecord(details)?.mutationEvidence)
        expect(Buffer.byteLength(JSON.stringify(recovered))).toBeLessThan(4096)
        const files = await readMutationEvidenceFiles(summary, 0, 10, hash => reader.readSessionContentNode!("s", hash))
        expect(files.kind).toBe("available")
        if (files.kind !== "available") throw new Error("unavailable files")
        const file = files.files[0]
        expect(file?.kind).toBe("display")
        if (file?.kind !== "display" || file.file.patch.kind !== "retained") throw new Error("missing patch")
        expect(file.file).not.toHaveProperty("before")
        expect(file.file).not.toHaveProperty("after")
        expect(await resolveRetainedPatch(reader, "s", { kind: "evidence", evidence: file.file })).toEqual({ kind: "patch", unifiedDiff: mutation.files[0]!.unifiedDiff })
        expect(store.readLatestPayloadByAggregateAndType("session:s", type)).toBe(raw)
        expect(store.currentPosition()).toBe(stored.position)
        expect(store.aggregateSeq("session:s")).toBe(stored.seq)
        if (version === 2) {
          const hydrated = hydrateToolContentFact(recovered, store.toolContent)
          expect(hydrated.version).toBe(3)
          expect(type === "tool.result.recorded" ? hydrated.payload.content : hydrated.payload.output).toBe(text)
          expect(hydrated.payload).toHaveProperty(type === "tool.result.recorded" ? "details.mutationEvidence" : "mutationEvidence")
        }
      })
    }
  }

  test("preserves sensitive omissions and exact retained-line remainders without granting display Undo authority", async () => {
    const { reader, recovery } = fixture()
    const old: MutationDiff = {
      version: 1, files: [{ ...mutation.files[0]!, omittedLines: 12 }],
      omissions: [{ path: "secret", reason: "sensitive" }, { path: "legacy", reason: "collection_over_budget" }],
    }
    const recovered = value(await recovery.normalizeFact(row(1, "tool.execution_output.recorded", { toolUseId: "t", output: "", mutation: old })))
    const summary = Schema.decodeUnknownSync(MutationEvidenceSchema)(recovered.payload.mutationEvidence)
    expect(summary).toMatchObject({ retainedFiles: 1, omissions: 3, unknownChanges: 2 })
    const page = await readMutationEvidenceFiles(summary, 0, 10, hash => reader.readSessionContentNode!("s", hash))
    if (page.kind !== "available") throw new Error("unavailable evidence")
    expect(page.files[0]).toMatchObject({ kind: "display", file: { omittedLines: 12 } })
    expect(page.files[1]).toEqual({ kind: "omitted", path: "secret", displayPath: "secret", reason: "sensitive" })
    expect(page.files[1]).not.toHaveProperty("file")
  })

  test("converts Undo artifacts using the matching file.changed endpoints, not fabricated endpoints", async () => {
    const { store, recovery, reader } = fixture()
    store.append(row(1, "file.changed", changed, 2))
    const old = store.append(row(2, "file.artifact.recorded", { mutationId: "m", artifactId: "artifact", ownerKind: "runtime", ownerId: "undo", artifactKind: "mutation_diff", path: "/root/a", mutation }, 3))
    const next = value(await recovery.normalizeFact(old))
    expect(next.version).toBe(4)
    const parsed = parseFileMutationFact({ type: next.type, version: next.version, actor: next.actor, payload: next.payload })
    if (parsed.type !== "file.artifact.recorded" || parsed.version !== 4) throw new Error("missing artifact")
    expect(parsed.payload.evidence).toMatchObject({ mutationId: "m", path: "/root/a", before: { bytes: 4, sha256: changed.before.sha256 }, after: { bytes: 4, sha256: changed.after.sha256 } })
    if (parsed.payload.evidence.patch.kind !== "retained") throw new Error("missing patch")
    expect(await resolveRetainedPatch(reader, "s", { kind: "evidence", evidence: parsed.payload.evidence })).toEqual({ kind: "patch", unifiedDiff: mutation.files[0]!.unifiedDiff })
    expect(store.read({ types: ["file.artifact.recorded"] })[0]).toEqual(old)
  })

  test("normalizes historical review notices in conversation entries without changing provider text or entry identity", async () => {
    const { recovery } = fixture()
    const reviewMutations = [{ name: "skill", action: "updated", reach: "project", mutation }]
    const original = row(2, "chat.entries.appended", { conversationId: "c", entries: [
      { id: "parent", parentId: null, timestamp, kind: "message", message: { kind: "user", content: "inspect" } },
      { id: "notice", parentId: "parent", timestamp, kind: "message", displayOnly: true, message: { kind: "system", content: "review complete", reviewMutations } },
    ] }, 3)
    const next = value(await recovery.normalizeFact(original))
    const parsed = parseConversationTreeFact({ type: next.type, version: next.version, actor: next.actor, payload: next.payload })
    expect(parsed).toMatchObject({ version: 7, payload: { entries: [
      { id: "parent", message: { content: "inspect" } },
      { id: "notice", parentId: "parent", displayOnly: true, message: { kind: "system", content: "review complete", mutationEvidence: { retainedFiles: 1 } } },
    ] } })
    expect(JSON.stringify(next)).not.toContain("unifiedDiff")
    expect(JSON.stringify(next)).not.toContain("reviewMutations")
  })

  test("repeated immutable reads reuse the same content rows and manifest root", async () => {
    const { store, path, recovery } = fixture()
    const old = store.append(row(1, "tool.result.recorded", { toolUseId: "t", outcome: "ok", details: { mutation } }))
    const first = value(await recovery.normalizeFact(old))
    const db = new Database(path, { readonly: true })
    try {
      const count = db.query("select count(*) as count from tool_content").get()
      const second = value(await recovery.normalizeFact(old))
      expect(second).toEqual(first)
      expect(db.query("select count(*) as count from tool_content").get()).toEqual(count)
    } finally { db.close() }
  })

  test("keeps unknown and malformed bytes local, exposes bounded gaps, and leaves other sessions writable", async () => {
    const { store, reader, recovery } = fixture()
    const old = { toolUseId: "tool", outcome: "error", details: { mutation: { wrong: "x".repeat(80_000) } } }
    const invalid = store.append(row(1, "tool.result.recorded", old))
    const gap = await recovery.normalizeFact(invalid)
    expect(gap).toBeInstanceOf(CorruptEventRowError)
    expect(Buffer.byteLength(JSON.stringify(gap))).toBeLessThan(2048)
    const unknown = await recovery.normalizeFact({ ...invalid, version: 100 })
    expect(unknown).toBeInstanceOf(CorruptEventRowError)
    store.append({ ...row(2, "test.fact", { valid: true }), aggregateId: "session:other", sessionId: "other" })
    expect((await reader.readSlice({ sessionId: "other" })).facts).toHaveLength(1)
  })
})
