import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { jest } from "bun:test"

import { outputCursor } from "../../../../../../src/protocol/transcript/output-protocol-types.js"
import { createTranscriptStore, type TranscriptChange } from "../../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { RuntimeLaneLost } from "../../../../../../src/protocol/client/runtime/connection-failures.js"
import { blockIdentity } from "../../../../../../src/protocol/transcript/block-identity.js"
import type { FrontendOutputBlock } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { LANE_BREAK } from "../../../../../helpers/fake-lanes.js"
import { SESSION, blocks, textBlock, toolBlock, fakeConnection, historyWindow, deltaPatch, settle, type WindowSpec } from "./_transcript-store-fixtures.js"

/** A phone reader in the middle of four pages, 420 to 899, over a runtime that
 *  holds `rows` and can change them while the store is away. */
async function pagedReader(maxResidentBlocks = 600) {
  const rows = blocks(0, 900)
  let position = 100
  let held: Promise<void> | undefined
  const fake = fakeConnection({
    windows: [async (request) => { const served = historyWindow(rows, request, position); await held; return served }],
    ranges: [660, 540, 420].map((start) => ({ blocks: blocks(start, 121), startBlockIndex: start, hasBefore: true })),
  })
  let visible = ["text:b600", "text:b601"]
  const store = createTranscriptStore({
    connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1, maxResidentBlocks,
    reader: () => ({ following: false, blockIds: visible, nearby: ["text:b590", "text:b610"] }),
  })
  await settle()
  while ((store.view.startBlockIndex ?? 0) > 420) assert.equal(await store.loadOlder(), true)
  assert.equal(store.view.blocks.length, 480)
  return {
    fake, store, rows,
    ids: () => store.view.blocks.map(blockIdentity),
    /** Changes what the runtime holds, which only a later read serves. */
    away(change: () => void) { change(); position += 100 },
    hold(until: Promise<void>) { held = until },
    scrollTo(...ids: string[]) { visible = ids },
    rebase() { fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: position + 1, prevPosition: position, payload: { kind: "runtime.invalidate", reason: "rebase" } } }) },
    position: () => position,
  }
}

