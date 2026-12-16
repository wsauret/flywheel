import { expect, it } from "bun:test"
import flywheelTheme from "../../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../../src/tui/context/theme/resolve.js"
import { createDraftCache } from "../../../../../../src/tui/components/composer/create-draft-cache.js"
import { mountPrompt } from "../prompt-area-fixture.js"

it("selects the whole draft with Ctrl+Shift+A in the theme's selection colors", async () => {
  const theme = resolveTheme(flywheelTheme, "dark")
  const prompt = await mountPrompt({ draftCache: createDraftCache(), foregroundId: () => "chat", kittyKeyboard: true })
  try {
    await prompt.renderOnce()
    await prompt.mockInput.pasteBracketedText("hello")
    prompt.mockInput.pressKey("a", { ctrl: true, shift: true })
    await prompt.renderOnce()
    const selected = prompt.captureSpans().lines.flatMap((line) => line.spans).filter((span) => span.bg.equals(theme.selectionBackground))
    expect(selected.map((span) => span.text).join("")).toBe("hello")
    expect(selected.every((span) => span.fg.equals(theme.selectionForeground))).toBe(true)
  } finally { prompt.renderer.destroy() }
})
