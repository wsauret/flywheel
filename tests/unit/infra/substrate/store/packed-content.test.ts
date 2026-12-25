import { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { CONTENT_HOLD_IN_FLIGHT_KIND } from "../../../../../src/infra/substrate/content-lifetime/content-holds"
import { planSessionContent, readSessionContentRange } from "../../../../../src/infra/substrate/session-content"
import { extractContent } from "../../../../../src/infra/substrate/runtime-facts/tool-content"
import { acquireConversationSearchIndex, CONVERSATION_FTS_TABLE } from "../../../../../src/infra/substrate/store/conversation-fts"
import { asAsyncEventReadSurface, type EventStoreAppend, type LocalSqliteEventStore } from "../../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { hydrateToolContentFact } from "../../../../../src/infra/substrate/store/tool-content-hydration"
import { createConversationTreeProjection } from "../../../../../src/orchestration/session/conversation/conversation-projection"
import { temporaryDirectories } from "../../../../helpers/directories"
import { contentForms, DAMAGED_CONTENT, storeFrames } from "../../../../helpers/stored-content"

const temporaryDirectory = temporaryDirectories()
let directory: string
let store: LocalSqliteEventStore
let db: Database

beforeEach(() => {
  directory = temporaryDirectory("packed-content-")
  store = createSqliteEventStore(join(directory, "events.sqlite"))
  db = new Database(join(directory, "events.sqlite"))
})
afterEach(() => {
  db.close()
  store.close()
})

/** Text above the inline limit that holds characters of one to four bytes. */
const longText = (label: string) => `${label} é漢😀\0 output line\n`.repeat(300)

function toolText(text: string) {
  const extracted = extractContent(text)
  if (extracted.kind !== "reference") throw new Error("expected text above the inline limit")
  return extracted
}

function output(text: string): EventStoreAppend {
  const { reference, row } = toolText(text)
  return {
    aggregateId: "session:s", sessionId: "s", type: "tool.execution_output.recorded", version: 4, actor: "flywheel", timestamp: 1,
    payload: { toolUseId: "t", output: reference }, contentRows: [row],
  }
}

function chat(text: string): EventStoreAppend[] {
  const timestamp = "2026-12-01T00:00:00.000Z"
  const entries = [
    { kind: "message", id: "call", parentId: null, timestamp, message: { kind: "assistant", content: [{ type: "tool_use", id: "t", name: "bash", input: {} }] } },
    { kind: "message", id: "result", parentId: "call", timestamp, message: { kind: "toolResult", toolUseId: "t", content: [{ type: "text_reference", ...toolText(text).reference }] } },
  ]
  const fact = { aggregateId: "conversation:c", sessionId: "s", actor: "flywheel", timestamp: 1 }
  return [
    { ...fact, type: "chat.tree.created", version: 1, payload: { conversationId: "c", createdAt: timestamp } },
    { ...fact, type: "chat.entries.appended", version: 3, payload: { conversationId: "c", entries }, contentRows: [toolText(text).row] },
  ]
}

test("an append and a staging store the text itself", () => {
  const text = longText("text")
  const [node] = planSessionContent(longText("node")).nodes
  store.append(output(text))
  store.stageSessionContentNodes("s", [node!])
  expect(db.query("select content from tool_content order by rowid").all()).toEqual([{ content: text }, { content: JSON.stringify(node!.node) }])
})

test.each(["text", "blob"])("a reader receives the same of contents that are stored as %s", async (form) => {
  const text = longText("read")
  const image = planSessionContent(longText("a tree of several nodes").repeat(40))
  const result = `${longText("padding")} zanzibar`
  store.appendBatch([output(text), ...chat(result)])
  store.stageSessionContentNodes("s", image.nodes)
  expect(image.nodes.length).toBeGreaterThan(2)
  if (form === "blob") storeFrames(db)
  expect(contentForms(db).map((row) => row.form)).toEqual(Array.from({ length: 2 + image.nodes.length }, () => form))

  expect(hydrateToolContentFact(store.read({})[0]!, store.toolContent).payload.output).toBe(text)
  for (const { sha256, node } of image.nodes) expect(store.readSessionContentNode?.("s", sha256)).toEqual(node)
  expect(store.toolContent.resolveSessionContent("s", image.reference)).toBe(longText("a tree of several nodes").repeat(40))
  const state = await createConversationTreeProjection(asAsyncEventReadSurface(store), "c").replay()
  expect(state.degraded.materialize()).toEqual([])
  expect(state.entriesById.result).toMatchObject({ message: { content: [{ type: "text", text: result }] } })
  const index = acquireConversationSearchIndex(join(directory, "search.sqlite"), asAsyncEventReadSurface(store), [])
  try {
    const found = (await index.through(store.currentPosition())).query(`select entry_id from ${CONVERSATION_FTS_TABLE} where ${CONVERSATION_FTS_TABLE} match 'zanzibar'`).all()
    expect(found).toEqual([{ entry_id: "result" }])
  } finally {
    await index.dispose()
  }
})

describe.each(DAMAGED_CONTENT)("%s in place of a stored content", (_name, damaged) => {
  const damage = () => { expect(db.query("update tool_content set content = ?").run(damaged).changes).toBeGreaterThan(0) }

  test("fails the hash check of a fact that names it, and is no proof for a later one", () => {
    const text = longText("text")
    store.append(output(text))
    damage()
    expect(() => hydrateToolContentFact(store.read({})[0]!, store.toolContent)).toThrow("resolved to sha256")
    expect(() => store.appendBatch(chat(text))).toThrow("resolved to sha256")
    expect(store.read({})).toHaveLength(1)
  })

  test("folds to one degraded entry, and stops the search index with the invariant that names it", async () => {
    store.appendBatch(chat(longText("text")))
    damage()
    const state = await createConversationTreeProjection(asAsyncEventReadSurface(store), "c").replay()
    expect(state.degraded.materialize().map(({ block }) => block.failureClass)).toEqual(["decode_failure"])
    const index = acquireConversationSearchIndex(join(directory, "search.sqlite"), asAsyncEventReadSurface(store), [])
    try {
      await expect(index.through(store.currentPosition())).rejects.toThrow("resolved to sha256")
    } finally {
      await index.dispose()
    }
  })

  test("reads as a corrupt node, and refuses the node when it is staged again", async () => {
    const { reference, nodes } = planSessionContent(longText("node"))
    store.stageSessionContentNodes("s", nodes)
    damage()
    const read = async (sha256: string) => store.readSessionContentNode?.("s", sha256) ?? null
    expect(await readSessionContentRange(reference, 0, 100, read)).toEqual({ kind: "unavailable", reason: "corrupt" })
    expect(() => store.toolContent.resolveSessionContent("s", reference)).toThrow()
    expect(() => store.stageSessionContentNodes("s", nodes)).toThrow("different stored bytes")
  })
})

describe("a text that the session holds as a frame already", () => {
  test("proves a later fact that names it, and keeps its row", () => {
    const text = longText("text")
    store.append(output(text))
    storeFrames(db)
    store.appendBatch(chat(text))
    expect(store.read({})).toHaveLength(3)
    expect(contentForms(db)).toEqual([{ sha256: toolText(text).reference.sha256, form: "blob" }])
  })

  test("of a content tree is staged again and proven, and keeps its rows", () => {
    const { nodes, reference } = planSessionContent(longText("image").repeat(40))
    store.stageSessionContentNodes("s", nodes)
    storeFrames(db)
    const before = contentForms(db)
    store.stageSessionContentNodes("s", nodes)
    store.append({ aggregateId: "session:s", sessionId: "s", type: "test.fact", version: 1, actor: "flywheel", timestamp: 1, payload: { part: { type: "image_reference", mediaType: "image/png", content: reference } } })
    expect(before.map(({ form }) => form)).toEqual(nodes.map(() => "blob"))
    expect(contentForms(db)).toEqual(before)
    expect(store.readInFlight("s", CONTENT_HOLD_IN_FLIGHT_KIND)).toEqual([])
  })

  test("of a tool becomes a node when it is staged as one, and keeps its row", () => {
    const { nodes, reference } = planSessionContent(longText("both"))
    const { sha256, node } = nodes[0]!
    const content = JSON.stringify(node)
    const bytes = Buffer.byteLength(content)
    store.append({ ...output(longText("t")), payload: { toolUseId: "t", output: { sha256, bytes, preview: "" } }, contentRows: [{ sha256, content, bytes }] })
    storeFrames(db)
    expect(store.readSessionContentNode?.("s", sha256)).toBeNull()
    store.stageSessionContentNodes("s", nodes)
    expect(store.toolContent.resolveSessionContent("s", reference)).toBe(longText("both"))
    expect(contentForms(db)).toEqual([{ sha256, form: "blob" }])
  })
})
