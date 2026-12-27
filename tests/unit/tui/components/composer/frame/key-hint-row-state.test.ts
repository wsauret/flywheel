import { describe, expect, it } from "bun:test"

import { keyHintPlainText, primaryKeyHints, shouldShowGlobalHints } from "../../../../../../src/tui/components/composer/frame/key-hint-row-state.js"

describe("key hint row state", () => {
  it("shows only question cancellation while a question dock is pending", () => {
    expect(primaryKeyHints({ hasPendingQuestion: true })).toEqual([{ key: "esc", label: "cancel" }])
    expect(shouldShowGlobalHints({ hasPendingQuestion: true })).toBe(false)
  })

  it("names no Escape action without a pending question, because Escape only interrupts running work", () => {
    expect(primaryKeyHints({ hasPendingQuestion: false })).toEqual([])
    expect(shouldShowGlobalHints({ hasPendingQuestion: false })).toBe(true)
  })

  it("joins every pair of prompt shortcuts with two border cells", () => {
    const hints = [
      { key: "esc", label: "cancel" },
      { key: "tab", label: "switch" },
      { key: "ctrl+s", label: "sessions" },
      { key: "?", label: "help" },
    ] as const

    expect(keyHintPlainText(hints)).toBe("esc cancel ── tab switch ── ctrl+s sessions ── ? help")
  })
})
