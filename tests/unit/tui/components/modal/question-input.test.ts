import { describe, expect, mock, test } from "bun:test"
import { createQuestionInputRegistry } from "../../../../../src/tui/components/modal/question-input.js"

describe("question input registry", () => {
  test("routes keys and paste only until the registration is cleared", () => {
    const registry = createQuestionInputRegistry()
    const onKey = mock((_evt: { name: string }) => true)
    const onPaste = mock(() => {})
    registry.register({ onKey, onPaste })

    expect(registry.input({ name: "escape" })).toBe(true)
    onKey.mockReturnValue(false)
    expect(registry.input({ name: "tab" })).toBe(false)
    expect(registry.paste("pasted text")).toBe(true)
    expect(onPaste).toHaveBeenCalledWith("pasted text")
    registry.clear()

    expect(registry.input({ name: "escape" })).toBe(false)
    expect(registry.paste("text")).toBe(false)
    expect(onKey.mock.calls).toEqual([[{ name: "escape" }], [{ name: "tab" }]])
    expect(onPaste).toHaveBeenCalledTimes(1)
  })
})
