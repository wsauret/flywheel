import { describe, expect, it } from "bun:test"
import { TextRenderable, type Renderable } from "@opentui/core"
import { testRender } from "../../../../../helpers/tui-render.js"
import { createComponent, createSignal } from "solid-js"
import { configView } from "../../../../../helpers/runtime-views.js"
import { ThemeProvider } from "../../../../../../src/tui/context/theme.js"
import { KeymapProvider } from "../../../../../../src/tui/context/keymap.js"
import { ModalHelp } from "../../../../../../src/tui/components/modal/help/modal-help.js"
import { createModalScrollController } from "../../../../../../src/tui/components/modal/scroll/modal-scroll-controller.js"
import { createKeymap } from "../../../../../../src/tui/terminal/keymap/keymap.js"
import { HELP_SHORTCUT_SECTIONS, helpShortcuts } from "../../../../../../src/tui/components/modal/help/modal-help-shortcuts.js"

describe("ModalHelp shortcuts", () => {
  it("lists every default shortcut under its section in order", () => {
    const { keymap } = createKeymap()
    const shortcuts = helpShortcuts(keymap.chordFor)
    const rendered = HELP_SHORTCUT_SECTIONS.map((section) => [section, shortcuts.filter((shortcut) => shortcut[2] === section).map(([key, label]) => `${key} - ${label}`)])
    expect(rendered).toEqual([
      ["Prompt", [
        "alt+enter / enter - Send prompt",
        "shift+enter / ctrl+enter / ctrl+j - Insert new line",
        "esc - Close/cancel/interrupt",
        "! command - Run in the project directory · esc returns to the message prompt",
        "up arrow (column 1) - Open prompt history",
        "up/down arrows · enter · esc - Navigate prompt lists",
        "tab - Complete slash command",
        "right arrow - Accept ghost text",
        "ctrl+v / super+v - Paste clipboard image",
        "/help - Commands",
      ]],
      ["Text editing", [
        "left arrow / ctrl+b - Move one character left",
        "right arrow - Move one character right",
        "up arrow - Move one visual line up",
        "down arrow - Move one visual line down",
        "home / super+up arrow - Jump to entry start",
        "end / super+down arrow - Jump to entry end",
        "ctrl+a - Jump to line start",
        "ctrl+e - Jump to line end",
        "alt+a / super+left arrow - Jump to wrapped-line start",
        "alt+e / super+right arrow - Jump to wrapped-line end",
        "ctrl+backspace / alt+backspace - Delete previous word",
        "alt+d / alt+delete / ctrl+delete - Delete next word",
        "ctrl+shift+d - Delete current line",
        "ctrl+k - Delete to line end",
        "ctrl+u / super+backspace - Delete to line start",
        "backspace / shift+backspace - Delete previous character",
        "ctrl+d / delete / shift+delete - Delete next character",
        "ctrl+- / super+z / ctrl+z - Undo text edit",
        "ctrl+. / shift+super+z / ctrl+y / ctrl+shift+z - Redo text edit",
        "alt+f / alt+right arrow / ctrl+right arrow - Move one word forward",
        "alt+b / alt+left arrow / ctrl+left arrow - Move one word backward",
      ]],
      ["Selection", [
        "shift+left arrow - Select one character left",
        "shift+right arrow - Select one character right",
        "shift+up arrow - Select one visual line up",
        "shift+down arrow - Select one visual line down",
        "shift+home / shift+super+up arrow - Select to entry start",
        "shift+end / shift+super+down arrow - Select to entry end",
        "ctrl+shift+e - Select to line end",
        "alt+shift+a / shift+super+left arrow - Select to wrapped-line start",
        "alt+shift+e / shift+super+right arrow - Select to wrapped-line end",
        "alt+shift+f / alt+shift+right arrow - Select one word forward",
        "alt+shift+b / alt+shift+left arrow - Select one word backward",
        "ctrl+shift+a / super+a - Select all",
        "ctrl+shift+a / super+a, then backspace - Clear entry after Select all",
      ]],
      ["App navigation", [
        "ctrl+p - Commands",
        "ctrl+n - New session",
        "ctrl+s - Sessions",
        "ctrl+f - Find in transcripts",
        "ctrl+w - Close tab",
        "ctrl+r - Resume an interrupted session",
        "tab / shift+tab - Cycle sessions",
        "ctrl+1 .. ctrl+9 - Activate tab",
        "pageup / pagedown - Scroll output",
        "ctrl+pageup / ctrl+pagedown - Scroll half page",
        "home / end - Jump to top / bottom",
      ]],
      ["Sessions", [
        "ctrl+d - Delete",
        "ctrl+e - Rename",
        "ctrl+y - Copy session ID",
        "ctrl+r - Resume",
        "ctrl+g - Interrupt",
        "ctrl+t - Mark read or mark unread",
        "ctrl+x - Close session",
        "enter - Open",
        "esc - Close",
      ]],
    ])
  })

  it("shows a remapped chord in the open sheet's mounted row", async () => {
    const [config, publish] = createSignal(configView())
    const rendered = await testRender(() => createComponent(ThemeProvider, { mode: "dark", get children() {
      return createComponent(KeymapProvider, { config, get children() {
        return createComponent(ModalHelp, { onClose: () => {}, scroll: createModalScrollController() })
      } })
    } }), { width: 80, height: 30 })
    const shortcutRows = () => {
      const nodes: Renderable[] = [rendered.renderer.root]
      for (let index = 0; index < nodes.length; index++) nodes.push(...nodes[index]!.getChildren())
      return nodes.filter((node): node is TextRenderable => node instanceof TextRenderable)
    }
    try {
      await rendered.renderOnce()
      const row = shortcutRows().find((node) => node.plainText.endsWith(" - Close tab"))
      expect(row?.plainText.startsWith("ctrl+w ")).toBe(true)
      publish(configView({ keybindings: { "tab.close": "ctrl+q", help: "ctrl+g" } }))
      await rendered.renderOnce()
      const rows = shortcutRows()
      expect(rows.find((node) => node.plainText.endsWith(" - Close tab"))).toBe(row)
      expect(rows.map((node) => node.plainText.replace(/\s+/g, " "))).toContain("ctrl+g - Commands")
      expect(row?.plainText.startsWith("ctrl+q ")).toBe(true)
    } finally {
      rendered.renderer.destroy()
    }
  })
})
