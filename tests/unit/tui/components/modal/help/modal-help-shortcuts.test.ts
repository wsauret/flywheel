import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import { createKeymap } from "../../../../../../src/tui/terminal/keymap/keymap.js"
import { helpShortcuts } from "../../../../../../src/tui/components/modal/help/modal-help-shortcuts.js"
import { primaryKeyHints } from "../../../../../../src/tui/components/composer/frame/key-hint-row-state.js"
import { createComposerBorderLayout } from "../../../../../../src/tui/hooks/composer/create-composer-border-layout.js"
import { createSignals } from "../../../hooks/_session-modal-fixtures.js"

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
