import assert from "node:assert/strict"
import { describe, test } from "node:test"

import type { FrontendOutputBlock } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../../../src/protocol/transcript/block-identity.js"
import { outputCursor, type OutputDelta } from "../../../../../../src/protocol/transcript/output-protocol-types.js"
import type { HydratedOutputBlockBody } from "../../../../../../src/protocol/transcript/transcript-protocol-types.js"
import { createTranscriptStore } from "../../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { mutationEvidenceFixture } from "../../../../../fixtures/mutation-evidence-fixture.js"
import { brokenReadingRule, type DrivenReading, type ReadingRuntime, type Scope } from "../../../../../helpers/reading-orders.js"
import { SESSION, toolBlock, fakeConnection, settle, type WindowSpec } from "./_transcript-store-fixtures.js"

describe("a tool body on screen stays until the text that replaces it is read", () => {
  const id = "call-1"
  const running = { ...toolBlock("completed"), status: "pending" as const }
  const settled = { ...toolBlock("completed"), contentOmittedLines: 40 }
  const message = { ...toolBlock("completed"), name: "message_session", invocationBodyOmittedBytes: 21 }
  const upsert = (block: FrontendOutputBlock) => ({ visibleMessageCount: 1, blocks: [{ kind: "upsert" as const, index: 0, blockId: blockIdentity(block), block }] })
  async function opened(first: WindowSpec, next: WindowSpec = first) {
    const answers: PromiseWithResolvers<HydratedOutputBlockBody>[] = []
    const fake = fakeConnection({ windows: [first, next], body: () => {
      const answer = Promise.withResolvers<HydratedOutputBlockBody>()
      answers.push(answer)
      return answer.promise
    } })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()
    let position = 100
    return { fake, store, answers, body: () => store.view.bodies[id], deliver: (delta: OutputDelta) => {
      position += 1
      fake.emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position, prevPosition: position - 1, payload: { kind: "output.delta", delta } } })
    } }
  }

  /** Two opened rows whose command settled over the inline size, so live text stands in for the output. A choice is a row. */
  function openedRows({ client, emit, read }: ReadingRuntime): DrivenReading {
    const live = (["A", "B"] as const).map((scope) => ({ ...running, id: scope }))
    const window = { blocks: live, startBlockIndex: 0, totalBlocks: 2, snapshotPosition: 100, streamingToolText: { A: { content: "A 0" }, B: { content: "B 0" } } }
    const settledRows = live.map((block) => ({ ...block, status: "completed" as const, contentOmittedLines: 40 }))
    const { connection } = fakeConnection({
      windows: [window, { blocks: settledRows, startBlockIndex: 0, totalBlocks: 2, snapshotPosition: 101 }],
      body: (blockId) => read(blockId === "tool:A" ? "A" : "B", ({ text }) => ({ blockId, content: text })),
    })
    const store = createTranscriptStore({ connection: { ...connection, ...client }, sessionId: SESSION })
    let chosen: Scope = "A"
    const open = () => { void store.hydrateBody(chosen) }
    let settledLive = false
    store.onChange(() => {
      if (settledLive) return
      settledLive = true
      queueMicrotask(() => {
        emit({ type: "patch", patch: { cursor: outputCursor(SESSION), position: 101, prevPosition: 100, payload: { kind: "output.delta", delta: {
          visibleMessageCount: 2,
          blocks: settledRows.map((block, index) => ({ kind: "upsert", index, blockId: blockIdentity(block), block })),
          streamingToolTextOps: live.map(({ id: toolUseId }) => ({ kind: "remove", toolUseId })),
        } } } })
        open()
      })
    })
    return {
      choose(scope) { chosen = scope; open() },
      retry: open,
      shown() {
        const held = store.view.bodies[chosen]
        return { content: held && { text: held.content ?? "", current: held.newer === undefined }, failure: held?.newer?.kind === "failed" ? held.newer.cause : undefined }
      },
      dispose: () => store.dispose(),
    }
  }

  test("the output of an opened row keeps the rules of a reading in every short order of events", async () => {
    assert.equal(await brokenReadingRule(openedRows), undefined)
  })

  for (const together of [true, false]) test(`live output of a command that settles over the inline size, with its live text removed ${together ? "in the same" : "in a later"} delta`, async () => {
    const row = await opened({ blocks: [running], startBlockIndex: 0, totalBlocks: 1, streamingToolText: { [id]: { content: "live tail" } } })
    const removed = [{ kind: "remove" as const, toolUseId: id }]
    try {
      row.deliver({ ...upsert(settled), ...(together ? { streamingToolTextOps: removed } : {}) })
      if (!together) row.deliver({ visibleMessageCount: 1, blocks: [], streamingToolTextOps: removed })
      assert.deepEqual(row.store.view.streamingToolText, {})
      assert.deepEqual(row.body(), { blockId: `tool:${id}`, content: "live tail", newer: { kind: "reading" } })
      const read = row.store.hydrateBody(id)
      assert.equal(row.answers.length, 1, "text that stands in must not answer for the result")
      const body = { blockId: `tool:${id}`, content: "the whole result" }
      row.answers[0]!.resolve(body)
      await read
      assert.deepEqual(row.body(), body)
    } finally { row.store.dispose() }
  })

  test("the text of a message whose status changes, also twice before the read answers", async () => {
    const row = await opened({ blocks: [{ ...message, status: "streaming" }], startBlockIndex: 0, totalBlocks: 1 })
    try {
      const invocationBody = { content: "text of the message", filetype: "markdown" }
      const read = row.store.hydrateBody(id)
      row.answers[0]!.resolve({ blockId: `tool:${id}`, invocationBody })
      await read
      for (const status of ["pending", "completed"] as const) {
        row.deliver(upsert({ ...message, status }))
        assert.deepEqual(row.body(), { blockId: `tool:${id}`, invocationBody, newer: { kind: "reading" } })
      }
    } finally { row.store.dispose() }
  })

  for (const totalBlocks of [1, 9]) test(`small inline output that a reread states only as a count, when the read ${totalBlocks === 1 ? "merges" : "replaces the window"}`, async () => {
    const inline = toolBlock("completed", "one\ntwo")
    const reread = { ...toolBlock("completed"), contentOmittedLines: 2 }
    const row = await opened({ blocks: [inline], startBlockIndex: 0, totalBlocks: 1 }, { blocks: [reread], startBlockIndex: totalBlocks - 1, totalBlocks })
    try {
      await row.store.refresh()
      assert.deepEqual(row.store.view.blocks, [reread])
      assert.deepEqual(row.body(), { blockId: `tool:${id}`, content: "one\ntwo", newer: { kind: "reading" } })
    } finally { row.store.dispose() }
  })

  test("the proposal of an edit until its evidence has rows, and nothing once the wire carries the content", async () => {
    const edit = { ...toolBlock("completed"), name: "edit", fileChangeKind: "replace" as const }
    const proposedDiff = { files: [] }
    const mutationEvidence = (await mutationEvidenceFixture([{ path: "src/a.ts", patch: "@@ -1 +1 @@\n-old\n+new\n" }])).evidence
    const row = await opened({ blocks: [{ ...edit, status: "pending", proposedDiff }], startBlockIndex: 0, totalBlocks: 1 })
    try {
      row.deliver(upsert({ ...edit, mutationEvidence }))
      assert.deepEqual(row.body()?.proposedDiff, proposedDiff)
      row.deliver(upsert({ ...edit, content: "done" }))
      assert.equal(row.body(), undefined)
    } finally { row.store.dispose() }
  })

  for (const { outcome, landed } of [
    { outcome: { status: "error", errorMessage: "edit failed" }, landed: false }, { outcome: { status: "interrupted" }, landed: false }, { outcome: { status: "completed" }, landed: false }, { outcome: { status: "error", errorMessage: "edit failed" }, landed: true },
  ] as const) test(`no proposal of an edit that settles as ${outcome.status} with ${landed ? "a landed file" : "only files that were not applied"}`, async () => {
    const edit = { ...toolBlock("completed"), name: "edit", fileChangeKind: "replace" as const }
    const { evidence } = await mutationEvidenceFixture(landed ? [{ path: "src/b.ts", patch: "@@ -1 +1 @@\n-old\n+new\n" }] : [], { notApplied: [{ path: "src/a.ts", reason: "publication was interrupted" }] })
    const row = await opened({ blocks: [{ ...edit, status: "pending", proposedDiff: { files: [] } }], startBlockIndex: 0, totalBlocks: 1 })
    try {
      row.deliver(upsert({ ...edit, ...outcome, mutationEvidence: evidence }))
      assert.equal(row.body(), undefined)
    } finally { row.store.dispose() }
  })
})
