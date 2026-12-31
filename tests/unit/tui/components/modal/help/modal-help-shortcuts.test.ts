import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import { createKeymap } from "../../../../../../src/tui/terminal/keymap/keymap.js"
import { helpShortcuts } from "../../../../../../src/tui/components/modal/help/modal-help-shortcuts.js"
import { primaryKeyHints } from "../../../../../../src/tui/components/composer/frame/key-hint-row-state.js"
import { createComposerBorderLayout } from "../../../../../../src/tui/hooks/composer/create-composer-border-layout.js"
import { createSignals } from "../../../hooks/_session-modal-fixtures.js"

describe("helpShortcuts text entry rows", () => {
  const rowsFor = (overrides: Parameters<typeof createKeymap>[0], chord: string) => helpShortcuts(createKeymap(overrides).keymap.chordFor)
    .flatMap(([keys, description]) => keys.split(" / ").includes(chord) ? [description] : [])

  it("names an app binding's key only for what it does in the prompt, and follows a remap", () => {
    expect([rowsFor({}, "home"), rowsFor({}, "end")]).toEqual([["Jump to top / bottom"], ["Jump to top / bottom"]])
    expect([rowsFor({}, "super+up arrow"), rowsFor({}, "shift+home")]).toEqual([["Jump to entry start"], ["Select to entry start"]])

    const remapped = { "output.top": "meta+f", "output.bottom": "ctrl+right", "output.page-up": "shift+up", "tab.next": "ctrl+j" }
    expect([rowsFor(remapped, "home"), rowsFor(remapped, "end")]).toEqual([["Jump to entry start"], ["Jump to entry end"]])
    expect([rowsFor(remapped, "alt+f"), rowsFor(remapped, "ctrl+right arrow")]).toEqual([[], []])
    expect(rowsFor(remapped, "alt+right arrow")).toEqual(["Move one word forward"])
    // The keymap ignores super, and the sheet shows the linefeed key as ctrl+j.
    expect([rowsFor(remapped, "shift+super+up arrow"), rowsFor(remapped, "ctrl+j")]).toEqual([[], ["Cycle sessions"]])
  })
})

describe("helpShortcuts prompt bar hints", () => {
  it("lists every hint the prompt bar can drop, with its live chord (PI-INTERACTION-192)", () => {
    const { keymap } = createKeymap({ new: "ctrl+t", sessions: "ctrl+g", "tab.close": "ctrl+q", resume: "ctrl+e", "tab.next": "ctrl+j" })
    const shortcuts = helpShortcuts(keymap.chordFor)
    const rowsWithChord = (chord: string) => shortcuts.filter(([keys]) => keys.split(/ \/ | \.\. /).includes(chord))
    const barHints = createRoot((dispose) => {
      const { layout } = createComposerBorderLayout({
        signals: createSignals(),
        terminalWidth: () => 200,
        chordFor: keymap.chordFor,
        resumeOffered: () => true,
        openTabs: () => 3,
        needsYouCount: () => 0,
      })
      const hints = layout().hints
      dispose()
      return hints
    })

    expect(barHints.map((hint) => hint.key)).toEqual(["ctrl+e", "ctrl+t", "ctrl+q", "ctrl+j", "ctrl+g"])
    for (const hint of barHints) expect(rowsWithChord(hint.key)).not.toEqual([])
    for (const hint of primaryKeyHints({ hasPendingQuestion: true })) {
      expect(rowsWithChord(hint.key).some(([, description]) => description.toLowerCase().includes(hint.label))).toBe(true)
    }
  })
})
