import { expect, it } from "bun:test"
import { createTextAttributes } from "@opentui/core"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import { createDraftCache } from "../../../../../src/tui/components/composer/create-draft-cache.js"
import { mountPrompt } from "./prompt-area-fixture.js"

it.each(["please /set", "/set"])("renders a muted completion for %s without terminal dim", async (text) => {
  const draftCache = createDraftCache()
  draftCache.set("chat-1", { text, pastes: [], attachments: [] })
  const result = await mountPrompt({
    draftCache,
    foregroundId: () => "chat-1",
    slashCatalog: () => [{ id: "settings", value: "/settings", title: "Settings", footer: "/settings" }],
  })
  try {
    await result.renderOnce()
    const row = result.captureSpans().lines[result.renderer.getCursorState().y - 1]
    const ghost = row?.spans.find(span => span.text.includes("tings"))
    expect(ghost).toBeDefined()
    if (!ghost) throw new Error("Ghost completion was not rendered")
    expect(ghost.attributes & createTextAttributes({ dim: true })).toBe(0)
    expect(ghost.fg).toEqual(resolveTheme(flywheelTheme, "dark").textMuted)
    // A burst of Right keys accepts the hint once, then moves the caret.
    result.mockInput.pressArrow("right")
    result.mockInput.pressArrow("right")
    expect(draftCache.get("chat-1").text).toBe(`${text}tings`)
  } finally {
    result.renderer.destroy()
  }
})

it("follows the highlighted command and hides the hint with the list on Escape", async () => {
  const draftCache = createDraftCache()
  draftCache.set("chat-1", { text: "/set", pastes: [], attachments: [] })
  const result = await mountPrompt({
    draftCache,
    foregroundId: () => "chat-1",
    kittyKeyboard: true,
    slashCatalog: () => [
      { id: "settings", value: "/settings", title: "Settings", footer: "/settings" },
      { id: "config", value: "/config", title: "Settings", footer: "/config" },
    ],
  })
  try {
    const prompt = () => result.captureCharFrame().split("\n")[result.renderer.getCursorState().y - 1]
    await result.renderOnce()
    expect(result.captureCharFrame()).toContain("/config")
    result.mockInput.pressArrow("down")
    await result.renderOnce()
    expect(prompt()).toContain("/set ")
    result.mockInput.pressArrow("up")
    await result.renderOnce()
    expect(prompt()).toContain("/settings")
    result.mockInput.pressEscape()
    await result.renderOnce()
    expect(prompt()).toContain("/set ")
    expect(result.captureCharFrame()).not.toContain("/config")
  } finally {
    result.renderer.destroy()
  }
})

it.each(["/se foo", "please /se foo"])("shows no hint over text after the caret in %s", async (text) => {
  const draftCache = createDraftCache()
  draftCache.set("chat-1", { text, pastes: [], attachments: [] })
  const result = await mountPrompt({
    draftCache,
    foregroundId: () => "chat-1",
    kittyKeyboard: true,
    slashCatalog: () => [{ id: "settings", value: "/settings", title: "Settings", footer: "/settings" }],
  })
  try {
    await result.renderOnce()
    for (let i = 0; i < " foo".length; i++) result.mockInput.pressArrow("left")
    await result.renderOnce()
    const prompt = result.captureCharFrame().split("\n")[result.renderer.getCursorState().y - 1]
    expect(prompt).toContain(text)
    expect(prompt).not.toContain("ttings")
  } finally {
    result.renderer.destroy()
  }
})
