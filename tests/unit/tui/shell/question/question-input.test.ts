import { describe, expect, mock, test } from "bun:test"
import { createQuestionInputRegistry } from "../../../../../src/tui/shell/question/question-input.js"

describe("question input registry", () => {
  test("routes keys and paste only until the registration is released", () => {
    const registry = createQuestionInputRegistry()
    const onKey = mock((_evt: { name: string }) => true)
    const onPaste = mock(() => {})
    const release = registry.register({ onKey, onPaste })

    expect(registry.input({ name: "escape" })).toBe(true)
    onKey.mockReturnValue(false)
    expect(registry.input({ name: "tab" })).toBe(false)
    expect(registry.paste("pasted text")).toBe(true)
    expect(onPaste).toHaveBeenCalledWith("pasted text")
    release()

    expect(registry.input({ name: "escape" })).toBe(false)
    expect(registry.paste("text")).toBe(false)
    expect(onKey.mock.calls).toEqual([[{ name: "escape" }], [{ name: "tab" }]])
    expect(onPaste).toHaveBeenCalledTimes(1)
  })

  test("a form that another project's form replaced takes no keys from it when it goes", () => {
    const registry = createQuestionInputRegistry()
    const releaseLeft = registry.register({ onKey: () => { throw new Error("the replaced form got a key") }, onPaste: () => {} })
    const onKey = mock((_evt: { name: string }) => true)
    registry.register({ onKey, onPaste: () => {} })

    releaseLeft()

    expect(registry.input({ name: "escape" })).toBe(true)
    expect(onKey).toHaveBeenCalledTimes(1)
  })
})
