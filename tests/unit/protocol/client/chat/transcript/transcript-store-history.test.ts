import assert from "node:assert/strict"
import { jest } from "bun:test"
import { describe, test } from "node:test"
import type { FrontendOutputBlock } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../../src/protocol/transcript/block-identity.js"
import { createTranscriptStore } from "../../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { outputCursor } from "../../../../../../src/protocol/transcript/output-protocol-types.js"
import { RuntimeLaneLost } from "../../../../../../src/protocol/client/runtime/connection-failures.js"
import { backgroundReads } from "../../../../../../src/protocol/client/runtime/background-reads.js"
import { LANE_BREAK } from "../../../../../helpers/fake-lanes.js"
import { readyCatalogRow } from "../../../../../helpers/session-catalog.js"
import { countStateRequests } from "../../../../../helpers/state-requests.js"
import { SESSION, blocks, deltaPatch, fakeConnection, settle, textBlock } from "./_transcript-store-fixtures.js"

type Range = { blocks: FrontendOutputBlock[]; startBlockIndex: number; hasBefore?: boolean; hasAfter?: boolean }

/** A tail of 120 blocks at 240 over a 360-block session, and the two older
 *  pages the runtime answers before it. As the runtime does, a page read
 *  before a block answers that block too. */
function session(ranges: Array<Range | Promise<Range>> = [
  { blocks: blocks(120, 121), startBlockIndex: 120, hasBefore: true },
  { blocks: blocks(0, 121), startBlockIndex: 0, hasBefore: false },
]) {
  return fakeConnection({
    windows: [
      { blocks: blocks(240, 120), startBlockIndex: 240, totalBlocks: 360, hasBefore: true },
      { blocks: blocks(240, 120), startBlockIndex: 240, totalBlocks: 360, hasBefore: true, snapshotPosition: 200 },
    ],
    ranges,
  })
}

/** A block at `index` below the window changes in place, as a tool completes. */
const completes = (index: number, content: string) => ({ type: "patch" as const, patch: { cursor: outputCursor(SESSION), position: 101, prevPosition: 100, payload: { kind: "output.delta" as const, delta: {
  visibleMessageCount: 360, blocks: [{ kind: "upsert" as const, index, blockId: `text:b${index}`, block: textBlock(`b${index}`, content) }],
} } } })

const changedPage = () => blocks(120, 120).map((block, offset) => offset === 80 ? textBlock("b200", "done") : block)
/** The content the window shows for `id`. */
const contentOf = (view: { readonly blocks: readonly FrontendOutputBlock[] }, id: string) => {
  const block = view.blocks.find((candidate) => blockIdentity(candidate) === `text:${id}`)
  return block?.kind === "text" ? block.content : undefined
}

