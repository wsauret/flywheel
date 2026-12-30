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
        "esc - Close, cancel, or interrupt",
        "! command - Run in the project directory · esc returns to the message prompt",
        "up arrow - Open prompt history from the first column",
        "up/down arrows · enter · esc - Navigate prompt lists",
        "tab - Complete slash command",
        "right arrow - Accept the suggestion",
        "ctrl+v / super+v - Paste clipboard image",
        "/help - Commands",
      ]],
      ["App navigation", [
        "ctrl+p - Pin or unpin session",
        "ctrl+n - New session",
        "ctrl+s - Sessions",
        "ctrl+o - Last session (quick presses go further back)",
        "ctrl+l - Next session that needs you",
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
        "ctrl+d - Delete or remove project from the list",
        "ctrl+e - Rename",
        "ctrl+y - Copy session ID",
        "ctrl+p - Pin or unpin",
        "ctrl+r - Resume",
        "ctrl+g - Interrupt",
        "ctrl+t - Mark read or mark unread",
        "ctrl+x - Close session",
        "ctrl+k - Choose project color",
        "ctrl+n - Start a session in the selected project",
        "ctrl+q - Needs you",
        "enter - Open, start a session on a project heading, view all, search more projects, or join the waiting sessions",
        "ctrl+a - Add project",
        "ctrl+f - Read the preview again after a failure",
        "tab - Complete a folder path",
        "esc - Close",
        "left arrow (right for a left drawer) - Back to projects or close the overview when search is empty",
      ]],
      ["Projects", [
        "enter - Start a session or give it another folder",
        "ctrl+a - Add project",
        "ctrl+r - Give it another folder",
        "ctrl+d - Delete its data",
        "esc - Close",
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
    ])
  })

  it.each([44, 80])("wraps keys and meanings and keeps a remapped chord in its mounted row at %i columns", async (width) => {
    const scroll = createModalScrollController()
    const [config, publish] = createSignal(configView())
    const rendered = await testRender(() => createComponent(ThemeProvider, { mode: "dark", get children() {
      return createComponent(KeymapProvider, { config, get children() {
        return createComponent(ModalHelp, { onClose: () => {}, scroll })
      } })
    } }), { width, height: 30 })
    const shortcutRows = () => {
      const nodes: Renderable[] = [rendered.renderer.root]
      for (let index = 0; index < nodes.length; index++) nodes.push(...nodes[index]!.getChildren())
      return nodes.filter((node): node is TextRenderable => node instanceof TextRenderable)
    }
    try {
      await rendered.renderOnce()
      const frame = rendered.captureCharFrame()
      expect(frame).not.toContain("Prompt editing and application controls")
      expect(frame).toContain("shift+enter")
      expect(frame).toContain("Insert new line")
      const lines = frame.split("\n")
      const send = lines.find(line => line.includes("alt+enter"))!
      expect(send).toMatch(/alt\+enter \/ enter {2,}Send prompt/)
      const meaning = send.indexOf("Send prompt")
      expect(lines.find(line => line.includes("! command"))?.indexOf("Run in the")).toBe(meaning)
      if (width === 44) {
        expect(lines.find(line => line.includes("ctrl+enter"))?.indexOf("ctrl+enter")).toBe(send.indexOf("alt+enter"))
        expect(lines.find(line => line.includes("or interrupt"))?.indexOf("or interrupt")).toBe(meaning)
      }
      const row = shortcutRows().find((node) => node.plainText === "ctrl+w")
      expect(row).toBeDefined()
      scroll.scrollIntoView(row!)
      await rendered.renderOnce()
      const y = row!.y
      publish(configView({ keybindings: { "tab.close": "ctrl+q", help: "ctrl+g", "tab.4": "meta+4", new: "ctrl+shift+e" } }))
      await rendered.renderOnce()
      const rows = shortcutRows()
      expect(rows.find((node) => node.plainText === "ctrl+q")).toBe(row)
      expect(rendered.captureCharFrame()).toMatch(/ctrl\+q +Close tab/)
      expect(row!.y).toBe(y)
      expect(rows.some((node) => node.plainText.includes("meta+4"))).toBe(true)
      const labelsFor = (key: string) => rows.filter(node => node.plainText === key)
        .map(node => node.parent?.getChildren()[1])
        .map(node => node instanceof TextRenderable ? node.plainText : undefined)
      expect(labelsFor("ctrl+g")).toContain("Commands")
      expect(labelsFor("ctrl+shift+e")).toContain("Start a session in the selected project")
      const selection = rows.find(node => node.plainText === "Selection")!
      scroll.scrollIntoView(selection)
      await rendered.renderOnce()
      const anchor = selection.y
      publish(configView())
      await rendered.renderOnce()
      expect(selection.y).toBe(anchor)
    } finally {
      rendered.renderer.destroy()
    }
  })
})
