import { describe, expect, it } from "bun:test"
import flywheelTheme from "../../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../../src/tui/context/theme/resolve.js"
import { createDraftCache } from "../../../../../../src/tui/components/composer/create-draft-cache.js"
import { mountPrompt } from "../prompt-area-fixture.js"

async function openPrompt(kittyKeyboard = true) {
  const sent: string[] = []
  const draftCache = createDraftCache()
  const prompt = await mountPrompt({
    draftCache, foregroundId: () => "chat", kittyKeyboard,
    onSubmit: (input) => { sent.push(typeof input === "string" ? input : input.text); return true },
  })
  await prompt.renderOnce()
  /** The draft, once it is `wanted` or a held paste burst had ample time to settle. Windows holds a burst for longer. */
  const draft = async (wanted: string) => {
    for (let attempt = 0; attempt < 200 && draftCache.get("chat").text !== wanted; attempt++) await Bun.sleep(1)
    await prompt.renderOnce()
    return draftCache.get("chat").text
  }
  return { ...prompt, sent, draft }
}

it("selects the whole draft with Ctrl+Shift+A in the theme's selection colors", async () => {
  const theme = resolveTheme(flywheelTheme, "dark")
  const prompt = await openPrompt()
  try {
    await prompt.mockInput.pasteBracketedText("hello")
    prompt.mockInput.pressKey("a", { ctrl: true, shift: true })
    await prompt.renderOnce()
    const selected = prompt.captureSpans().lines.flatMap((line) => line.spans).filter((span) => span.bg.equals(theme.selectionBackground))
    expect(selected.map((span) => span.text).join("")).toBe("hello")
    expect(selected.every((span) => span.fg.equals(theme.selectionForeground))).toBe(true)
  } finally { prompt.renderer.destroy() }
})

describe("editing over a Shift+arrow selection", () => {
  // Each case starts at the end of the text, moves left, then selects.
  it.each([
    ["to the right", "abcdef", 4, "right", 2, "ef"],
    ["to the left", "abcdef", 2, "left", 2, "ef"],
    ["to the right before a wide character", "abcd界f", 4, "right", 2, "界f"],
    ["to the left before a wide character", "abcd界f", 2, "left", 2, "界f"],
    ["to the right over a wide character", "ab界def", 4, "right", 1, "def"],
    ["to the left over a wide character", "ab界def", 3, "left", 1, "def"],
  ] as const)("replaces and deletes only the selected characters %s", async (_name, text, left, direction, count, rest) => {
    for (const [key, inserted] of [["X", "X"], ["BACKSPACE", ""], ["DELETE", ""]] as const) {
      const prompt = await openPrompt()
      try {
        await prompt.mockInput.pasteBracketedText(text)
        for (let step = 0; step < left; step++) prompt.mockInput.pressArrow("left")
        for (let step = 0; step < count; step++) prompt.mockInput.pressArrow(direction, { shift: true })
        prompt.mockInput.pressKey(key)
        const wanted = `ab${inserted}${rest}`
        expect(await prompt.draft(wanted), key).toBe(wanted)
      } finally { prompt.renderer.destroy() }
    }
  })
})

describe("Ctrl+J in the prompt (PI-INTERACTION-245)", () => {
  it.each([["a linefeed", false], ["the key itself", true]] as const)("adds a line and sends nothing when the terminal sends %s", async (_name, kittyKeyboard) => {
    const prompt = await openPrompt(kittyKeyboard)
    try {
      await prompt.mockInput.pasteBracketedText("alpha")
      if (kittyKeyboard) prompt.mockInput.pressKey("j", { ctrl: true })
      else prompt.renderer.stdin.emit("data", Buffer.from("\n"))
      await prompt.mockInput.pasteBracketedText("beta")
      expect(await prompt.draft("alpha\nbeta")).toBe("alpha\nbeta")
      expect(prompt.sent).toEqual([])
      prompt.mockInput.pressEnter()
      expect(prompt.sent).toEqual(["alpha\nbeta"])
    } finally { prompt.renderer.destroy() }
  })

  it.each([
    ["first line\nsecond line\n\nlast"],
    ["a\nb"],
    ["\nleading"],
    ["! ls\nrm x"],
  ])("keeps every line of a paste that arrives as raw bytes with bare linefeeds: %j", async (text) => {
    const prompt = await openPrompt(false)
    try {
      prompt.renderer.stdin.emit("data", Buffer.from(text))
      expect(await prompt.draft(text)).toBe(text)
      expect(prompt.sent).toEqual([])
    } finally { prompt.renderer.destroy() }
  })
})
