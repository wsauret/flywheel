import assert from "node:assert/strict"
import { describe, test } from "node:test"
import type { FrontendOutputBlock } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../../src/protocol/transcript/block-identity.js"
import { createTranscriptStore, type TranscriptStoreOptions } from "../../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { outputCursor, type OutputBlockDelta } from "../../../../../../src/protocol/transcript/output-protocol-types.js"
import { SESSION, blocks, fakeConnection, settle, textBlock, type WindowSpec } from "./_transcript-store-fixtures.js"

type Script = Parameters<typeof fakeConnection>[0]

/** A store over a runtime that holds `rows`, and writes new rows between them as a background script does. */
async function transcript(rows: FrontendOutputBlock[], window: { start: number; end: number }, options: Partial<TranscriptStoreOptions> = {}, script: Script = {}) {
  const windowOf = (): WindowSpec => ({ blocks: rows.slice(window.start, window.end), startBlockIndex: window.start, totalBlocks: rows.length, hasBefore: window.start > 0, hasAfter: window.end < rows.length })
  const fake = fakeConnection({ windows: [windowOf()], ...script })
  const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1, ...options })
  await settle()
  let position = 100
  const publish = (changes: readonly OutputBlockDelta[]): void => {
    position += 1
    fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position, prevPosition: position - 1, payload: { kind: "output.delta", delta: { visibleMessageCount: rows.length, blocks: changes } } } })
  }
  const written = (index: number, block: FrontendOutputBlock): OutputBlockDelta => {
    rows.splice(index, 0, block)
    return { kind: "insert", index, blockId: blockIdentity(block), block }
  }
  /** A row whose own index moved since it was published changes in place. */
  const changed = (id: string, content: string): OutputBlockDelta => {
    const index = rows.findIndex((block) => blockIdentity(block) === `text:${id}`)
    const block = textBlock(id, content)
    rows[index] = block
    return { kind: "upsert", index, blockId: `text:${id}`, block }
  }
  const agrees = (): void => {
    const start = store.view.startBlockIndex ?? 0
    assert.deepEqual(store.view.blocks, rows.slice(start, start + store.view.blocks.length))
  }
  return { fake, store, publish, written, changed, agrees }
}

const READER = { following: false, blockIds: ["text:b250"] }

describe("rows that a background script writes far above the live end", () => {
  test("a reader in history keeps every row in place and reads nothing, however many rows land around them", async () => {
    const rows = blocks(0, 360)
    const { fake, store, publish, written, changed, agrees } = await transcript(rows, { start: 240, end: 360 }, { reader: () => READER })
    try {
      const reading = store.view.blocks[10]
      const generation = store.windowGeneration
      for (let call = 0; call < 200; call += 1) publish([written(20 + call, textBlock(`below${call}`))])
      assert.equal(store.view.blocks[10], reading)
      assert.equal(store.view.startBlockIndex, 440)
      assert.equal(store.view.totalBlocks, 560)
      // One delta holds a row below the window, two inside it, one of them again, and a change to a moved row.
      publish([written(20, textBlock("low")), written(446, textBlock("inside")), changed("b250", "read on"), changed("inside", "done"), written(500, textBlock("later"))])
      agrees()
      assert.equal(store.view.blocks.findIndex((block) => blockIdentity(block) === "text:b250"), 11)
      assert.equal(store.view.totalBlocks, rows.length)
      // The live end still appends at its moved index.
      publish([{ kind: "upsert", index: rows.push(textBlock("tail")) - 1, blockId: "text:tail", block: textBlock("tail") }])
      agrees()
      await settle()
      assert.deepEqual([fake.windowCalls, fake.anchors, store.windowGeneration, store.status], [1, [], generation, "ready"])
    } finally { store.dispose() }
  })

  test("a following window that starts after the script takes the rows without a read, and its history edge stays at its row", async () => {
    const rows = blocks(0, 360)
    const { fake, store, publish, written, agrees } = await transcript(rows, { start: 240, end: 360 })
    try {
      publish([{ kind: "upsert", index: rows.push(textBlock("live")) - 1, blockId: "text:live", block: textBlock("live") }])
      publish([written(20, textBlock("low")), written(300, textBlock("inside"))])
      agrees()
      const { historicalThroughIndex, startBlockIndex, totalBlocks } = store.view
      assert.deepEqual([rows[historicalThroughIndex], startBlockIndex, totalBlocks], [textBlock("b359"), 241, 363])
      await settle()
      assert.equal(fake.windowCalls, 1)
    } finally { store.dispose() }
  })

  test("a window that left the live end splices the rows between its own and leaves out the rows past its end", async () => {
    const rows = blocks(0, 360)
    const { fake, store, publish, written, agrees } = await transcript(rows, { start: 100, end: 200 }, { initialBlockIndex: 150, reader: () => ({ following: false, blockIds: ["text:b150"] }) })
    try {
      assert.equal(store.view.atTail, false)
      for (let call = 0; call < 50; call += 1) publish([written(10, textBlock(`below${call}`)), written(160 + call, textBlock(`inside${call}`)), written(rows.length - 5, textBlock(`past${call}`))])
      agrees()
      assert.deepEqual([store.view.startBlockIndex, store.view.blocks.length, store.view.totalBlocks, store.view.hasNewer], [150, 150, 460, true])
      await settle()
      assert.deepEqual([fake.windowCalls, fake.anchors, store.view.atTail], [1, [], false])
    } finally { store.dispose() }
  })

  test("history that was read ahead moves with the rows, so paging through it reads nothing", async () => {
    const rows = blocks(0, 360)
    const { fake, store, publish, written, changed, agrees } = await transcript(rows, { start: 240, end: 360 }, { reader: () => READER }, {
      ranges: [{ blocks: blocks(120, 121), startBlockIndex: 120, hasBefore: true }, { blocks: blocks(0, 121), startBlockIndex: 0, hasBefore: false }],
    })
    try {
      store.readAhead(true)
      await settle()
      assert.equal(fake.anchors.length, 2)
      for (let call = 0; call < 30; call += 1) publish([written(call * 5, textBlock(`held${call}`)), changed("b130", `edit ${call}`)])
      while (store.view.hasBefore) assert.equal(await store.loadOlder(), true)
      assert.equal(store.view.blocks.length, rows.length)
      agrees()
      await settle()
      assert.deepEqual([fake.windowCalls, fake.anchors.length], [1, 2])
    } finally { store.dispose() }
  })

  test("a page that was out when its anchor moved is read again, never placed at the old index", async () => {
    const rows = blocks(0, 360)
    const early = Promise.withResolvers<{ blocks: FrontendOutputBlock[]; startBlockIndex: number; hasBefore: boolean }>()
    const { fake, store, publish, written, agrees } = await transcript(rows, { start: 240, end: 360 }, { reader: () => READER }, {
      ranges: [early.promise, { blocks: blocks(120, 121), startBlockIndex: 121, hasBefore: true }, { blocks: [...blocks(0, 20), textBlock("new"), ...blocks(20, 101)], startBlockIndex: 0, hasBefore: false }],
    })
    try {
      store.readAhead(true)
      const older = store.loadOlder()
      await settle()
      // The row lands before the whole page, and still moves every row of it.
      publish([written(20, textBlock("new"))])
      early.resolve({ blocks: blocks(120, 121), startBlockIndex: 120, hasBefore: true })
      assert.equal(await older, true)
      agrees()
      await settle()
      while (store.view.hasBefore) assert.equal(await store.loadOlder(), true)
      agrees()
      assert.deepEqual(fake.anchors, ["text:b240", "text:b240", "text:b120"])
    } finally { store.dispose() }
  })
})