describe("transcript history read ahead", () => {
  test("reads back to the start without paging, then pages through held history with no read", async () => {
    const fake = session()
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1 })
    try {
      await settle()
      assert.deepEqual(fake.anchors, [], "a store that does not read ahead reads no history")
      store.readAhead(true)
      await settle()
      assert.deepEqual(fake.anchors, ["text:b240", "text:b120"], "one page at a time back to the start")
      assert.deepEqual(store.view.blocks, blocks(240, 120), "the window does not page itself")
      assert.equal(await store.loadOlder(), true)
      assert.equal(await store.loadOlder(), true)
      assert.equal(await store.loadOlder(), false)
      assert.deepEqual(store.view.blocks, blocks(0, 360))
      assert.equal(store.view.hasBefore, false)
      assert.equal(fake.anchors.length, 2, "paging read nothing")
      assert.equal(store.view.atTail, true)
    } finally { store.dispose() }
  })

  test("a phone that mounts on first paint joins the background page when the cursor is ready", async () => {
    const first = Promise.withResolvers<Range>()
    const fake = session([first.promise, { blocks: blocks(0, 120), startBlockIndex: 0 }])
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1 })
    try {
      store.onChange(change => { if (change.kind === "window" && change.reason === "install") store.readAhead(true) })
      await settle()
      assert.deepEqual(fake.anchors, ["text:b240"], "preparation started without input")
      const paging = store.loadOlder()
      await settle()
      assert.deepEqual(fake.anchors, ["text:b240"])
      first.resolve({ blocks: blocks(120, 120), startBlockIndex: 120, hasBefore: true })
      assert.equal(await paging, true)
      assert.deepEqual(store.view.blocks, blocks(120, 240))
      await settle()
      assert.deepEqual(fake.anchors, ["text:b240", "text:b120"])
    } finally { store.dispose() }
  })

  test("a temporary gap suspends the walk and the missing patch restarts it without a new scroll", async () => {
    const slow = Promise.withResolvers<Range>()
    const fake = session([slow.promise, { blocks: blocks(120, 121), startBlockIndex: 120, hasBefore: true }, { blocks: blocks(0, 121), startBlockIndex: 0 }])
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1 })
    try {
      await store.open()
      store.readAhead(true)
      fake.emit({ type: "patch", patch: deltaPatch(102, 101, 361, textBlock("b361")) })
      slow.resolve({ blocks: [textBlock("b239", "obsolete"), textBlock("b240")], startBlockIndex: 239, hasBefore: true })
      await settle()
      assert.equal(fake.anchors.length, 1)
      assert.equal(await store.loadOlder(), false)
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 360, textBlock("b360")) })
      await settle()
      assert.deepEqual(fake.anchors, ["text:b240", "text:b240", "text:b120"])
      assert.equal(await store.loadOlder(), true)
      assert.equal(contentOf(store.view, "b239"), "b239")
      assert.equal(contentOf(store.view, "b361"), "b361")
    } finally { store.dispose() }
  })

  test("a session update cannot cancel a page that a reload needs to place the saved row", async () => {
    const newer = Promise.withResolvers<Range & { totalBlocks: number; snapshotPosition: number }>()
    const fake = fakeConnection({
      windows: [
        { blocks: blocks(0, 120), startBlockIndex: 0, hasAfter: true, totalBlocks: 200 },
        newer.promise,
      ],
    })
    const store = createTranscriptStore({ sessionId: SESSION, initialBlockIndex: 60, connection: fake.connection })
    try {
      await store.open()
      store.readAhead(true)
      const landing = store.loadNewer()
      fake.emit({ type: "patch", patch: {
        cursor: { domain: "session", scope: "session", sessionId: SESSION },
        prevPosition: 0, position: 101, payload: { kind: "session.updated", row: readyCatalogRow(SESSION, "Reading") },
      } })
      newer.resolve({ blocks: blocks(119, 81), startBlockIndex: 119, totalBlocks: 200, snapshotPosition: 102 })
      assert.equal(await landing, true)
      await settle()
      assert.equal(fake.windowCalls, 2)
      assert.equal(store.view.atTail, true)
      assert.deepEqual(store.view.blocks, blocks(0, 200))
      assert.equal(store.view.appliedOutputPosition, 100, "a later workspace watermark covers only the returned page")
      const { patch } = completes(20, "done")
      fake.emit({ type: "patch", patch: { ...patch, position: 102 } })
      assert.equal(contentOf(store.view, "b20"), "done", "the output watch still applies intervening changes")
    } finally { store.dispose() }
  })

  for (const cut of [200, 256]) test(`a tail replacement at ${cut} rereads a pending restore page only on overlap`, async () => {
    const pending = Promise.withResolvers<Range & { totalBlocks: number }>()
    const replacement = Array.from({ length: 320 - cut }, (_, offset) => textBlock(`b${cut + offset}`, "updated"))
    const current = [...blocks(0, cut), ...replacement]
    const overlaps = cut <= 238
    const fake = fakeConnection({
      windows: [
        { blocks: blocks(0, 120), startBlockIndex: 0, hasAfter: true, totalBlocks: 320 },
        pending.promise,
        ...overlaps ? [{ blocks: current.slice(119, 239), startBlockIndex: 119, hasAfter: true, totalBlocks: 320, snapshotPosition: 101 }] : [],
        { blocks: current.slice(238), startBlockIndex: 238, totalBlocks: 320, snapshotPosition: 101 },
      ],
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, initialBlockIndex: 60 })
    try {
      await store.open()
      store.readAhead(true)
      const landing = store.loadNewer()
      fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), prevPosition: 100, position: 101, payload: {
        kind: "output.delta", delta: { visibleMessageCount: 320, truncateTo: cut, blocks: replacement.map((block, offset) => ({
          kind: "upsert", blockId: blockIdentity(block), index: cut + offset, block,
        })) },
      } } })
      pending.resolve({ blocks: blocks(119, 120), startBlockIndex: 119, hasAfter: true, totalBlocks: 320 })
      assert.equal(await landing, true, "the saved row can land without a second gesture")
      assert.deepEqual(store.view.blocks, current.slice(0, 239))
      await settle()
      assert.equal(await store.loadNewer(), true)
      assert.deepEqual(store.view.blocks, current)
      assert.equal(fake.windowCalls, overlaps ? 4 : 3)
    } finally { store.dispose() }
  })

  test("a jump can pass a pending page, which cannot move the new window when it arrives", async () => {
    const slow = Promise.withResolvers<Range>()
    const fake = fakeConnection({
      windows: [
        { blocks: blocks(240, 120), startBlockIndex: 240, totalBlocks: 360, hasBefore: true },
        { blocks: blocks(0, 120), startBlockIndex: 0, totalBlocks: 360, hasAfter: true },
      ],
      ranges: [slow.promise],
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1 })
    try {
      await settle()
      store.readAhead(true)
      const page = store.loadOlder()
      const jump = store.openAround("text:b20", "block")
      await settle()
      assert.equal(fake.windowCalls, 2)
      assert.equal(await jump, "text:b20")
      slow.resolve({ blocks: blocks(120, 120), startBlockIndex: 120, hasBefore: true })
      assert.equal(await page, false)
      await settle()
      assert.deepEqual(store.view.blocks, blocks(0, 120))
      assert.equal(await store.loadNewer(), true)
      assert.equal(await store.loadNewer(), true)
      assert.equal(store.view.atTail, true)
      assert.equal(fake.anchors.length, 1, "the jump kept the original tail and the page that was on its way")
    } finally { store.dispose() }
  })

  test("a new position can page in the same direction before the previous position answers", async () => {
    const slow = Promise.withResolvers<Range>()
    const fake = fakeConnection({
      windows: [
        { blocks: blocks(240, 120), startBlockIndex: 240, totalBlocks: 360, hasBefore: true },
        { blocks: blocks(60, 60), startBlockIndex: 60, totalBlocks: 360, hasBefore: true, hasAfter: true },
      ],
      ranges: [slow.promise, { blocks: blocks(0, 61), startBlockIndex: 0 }],
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1 })
    try {
      await store.open()
      store.readAhead(true)
      const page = store.loadOlder()
      await settle()
      assert.equal(await store.openAround("b80"), "text:b80")
      const current = store.loadOlder()
      assert.notEqual(current, page)
      await settle()
      assert.equal(store.view.startBlockIndex, 0)
      assert.equal(await current, true)
      const landed = store.view
      slow.resolve({ blocks: blocks(120, 121), startBlockIndex: 120, hasBefore: true })
      assert.equal(await page, false)
      assert.equal(store.view, landed)
    } finally { slow.resolve({ blocks: [], startBlockIndex: 0 }); store.dispose() }
  })

  test("a snapshot covering a missed edit retires its old copy outside the new window", async () => {
    const fake = session([
      { blocks: blocks(120, 121), startBlockIndex: 120, hasBefore: true },
      { blocks: blocks(0, 121), startBlockIndex: 0 },
      { blocks: [...changedPage(), textBlock("b240")], startBlockIndex: 120, hasBefore: true },
      { blocks: blocks(0, 121), startBlockIndex: 0 },
    ])
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1 })
    try {
      await store.open()
      store.readAhead(true)
      await settle()
      await store.refresh()
      await settle()
      assert.equal(store.view.appliedOutputPosition, 200)
      assert.equal(fake.anchors.length, 4, "refill before a scroll")
      assert.equal(await store.loadOlder(), true)
      assert.equal(contentOf(store.view, "b200"), "done")
    } finally { store.dispose() }
  })

  test("a reattach in history prepares both sides of the saved place without moving it", async () => {
    const fake = fakeConnection({
      windows: [
        { blocks: blocks(120, 240), startBlockIndex: 120, totalBlocks: 360, hasBefore: true },
        { blocks: blocks(120, 120), startBlockIndex: 120, totalBlocks: 360, hasBefore: true, hasAfter: true,
          membership: [{ blockId: "text:b120", index: 120 }] },
        { blocks: blocks(239, 121), startBlockIndex: 239, totalBlocks: 360, hasBefore: true, hasAfter: false },
      ],
      ranges: [{ blocks: blocks(0, 121), startBlockIndex: 0 }],
    })
    let reader = { following: true, blockIds: ["text:b359"] }
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, reader: () => reader, recoveryMaxAttempts: 1 })
    try {
      await settle()
      reader = { following: false, blockIds: ["text:b120"] }
      fake.reconnect()
      await settle()
      store.readAhead(true)
      await settle()
      assert.deepEqual(store.view.blocks, blocks(120, 120))
      assert.deepEqual(fake.anchors, ["text:b120"])
      assert.deepEqual(fake.windowAnchors.at(-1), { kind: "afterBlock", blockId: "text:b239" })
      assert.equal(await store.loadOlder(), true)
      assert.equal(await store.loadNewer(), true)
      await settle()
      assert.deepEqual(store.view.blocks, blocks(0, 360))
      assert.equal(store.view.atTail, true, "a live check cannot shrink the drawn history to the reader's row again")
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 360, textBlock("b360")) })
      assert.equal(contentOf(store.view, "b360"), "b360")
      assert.equal(fake.anchors.length, 1)
      assert.equal(fake.windowCalls, 3)
    } finally { store.dispose() }
  })

  test("a page that a live change touched while it was out is read again, shared or not", async () => {
    for (const readAhead of [true, false]) {
      const stale = Promise.withResolvers<Range>()
      const fake = session([stale.promise, { blocks: changedPage(), startBlockIndex: 120, hasBefore: true }, { blocks: blocks(0, 120), startBlockIndex: 0 }])
      const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1 })
      try {
        await settle()
        store.readAhead(readAhead)
        await settle()
        const paging = store.loadOlder()
        await settle()
        fake.emit(completes(200, "done"))
        stale.resolve({ blocks: blocks(120, 120), startBlockIndex: 120, hasBefore: true })
        assert.equal(await paging, true)
        assert.equal(contentOf(store.view, "b200"), "done", `read ahead ${readAhead}: the page shows the change`)
        await settle()
        assert.deepEqual(fake.anchors, readAhead ? ["text:b240", "text:b240", "text:b120"] : ["text:b240", "text:b240"], `read ahead ${readAhead}: one fresh read, then the walk goes on`)
      } finally { store.dispose() }
    }
  })

  test("live changes to held rows need no reads, however long the history", async () => {
    for (const pages of [2, 20]) {
      const start = 119 * pages
      const fake = fakeConnection({
        windows: [{ blocks: blocks(start, 120), startBlockIndex: start, totalBlocks: start + 120, hasBefore: true }],
        ranges: Array.from({ length: pages }, (_, page) => {
          const from = start - (page + 1) * 119
          return { blocks: blocks(from, 120), startBlockIndex: from, hasBefore: from > 0 }
        }),
      })
      const counter = countStateRequests(fake.connection)
      const store = createTranscriptStore({ connection: counter.reader, sessionId: SESSION, recoveryMaxAttempts: 1 })
      try {
        await store.open()
        store.readAhead(true)
        await settle()
        assert.equal(counter.take().filter(call => call.method === "query").length, pages + 1)
        for (let step = 0; step < 4; step++) {
          const { patch } = completes(100 + step, `done ${step}`)
          fake.emit({ type: "patch", patch: { ...patch, position: 101 + step, prevPosition: 100 + step } })
          await settle()
          assert.equal(counter.take().length, 0)
        }
        for (let i = 0; i < pages; i++) assert.equal(await store.loadOlder(), true)
        assert.equal(store.view.startBlockIndex, 0)
        for (let step = 0; step < 4; step++) assert.equal(contentOf(store.view, `b${100 + step}`), `done ${step}`)
        assert.equal(counter.take().length, 0)
      } finally { store.dispose() }
    }
  })

  test("a failed page stays available to the next gesture without restarting on every live update", async () => {
    const failure = Promise.withResolvers<Range>()
    const retry = Promise.withResolvers<Range>()
    const fake = session([failure.promise, retry.promise, { blocks: blocks(0, 121), startBlockIndex: 0 }])
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await store.open()
      store.readAhead(true)
      failure.reject(new Error("connection unavailable"))
      await settle()
      for (let index = 360; index < 365; index++) {
        fake.emit({ type: "patch", patch: deltaPatch(index - 259, index - 260, index, textBlock(`b${index}`)) })
        await settle()
      }
      assert.equal(fake.anchors.length, 1)
      assert.equal(backgroundReads(fake.connection).failing, true)
      const page = store.loadOlder()
      await settle()
      assert.equal(fake.anchors.length, 2)
      retry.resolve({ blocks: blocks(120, 121), startBlockIndex: 120, hasBefore: true })
      assert.equal(await page, true)
      assert.equal(backgroundReads(fake.connection).failing, false)
      await settle()
      assert.deepEqual(fake.anchors, ["text:b240", "text:b240", "text:b120"])
    } finally { retry.resolve({ blocks: [], startBlockIndex: 0 }); store.dispose() }
  })

  test("a quiet chat recovers a failed history page without a gesture and cancels retries when hidden", async () => {
    jest.useFakeTimers()
    try {
      for (const visible of [false, true]) {
        const failure = Promise.withResolvers<Range>()
        const fake = session([failure.promise, { blocks: blocks(120, 121), startBlockIndex: 120, hasBefore: true }, { blocks: blocks(0, 121), startBlockIndex: 0 }])
        const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
        try {
          await store.open()
          store.readAhead(true)
          failure.reject(new Error("temporary read failure"))
          await settle()
          assert.equal(backgroundReads(fake.connection).failing, true)
          if (!visible) store.readAhead(false)
          // Not runAllTimers: the event-loop lag sampler, which an earlier file
          // can leave running, re-arms itself forever under fake timers.
          jest.runOnlyPendingTimers()
          await settle()
          assert.equal(backgroundReads(fake.connection).failing, false)
          assert.deepEqual(fake.anchors, visible ? ["text:b240", "text:b240", "text:b120"] : ["text:b240"])
          assert.deepEqual(store.view.blocks, blocks(240, 120))
        } finally { store.dispose() }
      }
    } finally { jest.useRealTimers() }
  })

  test("live growth keeps held history; a new lane drops it and a read from the old lane is not kept", async () => {
    const late = Promise.withResolvers<Range>()
    const fake = session([
      { blocks: blocks(120, 120), startBlockIndex: 120, hasBefore: true },
      late.promise,
      { blocks: blocks(0, 120), startBlockIndex: 0 },
    ])
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1 })
    try {
      await settle()
      store.readAhead(true)
      await settle()
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 360, textBlock("b360")) })
      assert.equal(await store.loadOlder(), true)
      assert.deepEqual(fake.anchors, ["text:b240", "text:b120"], "growth past the held page does not read it again")
      fake.reconnect()
      late.resolve({ blocks: blocks(0, 120), startBlockIndex: 0 })
      await settle()
      assert.deepEqual(fake.anchors, ["text:b240", "text:b120", "text:b120"], "the page read on the old lane is read again")
      assert.equal(await store.loadOlder(), true)
      assert.equal(store.view.hasBefore, false)
      assert.equal(fake.anchors.length, 3)
    } finally { store.dispose() }
  })

  test("turning read ahead off stops the walk and keeps nothing that lands after", async () => {
    const first = Promise.withResolvers<Range>()
    const fake = session([first.promise, { blocks: blocks(120, 120), startBlockIndex: 120, hasBefore: true }])
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1 })
    try {
      await settle()
      store.readAhead(true)
      await settle()
      const pending = store.loadOlder()
      store.readAhead(false)
      first.resolve({ blocks: blocks(120, 120), startBlockIndex: 120, hasBefore: true })
      await settle()
      assert.equal(await pending, false)
      assert.deepEqual(fake.anchors, ["text:b240"])
      assert.equal(await store.loadOlder(), true)
      assert.deepEqual(fake.anchors, ["text:b240", "text:b240"])
    } finally { store.dispose() }
  })

  test("leaving withdraws a joined read so a return can read the same edge immediately", async () => {
    const slow = Promise.withResolvers<Range>()
    const fake = session([slow.promise, { blocks: [...changedPage(), textBlock("b240")], startBlockIndex: 120, hasBefore: true }, { blocks: blocks(0, 121), startBlockIndex: 0 }])
    const signals: AbortSignal[] = []
    const store = createTranscriptStore({
      sessionId: SESSION,
      connection: { ...fake.connection, query(request, options) {
        if (request.type === "outputRange" && options?.signal) signals.push(options.signal)
        return fake.connection.query(request, options)
      } },
    })
    try {
      await store.open()
      store.readAhead(true)
      const before = store.loadOlder()
      await settle()
      store.readAhead(false)
      assert.equal(signals[0]?.aborted, true)
      store.readAhead(true)
      const after = store.loadOlder()
      assert.notEqual(after, before)
      assert.equal(await after, true)
      slow.resolve({ blocks: blocks(120, 121), startBlockIndex: 120, hasBefore: true })
      assert.equal(await before, false)
      assert.equal(contentOf(store.view, "b200"), "done")
    } finally { slow.resolve({ blocks: [], startBlockIndex: 0 }); store.dispose() }
  })

  test("a live append never trims itself or the prepared screens above a following reader", async () => {
    const fake = session()
    const reader = { following: true, blockIds: ["text:b350"], nearby: ["text:b120", "text:b359"] }
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, reader: () => reader, maxResidentBlocks: 120 })
    try {
      await store.open()
      store.readAhead(true)
      await settle()
      await store.loadOlder()
      for (let index = 360; index < 365; index++) {
        fake.emit({ type: "patch", patch: deltaPatch(index - 259, index - 260, index, textBlock(`b${index}`)) })
        assert.equal(store.view.atTail, true)
        assert.equal(store.view.startBlockIndex, 120)
        assert.equal(blockIdentity(store.view.blocks.at(-1)!), `text:b${index}`)
      }
      assert.equal(fake.anchors.length, 2)
    } finally { store.dispose() }
  })

  test("a hidden chat cannot resume a background read on a new connection", async () => {
    const pending = Promise.withResolvers<Range>()
    const fake = session([pending.promise])
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await settle()
      store.readAhead(true)
      assert.equal(fake.anchors.length, 1)
      fake.lanes.end()
      fake.emit(LANE_BREAK)
      pending.reject(new RuntimeLaneLost(new Error("closed")))
      await settle()
      store.readAhead(false)
      fake.lanes.open()
      await settle()
      assert.equal(fake.anchors.length, 1)
    } finally { store.dispose() }
  })

  test("a following reader keeps the live end: an older page fills only the room the bound leaves", async () => {
    const fake = fakeConnection({
      windows: [{ blocks: blocks(4, 4), startBlockIndex: 4, totalBlocks: 8, hasBefore: true }],
      ranges: [{ blocks: blocks(0, 4), startBlockIndex: 0, hasBefore: false }],
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, maxResidentBlocks: 6, reader: () => ({ following: true, blockIds: ["text:b7"] }) })
    try {
      await settle()
      store.readAhead(true)
      await settle()
      assert.equal(await store.loadOlder(), true)
      assert.deepEqual(store.view.blocks, blocks(2, 6))
      assert.equal(store.view.atTail, true)
      assert.equal(store.view.hasBefore, true)
      assert.equal(await store.loadOlder(), false, "a full window reads and trims nothing")
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 8, textBlock("b8")) })
      assert.deepEqual(store.view.blocks, blocks(3, 6), "live output still applies")
      assert.equal(fake.anchors.length, 1)
    } finally { store.dispose() }
  })

  test("a folded screen can extend past the block budget and keeps room to reverse direction", async () => {
    const fake = session()
    let reader = { following: true, blockIds: ["text:b350"], nearby: ["text:b300", "text:b359"] }
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, reader: () => reader, maxResidentBlocks: 120 })
    try {
      await settle()
      store.readAhead(true)
      await settle()
      assert.equal(await store.loadOlder(), true)
      assert.deepEqual(store.view.blocks, blocks(120, 240), "the requested page and the live end both fit")
      reader = { following: false, blockIds: ["text:b160"], nearby: ["text:b125", "text:b280"] }
      assert.equal(await store.loadOlder(), true)
      assert.deepEqual(store.view.blocks, blocks(0, 281), "keep a screen beyond the reader, not the whole chat")
      reader = { following: false, blockIds: ["text:b200"], nearby: ["text:b70", "text:b250"] }
      assert.equal(await store.loadNewer(), true)
      await settle()
      assert.deepEqual(store.view.blocks, blocks(70, 290))
      assert.equal(store.view.atTail, true)
      assert.equal(store.view.appliedOutputPosition, 100)
      assert.equal(fake.windowCalls, 1, "an unchanged live end keeps the original snapshot proof")
      assert.equal(fake.anchors.length, 2)
    } finally { store.dispose() }
  })

  test("output trimmed a block at a time pages back as whole pages and returns to the live end with no read", async () => {
    const fake = fakeConnection({
      windows: [
        { blocks: blocks(4, 4), startBlockIndex: 4, totalBlocks: 8, hasBefore: true },
        { blocks: blocks(14, 2), startBlockIndex: 14, totalBlocks: 16, hasBefore: true, snapshotPosition: 108 },
      ],
      ranges: [{ blocks: blocks(0, 5), startBlockIndex: 0, hasBefore: false }],
    })
    let following = true
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, maxResidentBlocks: 6, pageBlocks: 8, reader: () => ({ following, blockIds: [] }) })
    try {
      await settle()
      store.readAhead(true)
      await settle()
      for (let index = 8; index < 16; index++) fake.emit({ type: "patch", patch: deltaPatch(101 + index - 8, 100 + index - 8, index, textBlock(`b${index}`)) })
      assert.deepEqual(store.view.blocks, blocks(10, 6))
      following = false
      assert.equal(await store.loadOlder(), true)
      assert.equal(store.view.startBlockIndex, 2, "one page of eight blocks")
      assert.equal(await store.loadOlder(), true)
      assert.equal(store.view.startBlockIndex, 0)
      while (store.view.hasNewer) assert.equal(await store.loadNewer(), true)
      assert.equal(contentOf(store.view, "b15"), "b15")
      assert.equal(store.view.startBlockIndex! + store.view.blocks.length, 16)
      assert.equal(fake.anchors.length, 1, "paging read nothing")
      await settle()
      assert.equal(store.view.atTail, true, "the window rejoined the live end")
    } finally { store.dispose() }
  })

  test("a detached window pages through a live append without waiting for the connection", async () => {
    const fake = fakeConnection({
      windows: [
        { blocks: blocks(240, 120), startBlockIndex: 240, totalBlocks: 360, hasBefore: true },
      ],
      ranges: [
        { blocks: blocks(120, 120), startBlockIndex: 120, hasBefore: true },
        { blocks: blocks(0, 120), startBlockIndex: 0, hasBefore: false },
      ],
    })
    const store = createTranscriptStore({
      connection: fake.connection, sessionId: SESSION, maxResidentBlocks: 240, recoveryMaxAttempts: 1,
      reader: () => ({ following: false, blockIds: ["text:b130"] }),
    })
    try {
      await settle()
      store.readAhead(true)
      await settle()
      await store.loadOlder()
      await store.loadOlder()
      assert.deepEqual(store.view.blocks, blocks(0, 240))
      assert.equal(store.view.atTail, false, "the bound trimmed the live end")
      // The live end streams on while the window is away from it.
      fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: 101, prevPosition: 100, payload: { kind: "output.delta", delta: {
        visibleMessageCount: 360, blocks: [{ kind: "append-content", index: 359, blockId: "text:b359", contentOffset: 4, text: " more" }],
      } } } })
      await settle()
      assert.equal(fake.windowCalls, 1, "the stream updated the page while the reader was away")
      assert.equal(await store.loadNewer(), true)
      assert.deepEqual(store.view.blocks.slice(0, -1), blocks(120, 239))
      assert.equal(fake.anchors.length, 2, "with no read")
      assert.equal(contentOf(store.view, "b359"), "b359 more")
      await settle()
      assert.equal(store.view.atTail, true)
      assert.equal(store.view.appliedOutputPosition, 101)
      assert.equal(fake.windowCalls, 1, "the watched changes carry the original tail proof forward")
    } finally { store.dispose() }
  })
})
