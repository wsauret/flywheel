import { describe, it, expect } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createGhostText } from "../../../../src/tui/components/composer/suggestions/create-ghost-text.js"

describe("createGhostText", () => {
  it("suggests the first matching command as the prefix changes, stopping at an exact or missing match", () => {
    createRoot((dispose) => {
      const [input, setInput] = createSignal("/")
      const ghost = createGhostText(input, () => ["ship", "sessions"])
      expect(ghost()).toBe("")
      setInput("/S")
      expect(ghost()).toBe("hip")
      setInput("/se")
      expect(ghost()).toBe("ssions")
      setInput("/se ")
      expect(ghost()).toBe("")
      setInput("/sessions")
      expect(ghost()).toBe("")
      setInput("/sessionz")
      expect(ghost()).toBe("")
      dispose()
    })
  })
})
