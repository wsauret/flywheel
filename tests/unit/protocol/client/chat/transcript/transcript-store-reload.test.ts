import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { outputCursor } from "../../../../../../src/protocol/transcript/output-protocol-types.js"
import { createTranscriptStore, type TranscriptChange } from "../../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import type { TranscriptRejoin } from "../../../../../../src/protocol/client/chat/transcript/transcript-reads.js"
import { createChatSubmissions, adoptedBlocks, adoptionOf } from "../../../../../../src/protocol/client/chat/chat-submissions.js"
import type { FrontendOutputBlock } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { SESSION, textBlock, fakeConnection, deltaPatch, settle, type WindowSpec } from "./_transcript-store-fixtures.js"

const UNAVAILABLE = { title: "Transcript unavailable", message: "The runtime could not read it.", diagnostic: "test" }

// PI-INTERACTION-024: runtime output replaces a queued message without a
// duplicate, and a slow transcript read does not keep it queued.
describe("a sent message shows as the runtime has it as soon as live output carries it", () => {
  const NO_LANES = { onLane: () => () => {} }
  /** One store and the chat submissions it confirms, wired as every client wires them. */
  async function sendThrough(fake: ReturnType<typeof fakeConnection>) {
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    const submissions = createChatSubmissions({ dispatch: async () => ({ ok: true }), lanes: NO_LANES, position: () => store.view.totalBlocks })
    const changes: TranscriptChange["kind"][] = []
    store.onChange((change) => {
      changes.push(change.kind)
      const via = adoptionOf(change)
      if (via !== undefined) submissions.observe(SESSION, adoptedBlocks(change), store.view, via)
    })
    await settle()
    await submissions.send(SESSION, { text: "hello" })
    const id = submissions.pending(SESSION)[0]!.id
    const message: FrontendOutputBlock = { kind: "userMessage", id: `person:${id}`, content: "hello", timestamp: 0, pending: false, injected: false, submissionIds: [id] }
    /** The rows a client shows for the message: the window's and its own. */
    const rows = () => store.view.blocks.filter((block) => block.kind === "userMessage").length + submissions.pending(SESSION).length
    return { store, submissions, changes, message, rows }
  }

  test("a reload queued behind a slow page leaves live output applying until its own read starts", async () => {
    const page = Promise.withResolvers<{ blocks: FrontendOutputBlock[]; startBlockIndex: number; hasBefore?: boolean }>()
    const reload = Promise.withResolvers<WindowSpec>()
    const fake = fakeConnection({ windows: [{ blocks: [textBlock("a")], startBlockIndex: 4, totalBlocks: 5, hasBefore: true }, reload.promise], ranges: [page.promise] })
    const { store, submissions, message } = await sendThrough(fake)
    try {
      const paging = store.loadOlder()
      const refreshing = store.refresh()
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 5, message) })
      assert.deepEqual(store.view.blocks, [textBlock("a"), message], "the queued reload holds nothing")
      assert.equal(store.windowCurrent, true)
      assert.deepEqual(submissions.pending(SESSION), [])
      page.resolve({ blocks: [textBlock("z")], startBlockIndex: 3, hasBefore: true })
      await paging
      await settle()
      assert.equal(store.windowCurrent, false, "the reload's read holds live output while it runs")
      reload.resolve({ blocks: [textBlock("a"), message], startBlockIndex: 4, totalBlocks: 6, hasBefore: true, snapshotPosition: 101 })
      await refreshing
      assert.equal(store.windowCurrent, true)
      assert.equal(store.view.appliedOutputPosition, 101)
    } finally { store.dispose() }
  })

  test("a message that arrives while a reload's read runs shows as sent before the read lands, in one row throughout", async () => {
    const reload = Promise.withResolvers<WindowSpec>()
    const fake = fakeConnection({ windows: [{ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 }, reload.promise] })
    const { store, submissions, changes, message, rows } = await sendThrough(fake)
    try {
      const refreshing = store.refresh()
      await settle()
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 1, message) })
      assert.deepEqual(store.view.blocks, [textBlock("a")], "the running read holds the delta for its seed")
      assert.equal(changes.at(-1), "carried")
      assert.deepEqual(submissions.pending(SESSION).map((entry) => entry.carried), [{ pending: false }], "the entry stays and shows the runtime's sent row")
      assert.equal(rows(), 1)
      reload.resolve({ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1, snapshotPosition: 100 })
      await refreshing
      assert.deepEqual(store.view.blocks, [textBlock("a"), message], "the seed drains the held message into the window once")
      assert.deepEqual(submissions.pending(SESSION), [])
      assert.equal(rows(), 1)
    } finally { store.dispose() }
  })

  test("a message beyond a window the reader paged away from shows as sent while the window stays detached", async () => {
    const fake = fakeConnection({ windows: [{ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 }, { blocks: [textBlock("old")], startBlockIndex: 0, totalBlocks: 1, hasAfter: true, snapshotPosition: 100 }] })
    const { store, submissions, message } = await sendThrough(fake)
    try {
      await store.openAround("old")
      assert.equal(store.view.atTail, false)
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 5, message) })
      assert.deepEqual(store.view.blocks, [textBlock("old")])
      assert.equal(store.view.hasNewer, true)
      assert.deepEqual(submissions.pending(SESSION).map((entry) => entry.carried), [{ pending: false }])
    } finally { store.dispose() }
  })

  test("a delta that diverges while a reload waits in the queue stops live output at once", async () => {
    const page = Promise.withResolvers<{ blocks: FrontendOutputBlock[]; startBlockIndex: number; hasBefore?: boolean }>()
    const fake = fakeConnection({ windows: [{ blocks: [textBlock("a")], startBlockIndex: 4, totalBlocks: 5, hasBefore: true }, { blocks: [textBlock("a"), textBlock("b"), textBlock("c")], startBlockIndex: 4, totalBlocks: 7, hasBefore: true, snapshotPosition: 102 }], ranges: [page.promise] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await settle()
      const paging = store.loadOlder()
      const refreshing = store.refresh()
      // An upsert past the window's end is rejected after the intake moved to it.
      fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: 101, prevPosition: 100, payload: { kind: "output.delta", delta: { visibleMessageCount: 7, blocks: [{ kind: "upsert", index: 9, blockId: "text:x", block: textBlock("x") }] } } } })
      assert.equal(store.windowCurrent, false)
      fake.emit({ type: "patch", patch: deltaPatch(102, 101, 6, textBlock("c")) })
      assert.deepEqual(store.view.blocks, [textBlock("a")], "nothing applies to the window the delta diverged from")
      page.resolve({ blocks: [textBlock("z")], startBlockIndex: 3, hasBefore: true })
      await paging
      await refreshing
      await settle()
      assert.deepEqual(store.view.blocks.slice(-3), [textBlock("a"), textBlock("b"), textBlock("c")])
      assert.equal(store.view.appliedOutputPosition, 102)
    } finally { store.dispose() }
  })
})

