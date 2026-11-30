import { describe, expect, it } from "bun:test"

import { keyHintPlainText, keyHintSeparatorBefore, primaryKeyHints, sessionCountLabel, shouldShowGlobalHints } from "../../../../../../src/tui/components/composer/frame/key-hint-row-state.js"

describe("key hint row state", () => {
  it("shows only question cancellation while a question dock is pending", () => {
    expect(primaryKeyHints({ hasPendingQuestion: true })).toEqual([{ key: "esc", label: "cancel" }])
    expect(shouldShowGlobalHints({ hasPendingQuestion: true })).toBe(false)
  })

  it("names no Escape action without a pending question, because Escape only interrupts running work", () => {
    expect(primaryKeyHints({ hasPendingQuestion: false })).toEqual([])
    expect(shouldShowGlobalHints({ hasPendingQuestion: false })).toBe(true)
  })

  it("uses wide separators around hints marked with border separator style", () => {
    const hints = [
      { key: "esc", label: "cancel" },
      { key: "tab", label: "switch", separatorStyle: "border" },
      { key: "ctrl+s", label: "5 sessions" },
      { key: "?", label: "help" },
    ] as const

    expect(keyHintSeparatorBefore(hints, 1)).toBe(" ── ")
    expect(keyHintSeparatorBefore(hints, 2)).toBe(" ── ")
    expect(keyHintSeparatorBefore(hints, 3)).toBe(" · ")
    expect(keyHintPlainText(hints)).toBe("esc cancel ── tab switch ── ctrl+s 5 sessions · ? help")
  })


  it("formats the session count hint", () => {
    expect(sessionCountLabel(0)).toBe("sessions")
    expect(sessionCountLabel(1)).toBe("1 session")
    expect(sessionCountLabel(2)).toBe("2 sessions")
  })
})
