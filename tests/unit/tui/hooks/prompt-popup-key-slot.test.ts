import { describe, expect, it } from "bun:test"
import { createComposerPopupKeySlot } from "../../../../src/tui/components/composer/suggestions/create-composer-popup-key-slot.js"

describe("createComposerPopupKeySlot", () => {
  it("delegates only to the latest registered popup", () => {
    const slot = createComposerPopupKeySlot()
    expect(slot.input({ name: "escape" })).toBe(false)
    slot.register((evt) => evt.name === "escape")
    expect(slot.input({ name: "escape" })).toBe(true)
    expect(slot.input({ name: "tab" })).toBe(false)
    slot.register((evt) => evt.name === "up")
    expect(slot.input({ name: "escape" })).toBe(false)
    expect(slot.input({ name: "up" })).toBe(true)
  })
})