// The reader's identities survive recovery; only following or explicit
// navigation chooses the live end.
describe("transcript store rejoin", () => {
  for (const above of [0, 3]) test(`a reattach and then a rebase keep every loaded row of a reader in history, with ${above} rows written above the window`, async () => {
    const { fake, store, rows, ids, away, rebase } = await pagedReader()
    try {
      const loaded = ids()
      const generation = store.windowGeneration
      const reasons: string[] = []
      store.onChange((change) => { if (change.kind === "window") reasons.push(change.reason) })
      for (const [pass, recover] of [fake.reconnect, rebase].entries()) {
        away(() => {
          rows.splice(20, 0, ...Array.from({ length: above }, (_, row) => textBlock(`above${pass}-${row}`)))
          rows[rows.findIndex((block) => blockIdentity(block) === "text:b500")] = textBlock("b500", `changed ${pass}`)
        })
        const reads = fake.windowCalls
        recover()
        await settle()
        assert.deepEqual(ids(), loaded)
        assert.equal(store.view.startBlockIndex, 420 + above * (pass + 1))
        assert.deepEqual(store.view.blocks[80], textBlock("b500", `changed ${pass}`))
        assert.equal(store.windowGeneration, generation)
        assert.equal(store.windowCurrent, true)
        assert.equal(fake.windowCalls, reads + 1)
      }
      assert.deepEqual(reasons, ["merge", "merge"])
    } finally { store.dispose() }
  })

  test("a reader who scrolls inside the window while the recovery reads is accepted without a second read", async () => {
    const { fake, store, ids, hold, scrollTo } = await pagedReader()
    const reading = Promise.withResolvers<void>()
    try {
      const loaded = ids()
      const reads = fake.windowCalls
      hold(reading.promise)
      fake.reconnect()
      await settle()
      scrollTo("text:b480", "text:b481")
      reading.resolve()
      await settle()
      assert.deepEqual(ids(), loaded)
      assert.equal(store.windowCurrent, true)
      assert.equal(fake.windowCalls, reads + 1)
    } finally { store.dispose() }
  })

  // An unfinished message and a notice with a minted id exist only in the
  // runtime that restarted, so either edge of the window can retire.
  test("rows that a restart retires at the edges take no surviving row with them", async () => {
    const { fake, store, rows, ids, away } = await pagedReader()
    try {
      const loaded = ids()
      away(() => { rows.splice(898, 2); rows.splice(420, 1) })
      fake.reconnect()
      await settle()
      assert.deepEqual(ids(), loaded.slice(1, -2))
      assert.equal(store.view.startBlockIndex, 420)
      assert.equal(store.windowCurrent, true)
    } finally { store.dispose() }
  })

  test("a full window keeps its loaded rows, the rows written between them, and drains the output that arrived during the read", async () => {
    const { fake, store, rows, ids, away, hold, position } = await pagedReader(480)
    const reading = Promise.withResolvers<void>()
    try {
      const loaded = ids()
      away(() => { rows.splice(450, 0, textBlock("between")) })
      hold(reading.promise)
      fake.reconnect()
      await settle()
      const live = position()
      fake.emit({ type: "patch", patch: deltaPatch(live + 1, live, 901, textBlock("live")) })
      fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: live + 2, prevPosition: live + 1, payload: { kind: "output.delta", delta: {
        visibleMessageCount: 902, blocks: [{ kind: "append-content", index: 601, blockId: "text:b600", contentOffset: 4, text: "!" }],
      } } } })
      reading.resolve()
      await settle()
      assert.deepEqual(ids(), [...loaded.slice(0, 30), "text:between", ...loaded.slice(30)])
      assert.deepEqual(store.view.blocks[181], textBlock("b600", "b600!"))
      assert.equal(store.view.hasNewer, true, "the live row past the full window waits as newer output")
    } finally { store.dispose() }
  })

  for (const revision of ["rebase", "truncate"] as const) test(`${revision} retains a finite protected span beyond the nominal resident bound`, async () => {
    const original = ["a", "b", "c", "d"].map((id) => textBlock(id))
    const rebased = [textBlock("a"), textBlock("inserted"), ...original.slice(1)]
    const fake = fakeConnection({ windows: [
      { blocks: original, startBlockIndex: 0, totalBlocks: 4 },
      { blocks: rebased, startBlockIndex: 2, totalBlocks: 30, hasBefore: true, hasAfter: true, snapshotPosition: 200,
        membership: [{ blockId: "text:a", index: 2 }, { blockId: "text:b", index: 4 }, { blockId: "text:c", index: 5 }, { blockId: "text:d", index: 6 }] },
    ] })
    let following = true
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, maxResidentBlocks: 4, reader: () => ({ following, blockIds: original.map(blockIdentity) }) })
    try {
      await settle()
      following = false
      const reasons: string[] = []
      store.onChange((change) => { if (change.kind === "window") reasons.push(change.reason) })
      fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: 101, prevPosition: 100, payload: revision === "rebase"
        ? { kind: "runtime.invalidate", reason: "rebase" }
        : { kind: "output.delta", delta: { visibleMessageCount: 4, truncateTo: 0, blocks: [] } } } })
      assert.deepEqual(store.view.blocks, original, "a coordinate revision does not clear the held presentation")
      await settle()
      assert.deepEqual(store.view.blocks, rebased)
      assert.equal(store.view.startBlockIndex, 2)
      assert.deepEqual(reasons, ["merge"])
      assert.equal(store.windowCurrent, true)
    } finally { store.dispose() }
  })

  test("a reader who scrolls to a row that the recovery did not serve is read again, never presented without that row", async () => {
    const { fake, store, rows, ids, away, hold, scrollTo } = await pagedReader()
    const reading = Promise.withResolvers<void>()
    const adopted: string[][] = []
    try {
      const loaded = ids()
      const reads = fake.windowCalls
      store.onChange((change) => { if (change.kind === "window") adopted.push(ids()) })
      // The whole named edge retires, so the read starts at the visible row.
      away(() => { rows.splice(420, 8) })
      hold(reading.promise)
      fake.reconnect()
      await settle()
      scrollTo("text:b480")
      reading.resolve()
      await settle()
      assert.deepEqual(adopted, [loaded.slice(60)])
      assert.equal(fake.windowCalls, reads + 2)
    } finally { store.dispose() }
  })

  for (const successor of [200, "final"] as const) test(`pending anchored settlement services its ${successor} successor`, async () => {
    const pending = Promise.withResolvers<WindowSpec>()
    const fake = fakeConnection({ windows: [
      { blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 },
      pending.promise,
      { blocks: [textBlock("a", "updated")], startBlockIndex: 0, totalBlocks: 1, snapshotPosition: 200,
        membership: [{ blockId: "text:a", index: 0 }] },
      { blocks: [textBlock("tail")], startBlockIndex: 29, totalBlocks: 30, snapshotPosition: 201 },
    ] })
    let following = true
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, reader: () => ({ following, blockIds: ["text:a"] }) })
    try {
      await settle()
      following = false
      store.recoverSettlement(110)
      await settle()
      store.recoverSettlement(successor)
      pending.resolve({ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1, snapshotPosition: 110,
        membership: [{ blockId: "text:a", index: 0 }] })
      await settle()
      assert.equal(store.view.appliedOutputPosition, 200)
      assert.deepEqual(store.view.blocks, [textBlock("a", "updated")])
      assert.equal(store.windowCurrent, true)
      assert.equal(store.settledOutputRecovery, typeof successor === "string" ? successor : undefined)
      assert.equal(fake.windowCalls, typeof successor === "string" ? 4 : 3)
    } finally { store.dispose() }
  })

  for (const proof of ["ok", "failed", "unavailable"] as const) test(`opaque settlement ${proof} proof never replaces or invalidates an anchored reading window`, async () => {
    const pending = Promise.withResolvers<WindowSpec>()
    const fake = fakeConnection({ windows: [
      { blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 0, totalBlocks: 2 },
      { blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 4, totalBlocks: 30, hasAfter: true, snapshotPosition: 200,
        membership: [{ blockId: "text:a", index: 4 }, { blockId: "text:b", index: 5 }] },
      pending.promise,
    ] })
    let following = true
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1, reader: () => ({ following, blockIds: ["text:a", "text:b"] }) })
    try {
      await settle()
      following = false
      store.recoverSettlement("final")
      await settle()
      assert.equal(store.windowCurrent, true, "the protected read has installed before the tail proof completes")
      const resident = store.view.blocks
      if (proof === "failed") pending.reject(new Error("offline"))
      else pending.resolve({ blocks: [textBlock("tail")], startBlockIndex: 29, totalBlocks: 30, snapshotPosition: 201,
        ...(proof === "unavailable" ? { unavailable: { title: "Unavailable", message: "Unavailable", diagnostic: "Unavailable" } } : {}) })
      await settle()
      assert.equal(store.view.blocks, resident)
      assert.deepEqual(store.view.blocks, [textBlock("a"), textBlock("b")])
      assert.equal(store.view.startBlockIndex, 4)
      assert.equal(store.view.atTail, false)
      assert.equal(store.windowCurrent, true)
      assert.equal(store.settledOutputRecovery, proof === "ok" ? "final" : undefined)
      fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: 201, prevPosition: 200, payload: { kind: "output.delta", delta: {
        visibleMessageCount: 30, blocks: [{ kind: "append-content", index: 4, blockId: "text:a", contentOffset: 1, text: "!" }],
      } } } })
      assert.deepEqual(store.view.blocks, [textBlock("a", "a!"), textBlock("b")])
      store.recoverSettlement("final")
      await settle()
      assert.equal(store.windowCurrent, true)
      assert.equal(store.settledOutputRecovery, proof === "ok" ? "final" : undefined)
      assert.equal(fake.windowCalls, 3)
    } finally { store.dispose() }
  })

  test("a pending anchored recovery adopts current coordinates before draining retained-row patches", async () => {
    const pending = Promise.withResolvers<WindowSpec>()
    const fake = fakeConnection({ windows: [
      { blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 0, totalBlocks: 2 },
      pending.promise,
    ] })
    let following = true
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, reader: () => ({ following, blockIds: ["text:a", "text:b"] }) })
    try {
      await settle()
      following = false
      fake.reconnect()
      const held = store.view.blocks
      fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: 201, prevPosition: 200, payload: { kind: "output.delta", delta: {
        visibleMessageCount: 20, blocks: [{ kind: "append-content", index: 4, blockId: "text:a", contentOffset: 1, text: "!" }],
      } } } })
      assert.equal(store.view.blocks, held)
      assert.equal(store.windowCurrent, false)
      const changes: TranscriptChange[] = []
      const publishedCurrent: boolean[] = []
      store.onChange((change) => {
        changes.push(change)
        if (change.kind === "window") publishedCurrent.push(store.windowCurrent)
      })
      pending.resolve({ blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 4, totalBlocks: 20, hasAfter: true, snapshotPosition: 200,
        membership: [{ blockId: "text:a", index: 4 }, { blockId: "text:b", index: 5 }] })
      await settle()
      assert.deepEqual(changes.filter((change) => change.kind === "deltas" || change.kind === "window"), [
        { kind: "window", reason: "merge", adopted: [textBlock("a"), textBlock("b"), textBlock("a", "a!")] },
      ])
      assert.deepEqual(publishedCurrent, [true])
      assert.deepEqual(store.view.blocks, [textBlock("a", "a!"), textBlock("b")])
      assert.equal(store.view.startBlockIndex, 4)
      assert.equal(store.windowCurrent, true)
      assert.equal(fake.windowCalls, 2)
    } finally { store.dispose() }
  })

  for (const failure of ["incomplete", "unavailable", "failed"] as const) test(`a ${failure} protected recovery holds its presentation non-current`, async () => {
    const pending = Promise.withResolvers<WindowSpec>()
    const fake = fakeConnection({ windows: [
      { blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 0, totalBlocks: 2 }, pending.promise,
    ] })
    let following = true
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1, reader: () => ({ following, blockIds: ["text:a", "text:b"] }) })
    try {
      await settle()
      following = false
      const held = store.view.blocks
      fake.reconnect()
      if (failure === "failed") pending.reject(new Error("offline"))
      else pending.resolve({
        blocks: [textBlock("a")], startBlockIndex: 7, totalBlocks: 20, hasAfter: true, snapshotPosition: 200,
        membership: [{ blockId: "text:a", index: 7 }, { blockId: "text:b", index: 8 }],
        ...(failure === "unavailable" ? { unavailable: { title: "Unavailable", message: "Unavailable", diagnostic: "Unavailable" } } : {}),
      })
      await settle()
      assert.equal(store.view.blocks, held)
      assert.equal(store.view.startBlockIndex, 0)
      assert.equal(store.windowCurrent, false)
    } finally { store.dispose() }
  })

  test("only authoritative absence retires the protected subject and selects its prior neighbour", async () => {
    const fake = fakeConnection({ windows: [
      { blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 0, totalBlocks: 2 },
      { blocks: [textBlock("a")], startBlockIndex: 3, totalBlocks: 20, hasAfter: true, snapshotPosition: 200,
        membership: [{ blockId: "text:b", index: null }, { blockId: "text:a", index: 3 }] },
    ] })
    let following = true
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, reader: () => ({ following, blockIds: ["text:b"] }) })
    try {
      await settle()
      following = false
      fake.reconnect()
      await settle()
      assert.deepEqual(store.view.blocks, [textBlock("a")])
      assert.equal(store.view.startBlockIndex, 3)
      assert.equal(store.windowCurrent, true)
    } finally { store.dispose() }
  })

  test("a tail read lost with its lane shows no failure and reads again when the next lane opens", async () => {
    const diagnostics: string[] = []
    const fake = fakeConnection({
      windowFailures: [new RuntimeLaneLost(new Error("the runtime event lane ended"))],
      windows: [{ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 }],
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, onDiagnostic: (message) => diagnostics.push(message) })
    await settle()
    assert.equal(fake.windowCalls, 1)
    assert.notEqual(store.status, "recovery-failed")
    assert.deepEqual(diagnostics, [])
    fake.reconnect()
    await settle()
    assert.equal(fake.windowCalls, 2)
    assert.deepEqual(store.view.blocks, [textBlock("a")])
    store.dispose()
  })

  test("reattaches by merging the live tail into the resident window", async () => {
    const settled = toolBlock("completed", "done")
    const body = { blockId: "tool:call-1", content: "full body" }
    const pending = Promise.withResolvers<WindowSpec>()
    const fake = fakeConnection({
      windows: [
        { blocks: [textBlock("a"), settled], startBlockIndex: 0, totalBlocks: 2 },
        pending.promise,
      ],
      body,
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()
    await store.hydrateBody("call-1")
    const installed = store.windowGeneration
    const changes: TranscriptChange[] = []
    const streaming = { content: "partial" }
    const publications: { current: boolean; streaming: unknown }[] = []
    store.onChange((change) => {
      changes.push(change)
      if (change.kind === "window") publications.push({ current: store.windowCurrent, streaming: store.view.streamingToolText })
    })

    fake.reconnect()
    assert.equal(store.view.appliedOutputPosition, null, "reconnect clears coverage while its tail read is pending")
    fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: 201, prevPosition: 200, payload: { kind: "output.delta", delta: {
      visibleMessageCount: 4, blocks: [{ kind: "insert", index: 3, blockId: "text:d", block: textBlock("d") }],
      streamingToolTextOps: [{ kind: "set", toolUseId: "running", entry: streaming }],
    } } } })
    pending.resolve({ blocks: [{ ...settled }, textBlock("c")], startBlockIndex: 1, totalBlocks: 3, snapshotPosition: 200 })
    await settle()
    assert.equal(store.windowGeneration, installed, "a merge keeps the window")
    assert.deepEqual(changes.filter((change) => change.kind === "deltas" || change.kind === "window"), [
      { kind: "window", reason: "merge", adopted: [settled, textBlock("c"), textBlock("d")] },
    ])
    assert.deepEqual(publications, [{ current: true, streaming: { running: streaming } }])

    assert.deepEqual(store.view.blocks.map((b) => ("id" in b ? b.id : "")), ["a", "call-1", "c", "d"], "what was resident before the live window stays, the window lands on top")
    assert.deepEqual(store.view.bodies["call-1"], body, "a body fetched for a block the reattach did not change is kept")
    assert.equal(store.view.totalBlocks, 4)
    assert.equal(store.view.startBlockIndex, 0)
    assert.equal(store.view.appliedOutputPosition, 201)
    store.dispose()
  })

  test("drops a fetched body whose block changed while away", async () => {
    const before = toolBlock("completed", "first")
    const after = toolBlock("completed", "rewritten")
    const fake = fakeConnection({
      windows: [
        { blocks: [textBlock("a"), before], startBlockIndex: 0, totalBlocks: 2 },
        { blocks: [after], startBlockIndex: 1, totalBlocks: 2, snapshotPosition: 200 },
      ],
      body: { blockId: "tool:call-1", content: "stale body" },
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()
    await store.hydrateBody("call-1")

    fake.reconnect()
    await settle()

    assert.deepEqual(store.view.blocks, [textBlock("a"), after])
    assert.equal(store.view.bodies["call-1"], undefined)
    store.dispose()
  })

  test("recovers a protected off-tail row instead of installing a disjoint live tail", async () => {
    const fake = fakeConnection({
      windows: [
        { blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 0, totalBlocks: 2 },
        { blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 4, totalBlocks: 20, hasBefore: true, hasAfter: true, snapshotPosition: 200,
          membership: [{ blockId: "text:a", index: 4 }, { blockId: "text:b", index: 5 }] },
        { blocks: [textBlock("x"), textBlock("y")], startBlockIndex: 18, totalBlocks: 20, hasBefore: true, snapshotPosition: 201 },
      ],
    })
    let following = true
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, reader: () => ({ following, blockIds: ["text:a", "text:b"] }) })
    await settle()
    following = false
    const generation = store.windowGeneration
    fake.reconnect()
    await settle()

    assert.deepEqual(store.view.blocks.map((b) => ("id" in b ? b.id : "")), ["a", "b"])
    assert.deepEqual(fake.windowAnchors[1], { kind: "residentSpan", blockIds: ["text:a", "text:b"], candidates: [] })
    assert.equal(store.view.startBlockIndex, 4)
    assert.equal(store.windowGeneration, generation)
    assert.equal(store.windowCurrent, true)
    assert.equal(store.view.hasNewer, true)
    assert.equal(store.view.hasBefore, true)
    await store.jumpToLatest()
    assert.deepEqual(store.view.blocks, [textBlock("x"), textBlock("y")])
    store.dispose()
  })

  for (const jumpDuringPaging of [false, true]) test(`returns to latest ${jumpDuringPaging ? "during" : "after"} history paging`, async () => {
    const older = Array.from({ length: 40 }, (_, i) => textBlock(`o${i}`))
    const fake = fakeConnection({
      windows: [
        { blocks: [textBlock("tail")], startBlockIndex: 40, totalBlocks: 41, hasBefore: true },
        { blocks: [textBlock("tail"), textBlock("live"), textBlock("newer")], startBlockIndex: 40, totalBlocks: 43, hasBefore: true, snapshotPosition: 200 },
      ],
      ranges: [{ blocks: [...older, textBlock("tail")], startBlockIndex: 0, hasBefore: false }],
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, maxResidentBlocks: 10 })
    await settle()
    const installed = store.windowGeneration
    const paging = store.loadOlder()
    const jumping = jumpDuringPaging ? store.jumpToLatest() : undefined
    assert.equal(await paging, true)
    if (jumping) {
      await jumping
      assert.equal(store.view.atTail, true)
      assert.equal(store.view.appliedOutputPosition, 200)
      store.dispose()
      return
    }
    assert.equal(store.view.atTail, false)
    assert.equal(store.windowGeneration, installed, "an older page keeps the window")
    assert.equal(store.view.blocks.length, 10, "the window stays bounded")
    // Trimming the head would discard the page just fetched, which is what made
    // paging a no-op the moment the window filled.
    const first = store.view.blocks[0]
    assert.equal(first && "id" in first ? first.id : "", "o0", "the fetched page is what is resident")
    assert.equal(store.view.atTail, false, "the window no longer reaches the live end")
    assert.equal(store.view.appliedOutputPosition, null, "a detached window does not claim live output coverage")
    assert.equal(store.view.hasNewer, true, "the trimmed live end is newer output the reader can page to")

    const resident = store.view.blocks
    const residentBodies = store.view.bodies
    const residentGroups = store.view.groups
    const changes: string[] = []
    store.onChange((change) => changes.push(change.kind))

    fake.emit({ type: "patch", patch: deltaPatch(101, 100, 41, textBlock("live")) })
    fake.emit({ type: "patch", patch: {
      cursor: outputCursor(SESSION), position: 102, prevPosition: 101,
      payload: { kind: "output.delta", delta: { visibleMessageCount: 43, blocks: [], streamingOutputChars: 12 } },
    } })

    assert.equal(store.view.blocks, resident, "the present is not spliced into the past")
    assert.equal(store.view.bodies, residentBodies)
    assert.equal(store.view.groups, residentGroups)
    assert.equal(store.view.hasNewer, true, "but the reader is told there is more")
    assert.equal(store.view.visibleMessageCount, 43)
    assert.equal(store.view.streamingOutputChars, 12, "the live count moves while the reader reads history")
    assert.deepEqual(changes, ["status", "status"], "each changed authoritative count notifies while detached")

    fake.reconnect()
    await settle()

    assert.equal(store.view.blocks, resident, "history stays exactly as the reader left it")
    assert.equal(store.view.hasNewer, true, "and the reader is told the live end moved on")
    assert.equal(store.view.appliedOutputPosition, null)
    assert.equal(store.windowGeneration, installed, "a detached reattach keeps the window")
    await store.jumpToLatest()
    assert.equal(store.view.appliedOutputPosition, 200, "only returning to an attached tail restores coverage")
    assert.equal(store.windowGeneration, installed + 1, "the latest tail replaces the window even where it overlaps")
    store.dispose()
  })

  for (const invalidation of [
    { cursor: { scope: "workspace", domain: "runtime" }, reason: "overflow" },
    { cursor: outputCursor(SESSION), reason: "overflow" },
  ] as const) {
    test(`merges the live tail after a ${invalidation.cursor.domain} ${invalidation.reason} invalidation instead of repaving`, async () => {
      const fake = fakeConnection({
        windows: [
          { blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 0, totalBlocks: 2 },
          { blocks: [textBlock("b"), textBlock("c")], startBlockIndex: 1, totalBlocks: 3, snapshotPosition: 200 },
        ],
      })
      const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
      await settle()
      const changes: Parameters<Parameters<typeof store.onChange>[0]>[0][] = []
      store.onChange((change) => { changes.push(change) })

      fake.emit({ type: "patch", patch: { cursor: invalidation.cursor, position: 150, prevPosition: 0, payload: { kind: "runtime.invalidate", reason: invalidation.reason } } })
      await settle()

      const windows = changes.filter((change) => change.kind === "window")
      assert.deepEqual(windows.map((change) => change.kind === "window" ? change.reason : ""), ["merge"], "the resident coordinates stayed valid, so the pane keeps its rows and scroll place")
      assert.deepEqual(store.view.blocks.map((b) => ("id" in b ? b.id : "")), ["a", "b", "c"])
      assert.equal(store.view.appliedOutputPosition, 200)
      store.dispose()
    })
  }

  test("watches before seeding each lane, pauses across a break and releases on disposal", async () => {
    const fake = fakeConnection({ laneOpen: false, windows: [
      { blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 },
      { blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 0, totalBlocks: 2, snapshotPosition: 101 },
    ] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await settle()
      assert.equal(fake.windowCalls, 0)
      fake.lanes.open()
      await settle()
      assert.deepEqual(fake.calls, ["watch s1", "read outputWindow"])
      assert.deepEqual(store.view.blocks, [textBlock("a")])
      fake.publish({ type: "patch", patch: deltaPatch(101, 100, 1, textBlock("b")) })
      assert.deepEqual(store.view.blocks.map(blockIdentity), ["text:a", "text:b"])
      assert.equal(store.view.appliedOutputPosition, 101)

      fake.lanes.end()
      fake.emit(LANE_BREAK)
      await settle()
      assert.equal(fake.windowCalls, 1, "the read waits for the next attach")
      assert.equal(store.status, "ready")
      assert.deepEqual(store.view.blocks.map(blockIdentity), ["text:a", "text:b"])
      assert.equal(store.view.appliedOutputPosition, null)

      fake.lanes.open()
      await settle()
      assert.deepEqual(fake.calls.slice(-2), ["watch s1", "read outputWindow"])
      fake.publish({ type: "patch", patch: deltaPatch(102, 101, 2, textBlock("c")) })
      assert.deepEqual(store.view.blocks.map(blockIdentity), ["text:a", "text:b", "text:c"])
      assert.equal(store.windowCurrent, true)
    } finally { store.dispose() }
    assert.equal(fake.lanes.watching(SESSION), false)
  })

  test("holds the streamed character count that the read served, each delta states, and a repave serves again", async () => {
    const fake = fakeConnection({ windows: [
      { blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1, streamingOutputChars: 3 },
      { blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1, streamingOutputChars: 2 },
    ] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()
    assert.equal(store.view.streamingOutputChars, 3)

    const changes: string[] = []
    store.onChange((change) => changes.push(change.kind))
    fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: 101, prevPosition: 100, payload: { kind: "output.delta", delta: { blocks: [], streamingOutputChars: 9 } } } })
    assert.equal(store.view.streamingOutputChars, 9)
    assert.deepEqual(store.view.blocks, [textBlock("a")])
    assert.deepEqual(changes, ["deltas"])
    fake.emit({ type: "patch", patch: deltaPatch(102, 101, 1, textBlock("b")) })
    assert.equal(store.view.streamingOutputChars, 9, "a delta that does not state the count keeps it")

    fake.reconnect()
    await settle()
    assert.equal(store.view.streamingOutputChars, 2)
    store.dispose()
  })

  // While the first read is out, live output is held unseeded and the hold's
  // own deadline asks for recovery. That read already answers it: discarding
  // it for another would leave the pane loading for as long as each read
  // outlasts the deadline and the session streams.
  test("a read that outlasts the hold deadline still seeds and drains the output that arrived meanwhile", async () => {
    const pending = Promise.withResolvers<WindowSpec>()
    const fake = fakeConnection({ windows: [pending.promise] })
    jest.useFakeTimers()
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await settle()
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 1, textBlock("live1")) })
      jest.advanceTimersByTime(2_000)
      fake.emit({ type: "patch", patch: deltaPatch(102, 101, 2, textBlock("live2")) })
      pending.resolve({ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1, snapshotPosition: 100 })
      await settle()
      assert.deepEqual(store.view.blocks, [textBlock("a"), textBlock("live1"), textBlock("live2")])
      assert.equal(store.view.appliedOutputPosition, 102)
      assert.equal(fake.windowCalls, 1)
    } finally { store.dispose(); jest.useRealTimers() }
  })

  // A reload queued behind a slow page keeps live output applying to the
  // seeded window, so a gap that opens then is the seeded window's gap. The
  // reload's read may answer from before it or never run, so the gap's
  // deadline still asks for its own repair rather than wait on the reload.
  test("a gap that opens while a reload waits behind a slow page still asks for its repair at the deadline", async () => {
    const page = Promise.withResolvers<{ blocks: FrontendOutputBlock[]; startBlockIndex: number; hasBefore?: boolean }>()
    const fake = fakeConnection({
      windows: [
        { blocks: [textBlock("a")], startBlockIndex: 4, totalBlocks: 5, hasBefore: true, snapshotPosition: 100 },
        { blocks: ["a", "b", "c"].map((id) => textBlock(id)), startBlockIndex: 4, totalBlocks: 7, hasBefore: true, snapshotPosition: 102 },
      ],
      ranges: [page.promise],
    })
    let recoveries = 0
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, onDiagnostic: (message) => { if (message === "transcript recovering") recoveries += 1 } })
    try {
      await settle()
      const paging = store.loadOlder()
      const refreshing = store.refresh()
      jest.useFakeTimers()
      // Position 101 never reaches this client.
      fake.emit({ type: "patch", patch: deltaPatch(102, 101, 6, textBlock("c")) })
      assert.equal(store.windowCurrent, true, "the queued reload holds nothing")
      jest.advanceTimersByTime(2_000)
      assert.equal(recoveries, 1)
      assert.equal(store.windowCurrent, false)
      jest.useRealTimers()
      page.resolve({ blocks: [textBlock("z")], startBlockIndex: 3, hasBefore: true })
      await paging
      await refreshing
      await settle()
      assert.deepEqual(store.view.blocks.slice(-3), ["a", "b", "c"].map((id) => textBlock(id)))
      assert.equal(store.view.appliedOutputPosition, 102)
      assert.equal(fake.windowCalls, 2, "the reload and the repair share one read")
    } finally { store.dispose(); jest.useRealTimers() }
  })
})
