import { describe, it, expect } from "bun:test"
import { createSignal } from "solid-js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import { mountPrompt } from "./prompt-area-fixture.js"

describe("prompt bar cursor", () => {
  it("insets the prompt cursor, placeholder, and ghost text together", async () => {
    const draftCache = createDraftCache()
    const [agentState, setAgentState] = createSignal<"idle" | "active">("idle")
    const prompt = await mountPrompt({
      draftCache, foregroundId: () => "chat", agentState,
      slashCatalog: () => [{ id: "settings", value: "/settings", title: "Settings" }],
    })
    try {
      await prompt.renderOnce()
      const cursor = prompt.renderer.getCursorState()
      const row = () => prompt.captureCharFrame().split("\n")[cursor.y - 1]!
      expect(cursor).toMatchObject({ visible: true, style: "block", blinking: true })
      expect(row().slice(0, cursor.x - 1)).toBe("│  > ")
      expect(row().slice(cursor.x - 1)).toStartWith("  Send a message (ctrl+n for a new session)")
      setAgentState("active")
      await prompt.renderOnce()
      expect(row().slice(cursor.x - 1)).toStartWith("  Send a message to the running turn · esc to interrupt")
      await prompt.mockInput.pasteBracketedText("see /set")
      await prompt.renderOnce()
      expect(row().slice(cursor.x - 1)).toStartWith("see /settings")
      expect(prompt.renderer.getCursorState().x).toBe(cursor.x + "see /set".length)
      prompt.mockInput.pressArrow("right")
      expect(draftCache.get("chat").text).toBe("see /settings")
    } finally { prompt.renderer.destroy() }
  })
})
