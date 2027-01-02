import { describe, expect, test } from "bun:test"

import type { FrontendOutputBlock } from "../../../../../../src/protocol/runtime/app-service-types.js"
import { questionExplanation } from "../../../../../../src/protocol/client/chat/questions/question-explanation.js"
import { createTranscriptStore } from "../../../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { deltaPatch, fakeConnection, SESSION, settle, textBlock } from "./_transcript-store-fixtures.js"

describe("transcript store: opening around a chat entry", () => {
  const ask = { kind: "question" as const, toolUseId: "ask", timestamp: 2, questions: [{ question: "Which?", choices: [], multiSelect: false }] }
  const pending = { ...ask, timestamp: 3 }

  test("a question opens its exact block and needs at most one older page for its explanation", async () => {
    const explanation = textBlock("reply:0", "Why this choice matters")
    const context = textBlock("reply:1:lead", "One decision is needed")
    const request: FrontendOutputBlock = { kind: "userMessage", id: "u", content: "Go", timestamp: 1, pending: false, injected: false }
    const fake = fakeConnection({
      windows: [
        { blocks: [textBlock("old")], startBlockIndex: 0, totalBlocks: 5, hasAfter: true },
        { blocks: [context, ask], startBlockIndex: 3, totalBlocks: 5, hasBefore: true },
      ],
      ranges: [{ blocks: [request, explanation, context], startBlockIndex: 1, hasBefore: true }],
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    const { signal } = new AbortController()
    try {
      await settle()
      expect(await questionExplanation(store, pending, signal)).toEqual(explanation)
      expect(fake.windowAnchors.at(-1)).toEqual({ kind: "residentSpan", blockIds: ["tool:ask"], candidates: [] })
      expect(questionExplanation(store, pending, signal), "resident text answers synchronously").toEqual(explanation)
      expect(fake.windowCalls).toBe(2)
      expect(fake.anchors).toHaveLength(1)
    } finally { store.dispose() }
  })

  test("a question accepts ordinary reply text but never reaches across thinking to earlier text", async () => {
    const reply = textBlock("reply:0", "A visible reply")
    const thinking: FrontendOutputBlock = { kind: "thinking", id: "thought", content: "private", status: "completed", timestamp: 1 }
    const next = { ...ask, toolUseId: "next" }
    const fake = fakeConnection({ windows: [{ blocks: [reply, ask, textBlock("other"), thinking, next], startBlockIndex: 0, totalBlocks: 5 }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    const { signal } = new AbortController()
    try {
      await settle()
      expect(questionExplanation(store, pending, signal)).toEqual(reply)
      expect(questionExplanation(store, next, signal)).toBeUndefined()
      expect(fake.windowCalls).toBe(1)
      expect(fake.anchors).toEqual([])
    } finally { store.dispose() }
  })

  test("leaving during a question lookup discards the late window before it replaces the reader's place", async () => {
    const controller = new AbortController()
    const fake = fakeConnection({ windows: [
      { blocks: [textBlock("current")], startBlockIndex: 0, totalBlocks: 3, hasAfter: true },
      { blocks: [], startBlockIndex: 0, totalBlocks: 0, unavailable: { title: "Unavailable", message: "Unavailable", diagnostic: "Unavailable" } },
      () => {
        controller.abort()
        return { blocks: [textBlock("reply"), ask], startBlockIndex: 1, totalBlocks: 3, hasBefore: true }
      },
    ] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await settle()
      const view = store.view
      expect(await questionExplanation(store, pending, controller.signal), "unavailable window").toBeUndefined()
      expect(store.view).toBe(view)
      expect(await questionExplanation(store, pending, controller.signal)).toBeUndefined()
      expect(controller.signal.aborted).toBe(true)
      expect(store.view).toBe(view)
    } finally { store.dispose() }
  })

  test("scrolling while the explanation loads cancels the landing, not the shared history page", async () => {
    const controller = new AbortController()
    const page = Promise.withResolvers<{ blocks: FrontendOutputBlock[]; startBlockIndex: number }>()
    const fake = fakeConnection({
      windows: [{ blocks: [ask], startBlockIndex: 1, totalBlocks: 2, hasBefore: true }],
      ranges: [page.promise],
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await settle()
      const landing = questionExplanation(store, pending, controller.signal)
      await settle()
      controller.abort()
      page.resolve({ blocks: [textBlock("reply"), ask], startBlockIndex: 0 })
      expect(await landing).toBeUndefined()
      expect(store.view.blocks[0]).toEqual(textBlock("reply"))
    } finally { store.dispose() }
  })

  test("an exact argument match pages past a resident invocation divider and keeps its own identity", async () => {
    const divider: FrontendOutputBlock = { kind: "divider", id: "e:boundary", label: "/review", timestamp: 1 }
    const message: FrontendOutputBlock = { kind: "userMessage", id: "e", content: "parser", timestamp: 1, pending: false, injected: false }
    const fake = fakeConnection({ windows: [
      { blocks: [textBlock("tail")], startBlockIndex: 2, totalBlocks: 3, hasBefore: true },
      { blocks: [divider], startBlockIndex: 0, totalBlocks: 3, hasAfter: true },
      { blocks: [message, textBlock("tail")], startBlockIndex: 1, totalBlocks: 3, hasBefore: true },
    ], ranges: [{ blocks: [divider, message], startBlockIndex: 0 }] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await settle()
      expect(await store.openAround("e")).toBe("divider:e:boundary")
      expect(await store.openAround("userMessage:e", "block")).toBe("userMessage:e")
      expect(fake.windowAnchors.at(-1)).toEqual({ kind: "residentSpan", blockIds: ["userMessage:e"], candidates: [] })
      await store.loadOlder()
      expect(store.view.blocks).toEqual([divider, message, textBlock("tail")])
      expect(await store.openAround("userMessage:e", "block")).toBe("userMessage:e")
      expect(fake.windowCalls).toBe(3)
    } finally { store.dispose() }
  })

  // A message from another session takes its delivery key as its entry id,
  // and that key holds colons of its own.
  test("opens history at a sender message, locates resident entries without reading and follows live output after paging back", async () => {
    const message: FrontendOutputBlock = { kind: "userMessage", id: "msg:sender:call_1", content: "Which file?", timestamp: 1, pending: false, injected: false, from: { sessionId: "sender", name: "Sender", relation: "child" } }
    const middle = [textBlock("e3:0", "three"), message, textBlock("e5", "five")]
    const tail = { blocks: [textBlock("e8"), textBlock("e9")], startBlockIndex: 8, totalBlocks: 10, hasBefore: true, snapshotPosition: 100 }
    const fake = fakeConnection({
      windows: [tail, { blocks: middle, startBlockIndex: 3, totalBlocks: 10, hasBefore: true, hasAfter: true }, tail],
      ranges: [{ blocks: [textBlock("e5", "five"), textBlock("e6"), textBlock("e7"), ...tail.blocks], startBlockIndex: 5, hasBefore: true, hasAfter: false }],
    })
    const diagnostics: string[] = []
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION, onDiagnostic: (diagnostic) => diagnostics.push(diagnostic) })
    try {
      await settle()
      expect(store.view.atTail).toBe(true)
      expect(await store.openAround("msg:sender:call_1")).toBe("userMessage:msg:sender:call_1")
      expect(store.view.blocks.map((block) => "id" in block ? block.id : "")).toEqual(["e3:0", "msg:sender:call_1", "e5"])
      expect(store.view.startBlockIndex).toBe(3)
      expect(store.view.atTail).toBe(false)
      expect(store.view.hasNewer).toBe(true)
      expect(store.status).toBe("ready")

      // A landing on a block the window already holds answers without a read
      // and keeps the window the view measured.
      const reads = fake.calls.filter((call) => call === "read outputWindow").length
      const window = store.view
      const generation = store.windowGeneration
      expect(await store.openAround("e3")).toBe("text:e3:0")
      expect(await store.openAround("e5")).toBe("text:e5")
      expect(fake.calls.filter((call) => call === "read outputWindow")).toHaveLength(reads)
      expect(store.view).toBe(window)
      expect(store.windowGeneration).toBe(generation)

      await store.loadNewer()
      await settle()
      fake.emit({ type: "patch", patch: deltaPatch(101, 100, 10, textBlock("e10")) })
      expect(store.view.atTail, "the reader who paged down to the end follows the live end again").toBe(true)
      expect(store.view.hasNewer).toBe(false)
      expect(store.view.blocks.map((block) => "id" in block ? block.id : "")).toEqual(["e3:0", "msg:sender:call_1", "e5", "e6", "e7", "e8", "e9", "e10"])
      expect(diagnostics.filter((diagnostic) => diagnostic.includes("live end")), "each crossing is recorded once").toEqual([
        "transcript window detached from the live end",
        "transcript window rejoined the live end",
      ])
    } finally {
      store.dispose()
    }
  })

  // Thinking has no row while Show thinking is off, so a landing on it would never end.
  test("a message that starts with thinking opens at its text, also when the window ends between the two", async () => {
    const thinking = (id: string): FrontendOutputBlock => ({ kind: "thinking", id, content: "private", status: "completed", timestamp: 1 })
    const fake = fakeConnection({ windows: [
      { blocks: [textBlock("e4")], startBlockIndex: 5, totalBlocks: 6, hasBefore: true },
      { blocks: [thinking("e1:0"), textBlock("e1:1"), thinking("e2:0")], startBlockIndex: 0, totalBlocks: 6, hasAfter: true },
      { blocks: [thinking("e2:0"), textBlock("e2:1"), textBlock("e3")], startBlockIndex: 2, totalBlocks: 6, hasBefore: true, hasAfter: true },
    ] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      await settle()
      expect(await store.openAround("e1")).toBe("text:e1:1")
      expect(await store.openAround("e1:0"), "Find names a shown thought by its own id").toBe("thinking:e1:0")
      expect(fake.windowCalls).toBe(2)
      expect(await store.openAround("e2")).toBe("text:e2:1")
      expect(fake.windowAnchors.at(-1)).toEqual({ kind: "around", entryId: "e2" })
    } finally { store.dispose() }
  })

  test("an entry the runtime cannot place lands on the tail and names nothing", async () => {
    const fake = fakeConnection({ windows: [
      { blocks: [textBlock("e8"), textBlock("e9")], startBlockIndex: 8, totalBlocks: 10, hasBefore: true },
    ] })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    try {
      const found = await store.openAround("gone")
      expect(found).toBeUndefined()
      expect(store.view.atTail).toBe(true)
      expect(store.view.blocks.length).toBe(2)
    } finally {
      store.dispose()
    }
  })
})

describe("transcript store: paging from history back to the live end", () => {
  for (const { refusal, page } of [
    { refusal: "disagrees with the window", page: { blocks: [textBlock("x6"), textBlock("x7")], startBlockIndex: 6, hasBefore: true } },
    { refusal: "holds no later blocks", page: { blocks: [textBlock("e6")], startBlockIndex: 6, hasBefore: true, hasAfter: false } },
  ]) test(`a newer page that ${refusal} rejoins the live end instead of leaving the window behind it`, async () => {
    const tail = { blocks: [textBlock("e8"), textBlock("e9")], startBlockIndex: 8, totalBlocks: 10, hasBefore: true, snapshotPosition: 100 }
    const fake = fakeConnection({
      windows: [tail, { blocks: [textBlock("e5"), textBlock("e6")], startBlockIndex: 5, totalBlocks: 10, hasBefore: true, hasAfter: true }, tail],
      ranges: [page],
    })
    const store = createTranscriptStore({ connection: fake.connection, sessionId: SESSION })
    await settle()
    await store.openAround("e5")

    expect(await store.loadNewer(), "the page itself extends nothing").toBe(false)
    await settle()
    fake.emit({ type: "patch", patch: deltaPatch(101, 100, 10, textBlock("e10")) })

    expect(store.view.atTail).toBe(true)
    expect(store.view.blocks.map((block) => "id" in block ? block.id : "")).toEqual(["e8", "e9", "e10"])
    store.dispose()
  })
})
