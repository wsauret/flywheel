import { describe, expect, test } from "bun:test"

import { modKeyLabel } from "../../../webview/src/app/controls/mod-key.js"
import { chordFor, SHORTCUTS } from "../../../webview/src/app/sheets/shortcuts/shortcuts.js"

const event = (overrides: Partial<Parameters<typeof chordFor>[0]>) =>
  ({ key: "k", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...overrides })

describe("keyboard shortcuts", () => {
  test("every chord is listed once and every listed chord is a Mod chord", () => {
    const chords = SHORTCUTS.filter((shortcut) => shortcut.chord !== undefined)
    expect(new Set(chords.map((shortcut) => shortcut.chord)).size).toBe(chords.length)
    expect(chords.every((shortcut) => shortcut.keys[0] === "Mod" && shortcut.keys.length === 2)).toBe(true)
  })

  test("answers the command key plus one key and nothing near it", () => {
    for (const [platform, mod] of [["MacIntel", { metaKey: true }], ["Win32", { ctrlKey: true }], ["Linux x86_64", { ctrlKey: true }]] as const) {
      expect(chordFor(event(mod), platform)?.label).toBe("Switch session")
      expect(chordFor(event({ ...mod, key: "B" }), platform)?.label).toBe("Show or hide the session list")
      expect(chordFor(event({ ...mod, key: "/" }), platform)?.label).toBe("Show keyboard shortcuts")
      expect(chordFor(event({}), platform)).toBeUndefined()
      expect(chordFor(event({ ...mod, shiftKey: true }), platform)).toBeUndefined()
      expect(chordFor(event({ ...mod, altKey: true }), platform)).toBeUndefined()
      expect(chordFor(event({ metaKey: true, ctrlKey: true }), platform)).toBeUndefined()
      expect(chordFor(event({ ...mod, key: "z" }), platform)).toBeUndefined()
    }
  })

  test("leaves Control to text editing on an Apple keyboard, and the Windows key to the system elsewhere", () => {
    for (const key of ["k", "b", "f", "/"]) {
      expect(chordFor(event({ key, ctrlKey: true }), "MacIntel")).toBeUndefined()
      expect(chordFor(event({ key, metaKey: true }), "Win32")).toBeUndefined()
    }
  })

  test("names the command key for the keyboard in use", () => {
    expect(modKeyLabel("MacIntel")).toBe("⌘")
    expect(modKeyLabel("iPhone")).toBe("⌘")
    expect(modKeyLabel("Win32")).toBe("Ctrl")
    expect(modKeyLabel("Linux x86_64")).toBe("Ctrl")
  })
})
