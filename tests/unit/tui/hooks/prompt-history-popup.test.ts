import { describe, expect, it } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createComposerHistoryPopup, type ComposerHistoryPopupHook } from "../../../../src/tui/components/composer/suggestions/create-composer-history-popup.js"

function withHook(
  initial: readonly string[],
  run: (hook: ComposerHistoryPopupHook, setEntries: (entries: readonly string[]) => void) => void,
): void {
  createRoot((dispose) => {
    const [entries, setEntries] = createSignal(initial)
    try {
      run(createComposerHistoryPopup({ entries }), setEntries)
    } finally {
      dispose()
    }
  })
}

describe("createComposerHistoryPopup", () => {
  it("stays closed until history arrives and reopens on the newest exact entry", () => {
    withHook([], (hook, setEntries) => {
      hook.open()
      expect(hook.visible()).toBe(false)
      const multiline = "line one\n  line two"
      setEntries(["oldest", multiline])
      expect(hook.visible()).toBe(false)
      hook.open()
      expect(hook.visible()).toBe(true)
      expect(hook.rows()).toEqual(["oldest", multiline])
      expect(hook.selectedIndex()).toBe(1)
      hook.moveSelection(-1)
      hook.close()
      expect(hook.visible()).toBe(false)
      setEntries(["oldest", multiline, "newest"])
      hook.open()
      expect(hook.selectedIndex()).toBe(2)
      expect(hook.rows()[2]).toBe("newest")
    })
  })

  it("moveSelection clamps at both ends without wrapping", () => {
    withHook(["a", "b", "c"], (hook) => {
      hook.open()
      hook.moveSelection(1)
      expect(hook.selectedIndex()).toBe(2)
      hook.moveSelection(-1)
      hook.moveSelection(-1)
      expect(hook.selectedIndex()).toBe(0)
      hook.moveSelection(-1)
      expect(hook.selectedIndex()).toBe(0)
    })
  })

  it("ignores invalid selections and clamps a valid selection when rows shrink", () => {
    withHook(["a", "b", "c"], (hook, setEntries) => {
      hook.open()
      hook.select(1)
      expect(hook.selectedIndex()).toBe(1)
      hook.select(3)
      expect(hook.selectedIndex()).toBe(1)
      hook.select(-1)
      expect(hook.selectedIndex()).toBe(1)
      setEntries(["a"])
      expect(hook.selectedIndex()).toBe(0)
    })
  })
})