describe("a reload holds live output only while its read runs", () => {
  test("a reload whose read fails puts the live anchor back and applies what its read held", async () => {
    const reload = Promise.withResolvers<WindowSpec>()
    const fake = fakeConnection({ windows: [{ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 }, reload.promise] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1 })
    try {
      await settle()
      const refreshing = store.refresh()
      await settle()
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 1, textBlock("b")) })
      assert.equal(store.windowCurrent, false)
      reload.resolve({ blocks: [], startBlockIndex: 0, totalBlocks: 0, unavailable: UNAVAILABLE })
      await refreshing
      assert.deepEqual(store.view.blocks, [textBlock("a"), textBlock("b")])
      assert.equal(store.view.appliedOutputPosition, 101)
      fake.emit({ type: "patch", patch: deltaPatch(102, 101, 2, textBlock("c")) })
      assert.deepEqual(store.view.blocks, [textBlock("a"), textBlock("b"), textBlock("c")], "the next patch applies at once, with no deadline or further read")
      assert.equal(fake.windowCalls, 2)
    } finally { store.dispose() }
  })
})

describe("one account per rejoin", () => {
  /** A store that collects each rejoin account, past its first lane's attach. */
  async function accounted(windows: Array<WindowSpec | Promise<WindowSpec>>) {
    const fake = fakeConnection({ windows })
    const rejoins: TranscriptRejoin[] = []
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, onRejoin: (rejoin) => { rejoins.push({ ...rejoin }) } })
    await settle()
    assert.deepEqual(rejoins.map((rejoin) => [rejoin.outcome, rejoin.reads]), [["installed", 1]], "the first lane reads once")
    rejoins.length = 0
    return { fake, store, rejoins }
  }

  test("a rejoin asked for again while it reads reports once, with every read and the patches it held", async () => {
    const first = Promise.withResolvers<WindowSpec>()
    const { fake, store, rejoins } = await accounted([{ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 }, first.promise, { blocks: [textBlock("a"), textBlock("b"), textBlock("c")], startBlockIndex: 0, totalBlocks: 3, snapshotPosition: 102 }])
    try {
      const refreshing = store.refresh()
      await settle()
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 1, textBlock("b")) })
      fake.emit({ type: "patch", patch: deltaPatch(102, 101, 2, textBlock("c")) })
      void store.jumpToLatest()
      first.resolve({ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1, snapshotPosition: 100 })
      await refreshing
      await settle()
      assert.equal(rejoins.length, 1)
      assert.deepEqual({ ...rejoins[0], queueWaitMs: 0, readMs: 0 }, { cause: "attach", outcome: "merged", queueWaitMs: 0, reads: 2, readMs: 0, heldPatches: 2 })
    } finally { store.dispose() }
  })

  test("a request for the latest output joins the first read of the live end, and replaces a first read of a saved place", async () => {
    for (const initialBlockIndex of [undefined, 3]) {
      const first = Promise.withResolvers<WindowSpec>()
      const tail = { blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 }
      const fake = fakeConnection({ windows: [first.promise, tail] })
      const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, initialBlockIndex })
      try {
        await settle()
        const jumping = store.jumpToLatest()
        first.resolve(tail)
        await jumping
        await settle()
        assert.equal(store.view.atTail, true)
        assert.deepEqual(fake.windowAnchors, initialBlockIndex === undefined ? [{ kind: "tail" }] : [{ kind: "atIndex", blockIndex: 3 }, { kind: "tail" }])
      } finally { store.dispose() }
    }
  })

  test("a hold that overflows while the read runs reports the bound it reached", async () => {
    const first = Promise.withResolvers<WindowSpec>()
    const { fake, store, rejoins } = await accounted([{ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 }, first.promise, { blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1, snapshotPosition: 357 }])
    try {
      const refreshing = store.refresh()
      await settle()
      for (let position = 101; position <= 357; position++) fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position, prevPosition: position - 1, payload: { kind: "output.delta", delta: { blocks: [], streamingOutputChars: position } } } })
      first.resolve({ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1, snapshotPosition: 100 })
      await refreshing
      await settle()
      assert.equal(rejoins.length, 1)
      assert.equal(rejoins[0]?.heldPatches, 256)
      assert.equal(rejoins[0]?.reads, 2, "the overflow asks for one more read inside the same rejoin")
    } finally { store.dispose() }
  })

  test("a store disposed while its rejoin reads reports nothing", async () => {
    const first = Promise.withResolvers<WindowSpec>()
    const { store, rejoins } = await accounted([{ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 }, first.promise])
    const refreshing = store.refresh()
    await settle()
    store.dispose()
    first.resolve({ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 })
    await refreshing
    assert.deepEqual(rejoins, [])
  })
})
