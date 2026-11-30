import { describe, expect, it } from "bun:test"
import { createRoot } from "solid-js"
import { createKeymap } from "../../../../../../src/tui/terminal/keymap/keymap.js"
import { helpShortcuts } from "../../../../../../src/tui/components/modal/help/modal-help-shortcuts.js"
import { primaryKeyHints } from "../../../../../../src/tui/components/composer/frame/key-hint-row-state.js"
import { createComposerBorderLayout } from "../../../../../../src/tui/hooks/composer/create-composer-border-layout.js"
import { createSignals } from "../../../hooks/_session-modal-fixtures.js"

function row(description: string) {
  const { keymap } = createKeymap()
  return helpShortcuts(keymap.chordFor).find(([, value]) => value === description)
}

describe("helpShortcuts text entry rows", () => {
  it("documents prompt movement, deletion, selection, and submission", () => {
    const { keymap } = createKeymap()
    const shortcuts = helpShortcuts(keymap.chordFor)
    const descriptions = shortcuts.map(([, description]) => description)

    for (const expected of [
      "Send prompt",
      "Insert new line",
      "Move one word forward",
      "Move one word backward",
      "Jump to line start",
      "Jump to entry end",
      "Delete previous word",
      "Delete next word",
      "Delete to line start",
      "Delete current line",
      "Select one word forward",
      "Select to entry start",
      "Select to line end",
      "Select all",
      "Clear entry after Select all",
    ]) {
      expect(descriptions).toContain(expected)
    }
  })

  it("keeps opposite editing directions in distinct rows", () => {
    expect(row("Move one character left")?.[0]).toContain("left arrow")
    expect(row("Move one character right")?.[0]).toContain("right arrow")
    expect(row("Delete to line start")?.[0]).toBe("ctrl+u / super+backspace")
    expect(row("Delete to line end")?.[0]).toBe("ctrl+k")
    expect(row("Delete previous word")?.[0]).toContain("ctrl+backspace")
    expect(row("Delete next word")?.[0]).toContain("ctrl+delete")
  })

  it("groups shortcuts by their user-facing context", () => {
    const { keymap } = createKeymap()
    const sections = new Set(helpShortcuts(keymap.chordFor).map((shortcut) => shortcut[2]))

    expect(sections).toEqual(new Set(["Prompt", "Text editing", "Selection", "App navigation", "Sessions"]))
  })
})

describe("helpShortcuts prompt bar hints", () => {
  it("lists every hint the prompt bar can drop, with its live chord (PI-INTERACTION-192)", () => {
    const { keymap } = createKeymap({ new: "ctrl+t", sessions: "ctrl+o", "tab.close": "ctrl+q", resume: "ctrl+e", "tab.next": "ctrl+j" })
    const shortcuts = helpShortcuts(keymap.chordFor)
    const rowsWithChord = (chord: string) => shortcuts.filter(([keys]) => keys.split(/ \/ | \.\. /).includes(chord))
    const barHints = createRoot((dispose) => {
      const { layout } = createComposerBorderLayout({
        signals: createSignals(),
        terminalWidth: () => 200,
        chordFor: keymap.chordFor,
        resumeOffered: () => true,
        activeSessionCount: () => 3,
      })
      const hints = layout().hints
      dispose()
      return hints
    })

    expect(barHints.map((hint) => hint.key)).toEqual(["ctrl+e", "ctrl+t", "ctrl+q", "ctrl+j", "ctrl+o"])
    for (const hint of barHints) expect(rowsWithChord(hint.key)).not.toEqual([])
    for (const hint of primaryKeyHints({ hasPendingQuestion: true })) {
      expect(rowsWithChord(hint.key).some(([, description]) => description.toLowerCase().includes(hint.label))).toBe(true)
    }
  })
})
