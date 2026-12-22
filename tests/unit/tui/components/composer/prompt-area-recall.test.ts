import { describe, expect, it } from "bun:test"
import { createSignal } from "solid-js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import type { ChatInput, ChatInputLike } from "../../../../../src/infra/substrate/events/chat-input.js"
import type { QueuedRecall } from "../../../../../src/protocol/client/chat/chat-submissions.js"
import { createHistory, mountPrompt, typeAsHuman } from "./prompt-area-fixture.js"

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

describe("Composer vertical movement and recall", () => {
  it.each([
    ["a newline", "abc\ndefgh", 2, 6],
    ["the last line", "abc\ndefgh", 6, 9],
    ["a wrapped line", `${"a".repeat(65)} ${"b".repeat(30)}`, 2, 68],
    ["the last wrapped row", `${"a".repeat(65)} ${"b".repeat(30)}`, 68, 96],
  ])("moves Down one row or to the end on %s", async (_, text, caret, offset) => {
    const draftCache = createDraftCache()
    draftCache.set("chat-1", { text, caret, pastes: [], attachments: [] })
    const result = await mountPrompt({ draftCache, foregroundId: () => "chat-1" })
    try {
      await result.renderOnce()
      result.mockInput.pressArrow("down")
      result.mockInput.pressKey("x")
      result.mockInput.pressArrow("right")
      await result.renderOnce()
      expect(draftCache.get("chat-1").text).toBe(`${text.slice(0, offset)}x${text.slice(offset)}`)
    } finally { result.renderer.destroy() }
  })

  it.each([
    ["spaces", "   ", 0, 1],
    ["a wrapped line", `${"a".repeat(65)} ${"b".repeat(30)}`, 30, 1],
    ["a shorter preceding line", "abc\ndefgh", 3, 1],
    ["the top row", "abc\nde", 0, 2],
  ])("keeps Up in the draft on %s", async (_, text, offset, presses) => {
    const draftCache = createDraftCache()
    const result = await mountPrompt({
      draftCache,
      foregroundId: () => "chat-1",
      history: createHistory(["earlier history entry"]),
    })
    try {
      await result.renderOnce()
      await result.mockInput.pasteBracketedText(text)
      await result.renderOnce()
      for (let i = 0; i < presses; i++) result.mockInput.pressArrow("up")
      await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("earlier history entry")
      result.mockInput.pressKey("x")
      result.mockInput.pressArrow("right")
      await result.renderOnce()
      expect(draftCache.get("chat-1").text).toBe(`${text.slice(0, offset)}x${text.slice(offset)}`)
    } finally { result.renderer.destroy() }
  })

  it.each([
    ["the top line after two moves", "abc\nde", 0, 3],
    ["a later line", "abc\nde", 2, 1],
    ["a wrapped line", `${"a".repeat(65)} ${"b".repeat(30)}`, 30, 1],
  ])("opens history without recall from column one of %s", async (_, text, left, up) => {
    const draftCache = createDraftCache()
    const recalls: string[] = []
    const result = await mountPrompt({
      draftCache,
      foregroundId: () => "chat-1",
      agentState: () => "active",
      history: createHistory(["earlier history entry"]),
      onRecallLocal: () => { recalls.push("local"); return null },
      onRecallQueued: () => { recalls.push("queued"); return { kind: "history" } },
    })
    try {
      await result.renderOnce()
      await result.mockInput.pasteBracketedText(text)
      await result.renderOnce()
      for (let i = 0; i < left; i++) result.mockInput.pressArrow("left")
      for (let i = 0; i < up; i++) result.mockInput.pressArrow("up")
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("earlier history entry")
      expect(draftCache.get("chat-1").text).toBe(text)
      expect(recalls).toEqual([])
    } finally { result.renderer.destroy() }
  })

  it.each(["active", "idle"] as const)("recalls a queued message into the prompt on Up while %s", async (agentState) => {
    const [foregroundId] = createSignal<string | undefined>("chat-1")
    const draftCache = createDraftCache()
    const image = { marker: "[Image #1]", mediaType: "image/png", data: "abc" }
    const recalled = { text: "revise this [Image #1]", attachments: [image] }
    let submitted: unknown
    const result = await mountPrompt({
      draftCache,
      foregroundId,
      agentState: () => agentState,
      onRecallQueued: async () => ({ kind: "input", input: recalled }),
      onSubmit: (input) => { submitted = input; return true },
    })

    try {
      await result.renderOnce()
      result.mockInput.pressArrow("up")
      await Bun.sleep(0)
      await result.renderOnce()

      expect(draftCache.get("chat-1").text).toBe("revise this [Image #1]")
      expect(draftCache.get("chat-1").attachments).toEqual([image])
      expect(result.captureCharFrame()).toContain("revise this")

      result.mockInput.pressEnter()
      await Bun.sleep(0)
      await result.renderOnce()

      expect(submitted).toEqual(recalled)
      expect(draftCache.hasDraft("chat-1")).toBe(false)
    } finally {
      result.renderer.destroy()
    }
  })

  it.each(["chat-1", undefined])("recalls local input before the next key in the same input batch (owner: %s)", async (sessionId) => {
    const draftCache = createDraftCache()
    const image = { marker: "[Image #1]", mediaType: "image/png", data: "bytes" }
    const recalled = { text: "retry [Image #1]", attachments: [image] }
    let remaining: ChatInput | null = recalled
    let submitted: ChatInputLike | undefined
    const result = await mountPrompt({
      draftCache,
      foregroundId: () => sessionId,
      agentState: () => "idle",
      onRecallLocal: () => { const input = remaining; remaining = null; return input ? { kind: "input", input } : null },
      onRecallQueued: () => { throw new Error("Idle recall must remain local") },
      onSubmit: (input) => { submitted = input; return true },
    })
    try {
      await result.renderOnce()
      result.mockInput.pressArrow("up")
      result.mockInput.pressKey("x")
      result.mockInput.pressArrow("right")
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("retry [Image #1]x")
      expect(remaining).toBeNull()
      result.mockInput.pressEnter()
      expect(submitted).toEqual({ text: `${recalled.text}x`, attachments: [image] })
    } finally { result.renderer.destroy() }
  })

  it("leaves the prompt, the queued recall, and history alone when Up meets a message that waits for the connection", async () => {
    const draftCache = createDraftCache()
    let asked = 0
    let queuedRecalls = 0
    const result = await mountPrompt({
      draftCache,
      foregroundId: () => "chat-1",
      agentState: () => "active",
      history: createHistory(["earlier history entry"]),
      onRecallLocal: () => { asked += 1; return { kind: "waiting", notice: "waits" } },
      onRecallQueued: () => { queuedRecalls += 1; return { kind: "history" } },
    })
    try {
      await result.renderOnce()
      result.mockInput.pressArrow("up")
      await result.renderOnce()
      expect(asked).toBe(1)
      expect(queuedRecalls).toBe(0)
      expect(draftCache.hasDraft("chat-1")).toBe(false)
      expect(result.captureCharFrame()).not.toContain("earlier history entry")
    } finally { result.renderer.destroy() }
  })

  it.each([
    ["at once", () => ({ kind: "kept" as const })],
    ["after the runtime answers", async () => ({ kind: "kept" as const })],
  ])("leaves the prompt empty and history closed when the agent already has the message, known %s (PI-INTERACTION-227)", async (_, onRecallQueued) => {
    const draftCache = createDraftCache()
    const result = await mountPrompt({
      draftCache, foregroundId: () => "chat-1", agentState: () => "active",
      history: createHistory(["the sent message"]), onRecallQueued,
    })
    try {
      await result.renderOnce()
      result.mockInput.pressArrow("up")
      await Bun.sleep(0)
      await result.renderOnce()
      expect(draftCache.hasDraft("chat-1")).toBe(false)
      expect(result.captureCharFrame()).not.toContain("the sent message")
    } finally { result.renderer.destroy() }
  })

  it.each([
    ["nothing is queued", () => ({ kind: "history" as const })],
    ["the runtime holds nothing the client could not see", async () => ({ kind: "history" as const })],
  ])("opens history when %s", async (_, onRecallQueued) => {
    const result = await mountPrompt({
      draftCache: createDraftCache(), foregroundId: () => "chat-1", agentState: () => "active",
      history: createHistory(["earlier history entry"]), onRecallQueued,
    })
    try {
      await result.renderOnce()
      result.mockInput.pressArrow("up")
      await Bun.sleep(0)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("earlier history entry")
    } finally { result.renderer.destroy() }
  })

  it("keeps a recalled message with its own session when recall settles after a session switch", async () => {
    const [foregroundId, setForegroundId] = createSignal<string | undefined>("chat-1")
    const draftCache = createDraftCache()
    const recall = deferred<QueuedRecall>()
    const result = await mountPrompt({
      draftCache,
      foregroundId,
      agentState: () => "active",
      onRecallQueued: () => recall.promise,
    })

    try {
      await result.renderOnce()
      result.mockInput.pressArrow("up")
      await Bun.sleep(0)

      setForegroundId("chat-2")
      await Bun.sleep(0)
      await typeAsHuman(result.mockInput, "typed in chat two")
      await result.renderOnce()

      recall.resolve({ kind: "input", input: { text: "queued for chat one" } })
      await Bun.sleep(0)
      await result.renderOnce()

      expect(draftCache.get("chat-1").text).toBe("queued for chat one")
      expect(draftCache.get("chat-2").text).toBe("typed in chat two")
      expect(result.captureCharFrame()).toContain("typed in chat two")
      expect(result.captureCharFrame()).not.toContain("queued for chat one")
    } finally {
      result.renderer.destroy()
    }
  })

  it("merges a recalled message after the same prompt was typed into", async () => {
    const [foregroundId] = createSignal<string | undefined>("chat-1")
    const draftCache = createDraftCache()
    const recall = deferred<QueuedRecall>()
    const result = await mountPrompt({
      draftCache,
      foregroundId,
      agentState: () => "active",
      onRecallQueued: () => recall.promise,
    })

    try {
      await result.renderOnce()
      result.mockInput.pressArrow("up")
      await Bun.sleep(0)
      await typeAsHuman(result.mockInput, "typed while recalling")
      await result.renderOnce()

      recall.resolve({ kind: "input", input: { text: "queued earlier" } })
      await Bun.sleep(0)
      await result.renderOnce()

      expect(draftCache.get("chat-1").text).toBe("typed while recalling\n\nqueued earlier")
      const frame = result.captureCharFrame()
      expect(frame).toContain("typed while recalling")
      expect(frame).toContain("queued earlier")
    } finally {
      result.renderer.destroy()
    }
  })

  it("does not open the history browser when an empty recall settles after a session switch", async () => {
    const [foregroundId, setForegroundId] = createSignal<string | undefined>("chat-1")
    const draftCache = createDraftCache()
    const recall = deferred<QueuedRecall>()
    const result = await mountPrompt({
      draftCache,
      foregroundId,
      agentState: () => "active",
      history: createHistory(["earlier history entry"]),
      onRecallQueued: () => recall.promise,
    })

    try {
      await result.renderOnce()
      result.mockInput.pressArrow("up")
      await Bun.sleep(0)

      setForegroundId("chat-2")
      await Bun.sleep(0)
      await result.renderOnce()

      recall.resolve({ kind: "history" })
      await Bun.sleep(0)
      await result.renderOnce()

      expect(result.captureCharFrame()).not.toContain("earlier history entry")
    } finally {
      result.renderer.destroy()
    }
  })
})
