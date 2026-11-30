import { describe, expect, it } from "bun:test"
import { wrapHintRows, wrapHints } from "../../../../src/tui/terminal/hint-lines.js"

describe("wrapHints", () => {
  it("packs whole hints into each line in order and starts a new line at a hint boundary", () => {
    expect(wrapHints(["enter open", "↑↓ navigate", "esc close"], 24)).toEqual(["enter open · ↑↓ navigate", "esc close"])
    expect(wrapHints(["enter open", "↑↓ navigate", "esc close"], 80)).toEqual(["enter open · ↑↓ navigate · esc close"])
  })

  it("breaks only a hint wider than a line by itself, at its spaces, on lines of its own", () => {
    expect(wrapHints(["a", "enter provider settings", "b", "c"], 14)).toEqual(["a", "enter provider", "settings", "b · c"])
  })
})

describe("wrapHintRows", () => {
  it("wraps each row at its own separator and keeps a row that fits", () => {
    expect(wrapHintRows(["a auto models  → cycle  g scope  n new", "", "esc close"], 20)).toEqual(["a auto models", "→ cycle  g scope", "n new", "", "esc close"])
    expect(wrapHintRows(["↑↓ scroll · pageup/pagedown page · enter/esc close"], 34)).toEqual(["↑↓ scroll · pageup/pagedown page", "enter/esc close"])
  })
})
