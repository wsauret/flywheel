import { sessionHistoryMigrations } from "../../../../src/orchestration/workspace-state/migrations/session-history.js"
import { afterEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { join } from "node:path"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventWriter, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { holdQueuedUserInput, QUEUED_USER_INPUT_IN_FLIGHT_KIND, readWorkflowQueuedUserInputs } from "../../../../src/orchestration/session/conversation/queued-user-inputs"
import { ADDRESSED_WORKFLOW_MESSAGE_IN_FLIGHT_KIND, readAddressedWorkflowMessages } from "../../../../src/orchestration/session/conversation/addressed-workflow-messages"
import { ConversationTreeStorage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-storage"
import { createConversationTreeProjection } from "../../../../src/orchestration/session/conversation/conversation-projection"
import { extractTreeFactStorage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-content-extraction"
import { parseConversationTreeFact } from "../../../../src/orchestration/session/conversation/conversation-facts"
import { planStoredAttachment, readStoredImages, sessionContentReferencesIn } from "../../../../src/infra/substrate/stored-images"
import { createConversationMessageEntry } from "../../../../src/orchestration/session/conversation/tree/conversation-message-entry"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { createImageIds } from "../../../../src/orchestration/agent-runtime/llm/image-ids"
import { temporaryDirectories } from "../../../helpers/directories"

const temporary = temporaryDirectories()
const SESSION = "session-images"
const attachment = { marker: "[Image #1]", mediaType: "image/png", data: "iVBORw0KGgo=" }
const stores: LocalSqliteEventStore[] = []
afterEach(() => { for (const store of stores.splice(0)) store.close() })

function openStore() {
  const path = join(temporary("image-content-"), "events.sqlite")
  const store = createSqliteEventStore(path)
  stores.push(store)
  return { store, path }
}

function image(seed: number, bytes = 900_000) {
  return { type: "image" as const, mediaType: "image/png", data: Buffer.alloc(bytes * 3 / 4, seed).toString("base64").slice(0, bytes - 8) + seed.toString(16).padStart(8, "0") }
}

const toolUse = (id: string) => ({ kind: "assistant" as const, content: [{ type: "tool_use" as const, id, name: "read", input: {} }] })
const toolResult = (id: string, images: readonly ReturnType<typeof image>[]) => ({ kind: "toolResult" as const, toolUseId: id, content: [{ type: "text" as const, text: "images" }, ...images] })

function entriesFact(conversationId: string, version: 8, images: readonly ReturnType<typeof image>[]) {
  return { type: "chat.entries.appended" as const, version, actor: "flywheel" as const, payload: { conversationId, entries: [
    { kind: "message" as const, id: "u", parentId: null, timestamp: "2026-12-01T00:00:00.000Z", message: toolUse("tu") },
    { kind: "message" as const, id: "r", parentId: "u", timestamp: "2026-12-01T00:00:01.000Z", message: toolResult("tu", images) },
  ] } }
}

async function appendEntries(store: LocalSqliteEventStore, conversationId: string, toolUseId: string, images: readonly ReturnType<typeof image>[]) {
  const storage = await ConversationTreeStorage.create({ conversationId, sessionId: SESSION, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
  try {
    const outcome = await storage.appendEntries([
      { kind: "message", id: `${toolUseId}-u`, parentId: null, timestamp: "2026-12-01T00:00:00.000Z", message: toolUse(toolUseId) },
      { kind: "message", id: `${toolUseId}-r`, parentId: `${toolUseId}-u`, timestamp: "2026-12-01T00:00:01.000Z", message: toolResult(toolUseId, images) },
    ])
    expect(outcome.kind).not.toBe("notCommitted")
  } finally { storage.dispose() }
}

async function foldedImages(store: LocalSqliteEventStore, conversationId: string) {
  const state = await createConversationTreeProjection(asAsyncEventReadSurface(store), conversationId).replay()
  return Object.values(state.entriesById).flatMap((entry) => entry.kind === "message" && entry.message.kind === "toolResult" ? entry.message.content.filter((part) => part.type === "image") : [])
}

function counts(path: string) {
  const db = new Database(path, { readonly: true })
  try {
    const fact = db.query<{ version: number; bytes: number }, []>("select version, length(payload) as bytes from event where type = 'chat.entries.appended' order by position desc limit 1").get()
    const rows = db.query<{ n: number }, []>("select count(*) as n from tool_content").get()?.n ?? 0
    return { fact, rows }
  } finally { db.close() }
}

describe("conversation images in the session content tree", () => {
  test("a toolResult with 15 images of 0.9 MB stores one small version 9 fact, reads back byte-exact, and the same images again add no rows", async () => {
    const { store, path } = openStore()
    const images = Array.from({ length: 15 }, (_, index) => image(index))
    await appendEntries(store, "c-1", "tu-1", images)
    const first = counts(path)
    expect(first.fact?.version).toBe(9)
    expect(first.fact?.bytes).toBeLessThan(64 * 1024)
    expect(await foldedImages(store, "c-1")).toEqual(images)
    await appendEntries(store, "c-2", "tu-2", images)
    expect(counts(path).rows).toBe(first.rows)
  })

  test("a batch without images keeps its earlier version", async () => {
    const { store, path } = openStore()
    await appendEntries(store, "c-1", "tu-1", [])
    expect(counts(path).fact?.version).toBeLessThan(9)
  })

  // An earlier build must show such a launch as a gap, never as a launch without the words.
  test("a launch with the person's words takes version 10, also with an image, and no lower version stores it", async () => {
    const { store, path } = openStore()
    const launch = (personWords?: string) => ({ kind: "user" as const, content: [{ type: "text" as const, text: "Inspect" }, image(1, 400)],
      producer: { kind: "launch" as const, sessionId: "parent", toolUseId: "tool", name: "Parent", ...(personWords === undefined ? {} : { personWords }) } })
    const publish = (conversationId: string, message: ReturnType<typeof launch>) => {
      store.appendBatch(ConversationTreeStorage.prepareCreateWithEntries({ conversationId, sessionId: SESSION, createdAt: "2026-12-01T00:00:00.000Z",
        entries: [createConversationMessageEntry(message, "u", null, "2026-12-01T00:00:00.000Z")] }))
      return counts(path).fact?.version
    }
    expect([publish("c-plain", launch()), publish("c-words", launch("Fix login."))]).toEqual([9, 10])
    const tree = await tryOpenConversationTree({ conversationId: "c-words", sessionId: SESSION, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    const entry = await tree?.getEntry("u")
    tree?.dispose()
    expect(entry).toMatchObject({ message: launch("Fix login.") })
    const [stored] = store.read({ aggregateId: "conversation:c-words", types: ["chat.entries.appended"] })
    if (!stored) throw new Error("expected the stored launch")
    const at = (version: number) => ({ type: stored.type, version, actor: stored.actor, payload: stored.payload })
    expect(() => parseConversationTreeFact(at(10))).not.toThrow()
    for (const version of [6, 7, 8, 9]) expect(() => parseConversationTreeFact(at(version))).toThrow()
  })

  // An earlier build must show such a message as a gap, and it still reads every other session message.
  test("a message between agents of one workflow run takes version 11, and no lower version stores it", async () => {
    const { store, path } = openStore()
    const message = (sameWorkflowRun?: true) => ({ kind: "user" as const, content: "The id is a string.",
      producer: { kind: "session" as const, sessionId: "peer", conversationId: "peer-c", toolUseId: "tool", hop: 1, envelope: { name: "Peer", relation: "sibling" as const, waits: false, ...(sameWorkflowRun ? { sameWorkflowRun } : {}) } } })
    const publish = (conversationId: string, sent: ReturnType<typeof message>) => {
      store.appendBatch(ConversationTreeStorage.prepareCreateWithEntries({ conversationId, sessionId: SESSION, createdAt: "2026-12-01T00:00:00.000Z",
        entries: [createConversationMessageEntry(sent, "u", null, "2026-12-01T00:00:00.000Z")] }))
      return counts(path).fact?.version
    }
    expect([publish("c-sibling", message()), publish("c-run", message(true))]).toEqual([5, 11])
    for (const [conversationId, sent] of [["c-sibling", message()], ["c-run", message(true)]] as const) {
      const tree = await tryOpenConversationTree({ conversationId, sessionId: SESSION, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
      const entry = await tree?.getEntry("u")
      tree?.dispose()
      expect(entry?.kind === "message" && entry.message).toEqual(sent)
    }
    const [stored] = store.read({ aggregateId: "conversation:c-run", types: ["chat.entries.appended"] })
    if (!stored) throw new Error("expected the stored message")
    for (const version of [5, 6, 7, 8, 9, 10]) expect(() => parseConversationTreeFact({ type: stored.type, version, actor: stored.actor, payload: stored.payload })).toThrow()
  })

  test("an inline batch must use the producer vocabulary of its recorded version", () => {
    const { store, path } = openStore()
    const entry = { kind: "message", id: "u", parentId: null, timestamp: "2026-12-01T00:00:00.000Z",
      message: { kind: "user", producer: { kind: "launch", sessionId: "parent", toolUseId: "tool", name: "child" }, content: [image(1, 400)] } }
    const row = store.append({ aggregateId: "conversation:c", sessionId: SESSION, timestamp: 1, actor: "flywheel",
      type: "chat.entries.appended", version: 3, payload: { conversationId: "c", entries: [entry] } })
    for (const pass of sessionHistoryMigrations) pass.run({ dbFile: path })
    expect(store.read({ sessionId: SESSION })).toEqual([row])
    expect(counts(path).rows).toBe(0)
  })

  test("version 9 requires staged images, then folds to the same entries and image ids as a converted inline batch", async () => {
    const { store, path } = openStore()
    const images = [image(1, 4000), image(2, 4000)]
    const created = (conversationId: string) => ({ aggregateId: `conversation:${conversationId}`, type: "chat.tree.created", version: 1, actor: "flywheel", sessionId: SESSION, timestamp: 1, payload: { conversationId, createdAt: "2026-12-01T00:00:00.000Z" } })
    const inline = entriesFact("c-inline", 8, images)
    expect(() => parseConversationTreeFact({ ...inline, version: 9 })).toThrow()
    const stored = extractTreeFactStorage(entriesFact("c-stored", 8, images))
    expect(stored.fact.version).toBe(9)
    expect(sessionContentReferencesIn(stored.fact.payload)).toHaveLength(2)
    const append = { ...stored.fact, aggregateId: "conversation:c-stored", sessionId: SESSION, timestamp: 2 }
    expect(() => store.appendBatch([created("c-stored"), append])).toThrow("Change evidence is unavailable")
    expect(counts(path)).toEqual({ fact: null, rows: 0 })
    store.appendBatch([created("c-stored"), { ...append, sessionContentNodes: stored.sessionContentNodes }])
    store.appendBatch([created("c-inline"), { ...inline, aggregateId: "conversation:c-inline", sessionId: SESSION, timestamp: 2 }])
    for (const pass of sessionHistoryMigrations) pass.run({ dbFile: path })
    const fromInline = await foldedImages(store, "c-inline")
    const fromStored = await foldedImages(store, "c-stored")
    expect(fromInline).toEqual(images)
    expect(fromStored).toEqual(fromInline)
    expect(fromStored.map((part) => createImageIds().of(part))).toEqual(fromInline.map((part) => createImageIds().of(part)))
  })

  test("an image keeps the source that its tool recorded through storage, and a part stored without one reads back without one", async () => {
    const { store } = openStore()
    const read = { ...image(6, 4000), source: "shots/a.png" }
    const previous = image(7, 4000)
    const stored = extractTreeFactStorage(entriesFact("c-1", 8, [read, previous]))
    if (stored.fact.type !== "chat.entries.appended") throw new Error("expected an entries fact")
    const entry = stored.fact.payload.entries[1]
    if (entry?.kind !== "message" || entry.message.kind !== "toolResult") throw new Error("expected a tool result entry")
    const content: readonly { readonly type: string }[] = entry.message.content
    const [, storedRead, storedPrevious] = content
    expect(storedRead).toMatchObject({ type: "image_reference", source: "shots/a.png" })
    expect(Object.keys(storedPrevious!).toSorted()).toEqual(["content", "mediaType", "type"])
    store.appendBatch([
      { aggregateId: "conversation:c-1", type: "chat.tree.created", version: 1, actor: "flywheel", sessionId: SESSION, timestamp: 1, payload: { conversationId: "c-1", createdAt: "2026-12-01T00:00:00.000Z" } },
      { ...stored.fact, aggregateId: "conversation:c-1", sessionId: SESSION, timestamp: 2, sessionContentNodes: stored.sessionContentNodes },
    ])
    expect(await foldedImages(store, "c-1")).toStrictEqual([read, previous])
    expect((await readStoredImages(asAsyncEventReadSurface(store), SESSION, content)).slice(1)).toStrictEqual([read, previous])
  })

  test("a tool_use input that holds a value of the reference shape commits without a tree", () => {
    const { store } = openStore()
    const reference = planStoredAttachment({ marker: "m", mediaType: "image/png", data: "AAAA" }).stored.content
    const fact = parseConversationTreeFact({ type: "chat.entries.appended", version: 8, actor: "flywheel", payload: { conversationId: "c-1", entries: [
      { kind: "message" as const, id: "u", parentId: null, timestamp: "2026-12-01T00:00:00.000Z", message: { kind: "assistant", content: [{ type: "tool_use", id: "tu", name: "read", input: { content: reference, image: { type: "image_reference", mediaType: "image/png", content: reference } } }] } },
    ] } })
    expect(sessionContentReferencesIn(fact.payload)).toEqual([])
    store.appendBatch([
      { aggregateId: "conversation:c-1", type: "chat.tree.created", version: 1, actor: "flywheel", sessionId: SESSION, timestamp: 1, payload: { conversationId: "c-1", createdAt: "2026-12-01T00:00:00.000Z" } },
      { ...fact, aggregateId: "conversation:c-1", sessionId: SESSION, timestamp: 2 },
    ])
  })

  test("an in-flight put that references an unstaged tree is refused, and lands once the tree is staged", () => {
    const { store } = openStore()
    const planned = planStoredAttachment({ marker: "[Image #1]", mediaType: "image/png", data: image(5, 4000).data })
    const payload = { text: "look", attachments: [planned.stored] }
    expect(() => store.putInFlight(SESSION, "queued-user-input", "k", payload)).toThrow()
    expect(store.readInFlight(SESSION, "queued-user-input")).toEqual([])
    store.stageSessionContentNodes(SESSION, planned.nodes)
    store.putInFlight(SESSION, "queued-user-input", "k", payload)
    expect(store.readInFlight(SESSION, "queued-user-input").map((row) => row.payload)).toEqual([payload])
  })

  test("a held cell whose attachment content is missing stays held and does not block the other cells", async () => {
    const { store, path } = openStore()
    const writer = asAsyncEventWriter(store)
    await holdQueuedUserInput(writer, SESSION, { target: "workflow" }, { text: "look", attachments: [attachment] })
    await holdQueuedUserInput(writer, SESSION, { target: "workflow" }, { text: "text only" })
    const db = new Database(path)
    try { db.query("delete from tool_content").run() } finally { db.close() }
    expect((await readWorkflowQueuedUserInputs(asAsyncEventReadSurface(store), SESSION)).map((input) => input.text)).toEqual(["text only"])
    expect(store.readInFlight(SESSION, QUEUED_USER_INPUT_IN_FLIGHT_KIND)).toHaveLength(2)
  })

  test("a commit reads an addressed message that an earlier build held inline, stages its attachments once, and swaps the cell to its stored form", async () => {
    const { store } = openStore()
    const writer = asAsyncEventWriter(store)
    const stored = planStoredAttachment(attachment).stored
    store.putInFlight(SESSION, ADDRESSED_WORKFLOW_MESSAGE_IN_FLIGHT_KIND, "inline", { origin: "human", text: "look", attachments: [attachment], addressedTo: [{ _tag: "workflow" }] })
    let stages = 0
    const counting = { ...writer, stageSessionContentNodes: async (...args: Parameters<AsyncEventWriter["stageSessionContentNodes"]>) => { stages += 1; await writer.stageSessionContentNodes(...args) } }
    for (let read = 0; read < 3; read++) {
      const [record] = await readAddressedWorkflowMessages(asAsyncEventReadSurface(store), counting, SESSION)
      expect([...record?.attachments ?? []]).toEqual([stored])
    }
    expect(stages).toBe(1)
    expect(store.readInFlight(SESSION, ADDRESSED_WORKFLOW_MESSAGE_IN_FLIGHT_KIND)[0]!.payload.attachments).toEqual([stored])
  })

  test("a version 9 fact whose image tree is gone folds to a degraded entry without throwing", async () => {
    const { store, path } = openStore()
    const stored = extractTreeFactStorage(entriesFact("c-1", 8, [image(4, 4000)]))
    store.appendBatch([
      { aggregateId: "conversation:c-1", type: "chat.tree.created", version: 1, actor: "flywheel", sessionId: SESSION, timestamp: 1, payload: { conversationId: "c-1", createdAt: "2026-12-01T00:00:00.000Z" } },
      { ...stored.fact, aggregateId: "conversation:c-1", sessionId: SESSION, timestamp: 2, sessionContentNodes: stored.sessionContentNodes },
    ])
    const db = new Database(path)
    try { db.query("delete from tool_content").run() } finally { db.close() }
    const state = await createConversationTreeProjection(asAsyncEventReadSurface(store), "c-1").replay()
    expect(state.degraded.length).toBe(1)
  })
})
