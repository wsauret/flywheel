import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { jest } from "bun:test"
import { Schema } from "effect"

import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../../src/protocol/transcript/block-identity.js"
import { outputCursor } from "../../../../../../src/protocol/transcript/output-protocol-types.js"
import { createTranscriptStore } from "../../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { backgroundReads } from "../../../../../../src/protocol/client/runtime/background-reads.js"
import { RuntimeLaneLost } from "../../../../../../src/protocol/client/runtime/connection-failures.js"
import type { HydratedOutputBlockBody, HydratedOutputGroupChildrenBatch } from "../../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { SESSION, textBlock, toolBlock, fakeConnection, deltaPatch, settle, type WindowSpec } from "./_transcript-store-fixtures.js"


function firstBlock(items: readonly FrontendOutputBlock[]): FrontendOutputBlock {
  const block = items[0]
  assert.ok(block)
  return block
}

describe("transcript store", () => {
  test("watch progress keeps both a pending read and the body it returns", async () => {
    const owner = { ...toolBlock("completed"), contentOmittedLines: 30, watchCommand: { processId: "p", lineCount: 0 } }
    const response = Promise.withResolvers<HydratedOutputBlockBody>()
    let reads = 0
    const bodyRead = () => { reads++; return response.promise }
    const fake = fakeConnection({ windows: [{ blocks: [owner], startBlockIndex: 0, totalBlocks: 1 }], body: bodyRead })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    const deliver = (lineCount: number) => fake.emit({ type: "patch", patch: deltaPatch(100 + lineCount, 99 + lineCount, 0,
      { ...owner, watchCommand: { ...owner.watchCommand, lineCount } }) })
    try {
      await settle()
      const pending = store.hydrateBody(owner.id)
      deliver(1)
      const joined = store.hydrateBody(owner.id)
      deliver(2)
      const body = { blockId: blockIdentity(owner), content: "full command output" }
      response.resolve(body)
      await Promise.all([pending, joined])
      assert.equal(reads, 1)
      assert.deepEqual(store.view.bodies[owner.id], body)
      deliver(3)
      assert.deepEqual(store.view.bodies[owner.id], body)
    } finally { store.dispose() }
  })

  test("starts known-empty without seeding the cursor and applies held output after the first read", async () => {
    const first = Promise.withResolvers<WindowSpec>()
    const fake = fakeConnection({ windows: [first.promise, { blocks: [textBlock("live")], startBlockIndex: 0, totalBlocks: 1, snapshotPosition: 101 }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, knownEmpty: true })

    try {
      assert.equal(store.status, "ready")
      assert.deepEqual(store.view.blocks, [])
      assert.equal(store.view.totalBlocks, 0)
      assert.equal(store.view.appliedOutputPosition, null)
      await settle()
      assert.equal(store.status, "ready", "the in-flight first read does not reopen loading")
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 0, textBlock("live")) })
      assert.deepEqual(store.view.blocks, [], "the unseeded intake holds live output")

      first.resolve({ blocks: [], startBlockIndex: 0, totalBlocks: 0 })
      await settle()

      assert.deepEqual(store.view.blocks, [textBlock("live")])
      assert.equal(store.view.appliedOutputPosition, 101)
      fake.reconnect()
      await settle()
      assert.deepEqual(fake.calls.filter((call) => call !== "release s1"), ["watch s1", "read outputWindow", "watch s1", "read outputWindow"])
      assert.equal(fake.lanes.watching(SESSION), true)
    } finally { store.dispose() }
    assert.equal(fake.lanes.watching(SESSION), false)
  })

  test("records an empty render of a session with output once per episode, however long it lasts, with its intake evidence and repeat count", async () => {
    const fake = fakeConnection({ windows: [{ blocks: [], startBlockIndex: 0, totalBlocks: 3, snapshotPosition: 100 }] })
    const diagnostics: Array<[string, unknown]> = []
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, onDiagnostic: (message, detail) => diagnostics.push([message, detail]) })
    const output = (position: number, delta: { visibleMessageCount: number; truncateTo?: number }) => fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position, prevPosition: position - 1, payload: { kind: "output.delta", delta: { blocks: [], ...delta } } } })
    try {
      await settle()
      jest.useFakeTimers()
      // A quiet pane is still empty: silence does not end the episode.
      jest.advanceTimersByTime(61_000)
      output(101, { visibleMessageCount: 3 })
      fake.emit({ type: "patch", patch: deltaPatch(102, 101, 0, textBlock("a")) })
      output(103, { visibleMessageCount: 1, truncateTo: 0 })
      output(104, { visibleMessageCount: 2 })
      store.dispose()
      assert.deepEqual(diagnostics, [
        ["transcript rendered no blocks for a session with output", { sessionId: SESSION, source: "read", status: "ready", heldPosition: 100, pendingCount: 0, totalBlocks: 3, visibleMessageCount: 3 }],
        ["transcript rendered no blocks again", { sessionId: SESSION, count: 1 }],
        ["transcript rendered no blocks for a session with output", { sessionId: SESSION, source: "patch", status: "ready", heldPosition: 103, pendingCount: 0, totalBlocks: 0, visibleMessageCount: 1 }],
        ["transcript rendered no blocks again", { sessionId: SESSION, count: 1 }],
      ])
    } finally { store.dispose(); jest.useRealTimers() }
  })

  test("hydrates user image bodies once without delaying transcript recovery", async () => {
    const block = { kind: "userMessage" as const, id: "u1", content: "[Image #1]", timestamp: 0, pending: false, injected: false, imageCount: 1 }
    const body = { blockId: "userMessage:u1", images: [{ mediaType: "image/png", data: "aGk=" }] }
    const entered = Promise.withResolvers<void>()
    const response = Promise.withResolvers<typeof body>()
    const requested: string[] = []
    const fake = fakeConnection({ windows: [{ blocks: [block], startBlockIndex: 0, totalBlocks: 1 }], body: async (id) => {
      requested.push(id)
      entered.resolve()
      return response.promise
    } })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()
    assert.deepEqual(requested, [])
    const first = store.hydrateBody("u1")
    await entered.promise
    const second = store.hydrateBody("u1")
    fake.reconnect()
    const recovery = store.refresh()
    try {
      assert.equal(fake.windowCalls, 2, "recovery must start before the image body returns")
      await recovery
      assert.deepEqual(store.view.bodies, {})
      response.resolve(body)
      await Promise.all([first, second])
      assert.deepEqual(requested, ["userMessage:u1"])
      assert.deepEqual(store.view.bodies["u1"], body)
      await store.hydrateBody("u1")
      assert.deepEqual(requested, ["userMessage:u1"])
    } finally {
      response.resolve(body)
      await Promise.all([first, second, recovery])
      store.dispose()
    }
  })
  test("keeps the fetched images of a queued message that the agent takes up", async () => {
    const queued = { kind: "userMessage" as const, id: "u1", content: "[Image #1]", timestamp: 0, pending: true, injected: false, imageCount: 1 }
    const body = { blockId: "userMessage:u1", images: [{ mediaType: "image/png", data: "aGk=" }] }
    const fake = fakeConnection({ windows: [{ blocks: [queued], startBlockIndex: 0, totalBlocks: 1 }], body: async () => body })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await settle()
      await store.hydrateBody("u1")
      const taken = { ...queued, pending: false }
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 0, taken) })
      assert.deepEqual(store.view.blocks, [taken])
      assert.deepEqual(store.view.bodies["u1"], body)
    } finally { store.dispose() }
  })
  test("drops the fetched body of a call whose images arrive after it", async () => {
    const block = { kind: "tool" as const, id: "code-1#1", name: "capture", action: "shell_exec" as const, presentation: { name: "Capture", detail: "" }, content: "page text", status: "completed" as const, timestamp: 0 }
    const fake = fakeConnection({ windows: [{ blocks: [block], startBlockIndex: 0, totalBlocks: 1 }], body: async (id) => ({ blockId: id, content: "page text" }) })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await settle()
      await store.hydrateBody(block.id)
      assert.ok(store.view.bodies[block.id])
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 0, { ...block, imageCount: 1 }) })
      assert.equal(store.view.bodies[block.id], undefined)
    } finally { store.dispose() }
  })

  test("a first read that failed keeps its failure while the transcript is read again", async () => {
    const answer = Promise.withResolvers<WindowSpec>()
    const fake = fakeConnection({ windowFailures: [new Error("runtime busy")], windows: [answer.promise] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryMaxAttempts: 1 })
    const seen: string[] = []
    store.onChange(() => seen.push(store.status))
    try {
      await settle()
      assert.equal(store.status, "recovery-failed")
      const reread = store.refresh()
      await settle()
      assert.equal(store.status, "recovery-failed")
      assert.ok(store.unavailable)
      answer.resolve({ blocks: [], startBlockIndex: 0, totalBlocks: 0 })
      await reread
      assert.equal(store.status, "ready")
      assert.ok(!seen.includes("loading"), "the reason stays until an answer replaces it")
    } finally { store.dispose() }
  })

  test("refreshes a missing image row without caching a missing body", async () => {
    const old = { kind: "userMessage" as const, id: "temporary", content: "[Image #1]", timestamp: 0, pending: false, injected: false, imageCount: 1 }
    const current = { ...old, id: "committed" }
    const body = { blockId: "userMessage:committed", images: [{ mediaType: "image/png", data: "aGk=" }] }
    const requested: string[] = []
    const diagnostics: string[] = []
    const fake = fakeConnection({ windows: [
      { blocks: [old], startBlockIndex: 0, totalBlocks: 1 },
      { blocks: [current], startBlockIndex: 0, totalBlocks: 1 },
    ], body: async (id) => {
      requested.push(id)
      return id === "userMessage:temporary" ? { blockId: id, missing: true as const } : body
    } })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, onDiagnostic: (message) => diagnostics.push(message) })
    try {
      await settle()
      await store.hydrateBody(old.id)
      assert.deepEqual(store.view.blocks, [current])
      assert.deepEqual(store.view.bodies, {})
      await store.hydrateBody(current.id)
      assert.deepEqual(store.view.bodies[current.id], body)
      assert.deepEqual(requested, ["userMessage:temporary", "userMessage:committed"])
      assert.deepEqual(diagnostics, [])
    } finally { store.dispose() }
  })

  describe("a body read that fails", () => {
    const owner = { ...toolBlock("completed"), contentOmittedLines: 30 }
    const body = { blockId: blockIdentity(owner), content: "full output" }
    async function opened(failures: unknown[], maxResidentBlocks?: number) {
      let reads = 0
      const diagnostics: string[] = []
      const fake = fakeConnection({ windows: [{ blocks: [owner], startBlockIndex: 0, totalBlocks: 1 }], body: async () => {
        reads += 1
        if (failures.length > 0) throw failures.shift()
        return body
      } })
      const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, maxResidentBlocks, onDiagnostic: (message) => diagnostics.push(message) })
      await settle()
      const hydration = store.hydrateBody(owner.id)
      await settle()
      return { fake, store, hydration, diagnostics, get reads() { return reads }, get failing() { return backgroundReads(fake.connection).failing } }
    }

    test("reads again after each backoff until the body arrives, with one record for the episode", async () => {
      jest.useFakeTimers()
      const row = await opened([new Error("runtime busy"), new Error("runtime busy")])
      try {
        assert.equal(row.reads, 1)
        jest.advanceTimersByTime(250)
        await settle()
        assert.equal(row.reads, 2)
        assert.equal(row.failing, true)
        jest.advanceTimersByTime(500)
        await row.hydration
        assert.equal(row.reads, 3)
        assert.deepEqual(row.store.view.bodies[owner.id], body)
        assert.deepEqual(row.diagnostics, ["block body read failed"])
        assert.equal(row.failing, false)
        assert.equal(jest.getTimerCount(), 0)
      } finally { row.store.dispose(); jest.useRealTimers() }
    })

    test("reads again on the next lane when its lane took it down, and records no failure", async () => {
      const row = await opened([new RuntimeLaneLost(new Error("the lane the call ran on ended"))])
      try {
        assert.equal(row.reads, 1)
        row.fake.reconnect()
        await settle()
        assert.equal(row.reads, 2)
        assert.deepEqual(row.store.view.bodies[owner.id], body)
        assert.deepEqual(row.diagnostics, [])
        assert.equal(row.failing, false)
      } finally { row.store.dispose() }
    })

    test("reads at once when the row asks again during the backoff", async () => {
      jest.useFakeTimers()
      const row = await opened([new Error("runtime busy")])
      try {
        await row.store.hydrateBody(owner.id)
        await row.hydration
        assert.equal(row.reads, 2)
        assert.deepEqual(row.store.view.bodies[owner.id], body)
        assert.equal(jest.getTimerCount(), 0)
      } finally { row.store.dispose(); jest.useRealTimers() }
    })

    for (const end of ["disposed", "changed", "evicted"] as const) {
      test(`stops reading and releases its timer and failure notice when its owner is ${end}`, async () => {
        jest.useFakeTimers()
        const row = await opened([new Error("runtime busy")], 1)
        try {
          assert.equal(row.failing, true)
          if (end === "disposed") row.store.dispose()
          else row.fake.emit({ type: "patch", patch: deltaPatch(101, 100, end === "evicted" ? 1 : 0, end === "evicted" ? textBlock("next") : { ...owner, content: "changed" }) })
          await row.hydration
          assert.equal(row.failing, false)
          assert.equal(jest.getTimerCount(), 0)
          assert.equal(row.reads, 1)
          assert.deepEqual(row.store.view.bodies, {})
        } finally { row.store.dispose(); jest.useRealTimers() }
      })
    }
  })

  test("global recovery keeps old content and does not duplicate delayed text already in the snapshot", async () => {
    const fake = fakeConnection({ windows: [
      { blocks: [textBlock("a", "a")], startBlockIndex: 0, totalBlocks: 1 },
      { blocks: [textBlock("a", "abc")], startBlockIndex: 0, totalBlocks: 1, snapshotPosition: 101 },
    ] })
    const gate = Promise.withResolvers<void>()
    const captured = Promise.withResolvers<void>()
    const query = fake.connection.query
    fake.connection.query = async (request) => {
      const result = await query(request)
      if (fake.windowCalls === 2) { captured.resolve(); await gate.promise }
      return result
    }
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()
    fake.emit({ type: "patch", patch: { cursor: { scope: "workspace", domain: "runtime" }, position: 101, prevPosition: 0, payload: { kind: "runtime.invalidate", reason: "overflow" } } })
    await captured.promise
    assert.deepEqual(store.view.blocks, [textBlock("a", "a")])
    for (const [position, contentOffset, text] of [[102, 1, "b"], [103, 2, "c"]] as const) {
      fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position, prevPosition: position - 1, payload: { kind: "output.delta", delta: { visibleMessageCount: 1, blocks: [{ kind: "append-content", index: 0, blockId: "text:a", contentOffset, text }] } } } })
    }
    gate.resolve()
    await settle()
    assert.deepEqual(store.view.blocks, [textBlock("a", "abc")])
    fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: 104, prevPosition: 103, payload: { kind: "output.delta", delta: { visibleMessageCount: 1, blocks: [{ kind: "append-content", index: 0, blockId: "text:a", contentOffset: 3, text: "d" }] } } } })
    assert.deepEqual(store.view.blocks, [textBlock("a", "abcd")])
    store.dispose()
  })

  test("installs authoritative replacement blocks and hydrated bodies", async () => {
    const resident = { ...toolBlock("completed"), mutation: { version: 1 as const, files: [], omissions: [] } }
    const incoming = { ...toolBlock("completed", "authoritative"), presentation: { name: "Updated", detail: "authoritative" } }
    const body = { blockId: "tool:call-1", content: "full body" }
    const entered = Promise.withResolvers<void>()
    const response = Promise.withResolvers<typeof body>()
    const diagnostics: string[] = []
    let reads = 0
    const fake = fakeConnection({ windows: [
      { blocks: [resident], startBlockIndex: 0, totalBlocks: 1 },
      { blocks: [incoming], startBlockIndex: 0, totalBlocks: 1 },
    ], body: async () => {
      if (++reads !== 2) return body
      entered.resolve()
      return response.promise
    } })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, onDiagnostic: (message) => diagnostics.push(message) })
    await settle()
    await store.hydrateBody("call-1")
    assert.deepEqual(store.view.bodies["call-1"], body)
    await store.jumpToLatest()
    assert.deepEqual(store.view.blocks, [incoming])
    const hydration = store.hydrateBody("call-1")
    await entered.promise
    const latest = { ...incoming, content: "latest" }
    fake.emit({ type: "patch", patch: deltaPatch(101, 100, 0, latest) })
    response.reject(new Error("the requested owner was replaced"))
    try {
      await hydration
      assert.deepEqual(diagnostics, [])
      assert.equal(store.view.bodies["call-1"], undefined)
      await store.hydrateBody("call-1")
      assert.deepEqual(store.view.bodies["call-1"], body)
    } finally {
      response.resolve(body)
      await hydration
      store.dispose()
    }
  })

  test("reconciles hydrated prefixes with live group children and proposal updates", async () => {
    const prefix = { ...toolBlock("completed"), id: "prefix" }
    const pending = toolBlock("streaming")
    const completed = toolBlock("completed", "done")
    const added = { ...toolBlock("streaming"), id: "added" }
    const group: Extract<FrontendOutputBlock, { kind: "agentGroup" }> = { kind: "agentGroup", containerKind: "subagent", id: "g", toolUseId: "g", description: "Test agent", children: [pending], totalToolCount: 2, status: "active", timestamp: 0, label: "Agent" }
    let resolve!: (batch: HydratedOutputGroupChildrenBatch) => void
    const fake = fakeConnection({ windows: [{ blocks: [group], startBlockIndex: 0, totalBlocks: 1 }], group: () => new Promise((done) => { resolve = done }) })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()
    const hydration = store.hydrateGroup("g")
    await settle()
    fake.emit({ type: "patch", patch: deltaPatch(101, 100, 0, { ...group, children: [completed, added], totalToolCount: 3 }) })
    resolve({ groups: [{ groupBlockId: blockIdentity(group), children: [prefix, pending], totalChildren: 2, contentBytes: 0 }], contentBytes: 0 })
    await hydration
    assert.deepEqual(store.view.groups["g"], { children: [prefix, completed, added], total: 3 })
    const proposal = { proposedDiff: { files: [], unavailable: "malformed" as const } }
    fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: 102, prevPosition: 101, payload: { kind: "output.delta", delta: {
      visibleMessageCount: 0,
      blocks: [{ kind: "upsert", index: 0, blockId: blockIdentity(group), block: { ...group, children: [{ ...added, status: "completed" }], totalToolCount: 3 } }],
      streamingToolTextOps: [{ kind: "set", toolUseId: "added", entry: proposal }],
    } } } })
    assert.deepEqual(store.view.groups["g"]?.children.map((child) => [child.id, child.status]), [["prefix", "completed"], ["call-1", "completed"], ["added", "completed"]])
    assert.deepEqual(store.view.streamingToolText.added, proposal)
    store.dispose()
  })
  test("keeps ordered tail inserts incremental and repaves when a later insert displaces one", async () => {
    const fake = fakeConnection({ windows: [{ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()
    const changes: Parameters<Parameters<typeof store.onChange>[0]>[0][] = []
    store.onChange((change) => { changes.push(change) })

    fake.emit({ type: "patch", patch: {
      cursor: outputCursor(SESSION), position: 101, prevPosition: 100,
      payload: { kind: "output.delta", delta: { visibleMessageCount: 3, blocks: [
        { kind: "insert", index: 1, blockId: "text:b", block: textBlock("b") },
        { kind: "insert", index: 2, blockId: "text:c", block: textBlock("c") },
      ] } },
    } })
    const appended = changes.at(-1)
    assert.equal(appended?.kind, "deltas")
    if (appended?.kind !== "deltas") throw new Error("expected delta change")
    assert.equal(appended.structural, false)
    assert.deepEqual(appended.replaced.map(({ localIndex }) => localIndex), [1, 2])

    fake.emit({ type: "patch", patch: {
      cursor: outputCursor(SESSION), position: 102, prevPosition: 101,
      payload: { kind: "output.delta", delta: { visibleMessageCount: 5, blocks: [
        { kind: "insert", index: 3, blockId: "text:d", block: textBlock("d") },
        { kind: "insert", index: 3, blockId: "text:e", block: textBlock("e") },
      ] } },
    } })
    const displaced = changes.at(-1)
    assert.equal(displaced?.kind, "deltas")
    if (displaced?.kind !== "deltas") throw new Error("expected delta change")
    assert.equal(displaced.structural, true)
    assert.deepEqual(store.view.blocks.map((block) => "id" in block ? block.id : ""), ["a", "b", "c", "e", "d"])
    store.dispose()
  })
  test("keeps insert redelivery incremental without growing the total", async () => {
    const fake = fakeConnection({ windows: [{ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()
    const changes: Parameters<Parameters<typeof store.onChange>[0]>[0][] = []
    store.onChange((change) => { changes.push(change) })

    fake.emit({ type: "patch", patch: deltaPatch(101, 100, 0, textBlock("a", "refreshed")) })

    const change = changes.at(-1)
    assert.equal(change?.kind, "deltas")
    if (change?.kind !== "deltas") throw new Error("expected delta change")
    assert.equal(change.structural, false)
    assert.equal(change.replaced[0]?.prior?.kind, "text")
    assert.equal(store.view.totalBlocks, 1)
    assert.deepEqual(store.view.blocks, [textBlock("a", "refreshed")])
    store.dispose()
  })
  test("keeps truncation and resident head drops structural", async () => {
    const fake = fakeConnection({ windows: [{ blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 0, totalBlocks: 2 }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, maxResidentBlocks: 2 })
    await settle()
    const changes: Parameters<Parameters<typeof store.onChange>[0]>[0][] = []
    store.onChange((change) => { changes.push(change) })

    fake.emit({ type: "patch", patch: deltaPatch(101, 100, 2, textBlock("c")) })
    const dropped = changes.at(-1)
    assert.equal(dropped?.kind, "deltas")
    if (dropped?.kind !== "deltas") throw new Error("expected delta change")
    assert.equal(dropped.structural, true)
    assert.equal(store.view.startBlockIndex, 1)
    assert.deepEqual(store.view.blocks, [textBlock("b"), textBlock("c")])

    fake.emit({ type: "patch", patch: {
      cursor: outputCursor(SESSION), position: 102, prevPosition: 101,
      payload: { kind: "output.delta", delta: { visibleMessageCount: 1, truncateTo: 1, blocks: [] } },
    } })
    const truncated = changes.at(-1)
    assert.equal(truncated?.kind, "deltas")
    if (truncated?.kind !== "deltas") throw new Error("expected delta change")
    assert.equal(truncated.structural, true)
    store.dispose()
  })

  test("publishes a live insert and its position once, preserving unchanged groups", async () => {
    const fake = fakeConnection({ windows: [{ blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()

    assert.equal(store.view.appliedOutputPosition, 100)
    const groups = store.view.groups
    fake.emit({ type: "patch", patch: deltaPatch(100, 99, 1, textBlock("stale")) })
    assert.deepEqual(store.view.blocks, [textBlock("a")])
    const publications: Array<{ ids: string[]; position: number | null }> = []
    store.onChange(() => publications.push({
      ids: store.view.blocks.map((block) => ("id" in block ? block.id : "")),
      position: store.view.appliedOutputPosition,
    }))
    fake.emit({ type: "patch", patch: deltaPatch(101, 100, 1, textBlock("b")) })
    assert.deepEqual(store.view.blocks.map((b) => ("id" in b ? b.id : "")), ["a", "b"])
    assert.equal(store.view.totalBlocks, 2)
    assert.equal(store.view.appliedOutputPosition, 101)
    assert.deepEqual(publications, [{ ids: ["a", "b"], position: 101 }], "bytes and their covered position publish together")
    assert.equal(store.view.groups, groups)
    store.dispose()
    fake.emit({ type: "patch", patch: deltaPatch(102, 101, 2, textBlock("c")) })
    assert.equal(store.view.blocks.length, 2)
  })

  for (const detached of [false, true]) test(`keeps one tool row through incremental output, settlement, echo, and reload (${detached ? "detached" : "following"})`, async () => {
    const pending = toolBlock("streaming")
    const completed = toolBlock("completed", "settled output")
    const fake = fakeConnection({
      windows: [
        {
          blocks: [pending],
          startBlockIndex: 0,
          totalBlocks: 1,
          streamingToolText: { "call-1": { content: "first chunk", filetype: "text" } },
        },
        { blocks: [completed], startBlockIndex: 0, totalBlocks: detached ? 2 : 1, hasAfter: detached, snapshotPosition: 104,
          membership: [{ blockId: "tool:call-1", index: 0 }] },
      ],
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, maxResidentBlocks: 1,
      reader: () => ({ following: !detached, blockIds: ["tool:call-1"] }) })
    await settle()
    if (detached) fake.emit({ type: "patch", patch: deltaPatch(101, 100, 1, textBlock("unseen")) })
    const position = detached ? 102 : 101

    const identity = blockIdentity(firstBlock(store.view.blocks))
    const messageCount = store.view.visibleMessageCount
    assert.equal(identity, "tool:call-1")
    assert.equal(store.view.streamingToolText["call-1"]?.content, "first chunk")

    fake.emit({
      type: "patch",
      patch: {
        cursor: outputCursor(SESSION),
        position,
        prevPosition: position - 1,
        payload: {
          kind: "output.delta",
          delta: { blocks: [], streamingToolTextOps: [{ kind: "edit", toolUseId: "call-1", edits: [{ kind: "append", path: ["content"], offset: 11, text: "\nsecond chunk" }] }] },
        },
      },
    })
    assert.equal(store.view.blocks.length, 1)
    assert.equal(blockIdentity(firstBlock(store.view.blocks)), identity)
    assert.equal(store.view.streamingToolText["call-1"]?.content, "first chunk\nsecond chunk")
    assert.equal(store.view.visibleMessageCount, messageCount)

    fake.emit({
      type: "patch",
      patch: {
        cursor: outputCursor(SESSION),
        position: position + 1,
        prevPosition: position,
        payload: { kind: "output.delta", delta: { visibleMessageCount: 0, blocks: [{ kind: "upsert", index: 0, blockId: "tool:call-1", block: completed }], streamingToolTextOps: [{ kind: "remove", toolUseId: "call-1" }] } },
      },
    })
    assert.deepEqual(store.view.blocks, [completed])
    assert.equal(blockIdentity(firstBlock(store.view.blocks)), identity)
    assert.deepEqual(store.view.streamingToolText, {})
    assert.equal(fake.windowCalls, 1, "ordinary output deltas need no client reconciliation read")

    fake.emit({ type: "patch", patch: deltaPatch(position + 2, position + 1, 0, completed) })
    assert.deepEqual(store.view.blocks, [completed])
    assert.equal(store.view.blocks.length, 1, "the echoed insert refreshes its stable row instead of duplicating it")
    assert.equal(fake.windowCalls, 1)

    fake.reconnect()
    await settle()
    assert.deepEqual(store.view.blocks, [completed])
    assert.equal(blockIdentity(firstBlock(store.view.blocks)), identity)
    assert.equal(fake.windowCalls, 2, "reload reads the authoritative destination once")
    store.dispose()
  })

  test("installs the authoritative reconnect status and proposal", async () => {
    const mutationEvidence = await (await import("../../../../../../src/infra/substrate/file-mutations/mutation-evidence.js")).buildMutationEvidence([], async () => {})
    const canonical: FrontendToolEntry = {
      kind: "tool", id: "write-1", name: "write", action: "file_write", presentation: { name: "Write", detail: "a.ts" },
      status: "completed", timestamp: 1, fileChangeKind: "create", mutationEvidence,
    }
    const proposal: FrontendToolEntry = {
      kind: "tool", id: "write-1", name: "write", action: "file_write", presentation: { name: "Write", detail: "a.ts" },
      status: "interrupted", timestamp: 1, fileChangeKind: "create",
      proposedDiff: { files: [{ id: "file", path: "a.ts", action: "add", hunks: [] }] },
    }
    const fake = fakeConnection({
      windows: [
        { blocks: [canonical], startBlockIndex: 0, totalBlocks: 1 },
        { blocks: [proposal], startBlockIndex: 0, totalBlocks: 1, snapshotPosition: 200 },
      ],
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()

    fake.reconnect()
    await settle()

    assert.deepEqual(store.view.blocks, [proposal])
    store.dispose()
  })

  test("pages back by durable identity to the start without changing the live total", async () => {
    const fake = fakeConnection({
      windows: [{ blocks: [textBlock("c")], startBlockIndex: 2, totalBlocks: 3, hasBefore: true }],
      ranges: [{ blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 0, hasBefore: false }],
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()
    assert.equal(store.view.hasBefore, true)

    assert.equal(await store.loadOlder(), true)
    assert.deepEqual(store.view.blocks.map((b) => ("id" in b ? b.id : "")), ["a", "b", "c"])
    assert.equal(store.view.startBlockIndex, 0)
    assert.equal(store.view.hasBefore, false)
    assert.equal(store.view.totalBlocks, 3)
    assert.equal(await store.loadOlder(), false)
    assert.deepEqual(fake.anchors, ["text:c"])
    fake.emit({ type: "patch", patch: deltaPatch(101, 100, 3, textBlock("d")) })
    assert.equal(store.view.totalBlocks, 4)
    assert.deepEqual(store.view.blocks.at(-1), textBlock("d"))
    store.dispose()
  })

  test("reports a transcript it could not read, after its bounded retries, instead of rendering an empty one", async () => {
    const fake = fakeConnection({})
    let reads = 0
    // A window the client cannot decode: its diagnostic names the block, never its content.
    fake.connection.query = async () => {
      reads += 1
      Schema.decodeUnknownSync(Schema.Struct({ kind: Schema.Literal("text") }))({ kind: "workflowRoster", said: "model-written" })
      throw new Error("the window decoded")
    }
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, recoveryBackoff: { baseMs: 0, maxMs: 0, factor: 1 }, recoveryMaxAttempts: 3 })
    // The retries wait on zero-length timers, which settle behind the immediate queue.
    for (let turn = 0; turn < 10 && store.status !== "recovery-failed"; turn += 1) await new Promise((resolve) => { setTimeout(resolve, 5) })
    assert.equal(store.status, "recovery-failed")
    assert.equal(store.unavailable?.message, "Could not read this session's transcript.")
    assert.equal(store.unavailable?.diagnostic, 'Expected "text"\n  at ["kind"]')
    assert.equal(reads, 3)
    store.dispose()
  })

  // A client keeps a store resident across opens, so an open is the one
  // moment that reads a transcript the store could not show again.
  for (const { first, reads } of [
    { first: { blocks: [textBlock("a")], startBlockIndex: 0, totalBlocks: 1 }, reads: 1 },
    { first: { blocks: [], startBlockIndex: 0, totalBlocks: 0 }, reads: 1 },
    { first: { blocks: [], startBlockIndex: 0, totalBlocks: 2 }, reads: 2 },
    { first: { blocks: [], startBlockIndex: 0, totalBlocks: 0, visibleMessageCount: 1 }, reads: 2 },
    { first: { blocks: [], startBlockIndex: 0, totalBlocks: 0, unavailable: { title: "Unavailable", message: "Unavailable", diagnostic: "Unavailable" } }, reads: 2 },
  ]) test(`an open after a read of ${first.blocks.length} blocks, ${first.totalBlocks} total, ${first.visibleMessageCount ?? first.totalBlocks} messages, ${first.unavailable ? "unavailable" : "ok"} reads ${reads - 1} more`, async () => {
    const fake = fakeConnection({ windows: [first, { blocks: [textBlock("a"), textBlock("b")], startBlockIndex: 0, totalBlocks: 2 }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await settle()
      const shown = store.view.blocks
      await store.open()
      assert.equal(fake.windowCalls, reads)
      assert.equal(store.status, "ready")
      if (reads === 1) assert.equal(store.view.blocks, shown)
      else assert.deepEqual(store.view.blocks, [textBlock("a"), textBlock("b")])
    } finally { store.dispose() }
  })
})
