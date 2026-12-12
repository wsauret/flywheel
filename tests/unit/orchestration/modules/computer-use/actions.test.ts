import { describe, expect, test } from "bun:test"
import { validateToolInput } from "../../../../../src/orchestration/agent-runtime/tools/input/validate-input.js"
import { computerAction, computerInputSchema } from "../../../../../src/orchestration/modules/computer-use/actions.js"

const ref = "@s8f3k2p9:e12"
const windowId = "w-124"
const linuxWindow = "w-1.77-org-a11y-atspi-accessible-17"

describe("computer actions", () => {
  test("clicks only the qualified control in the background by default", () => {
    expect(computerAction({ action: "click", ref })).toEqual({ argv: ["click", ref] })
    expect(() => computerAction({ action: "click", ref: "@e12" })).toThrow(/ref/)
    expect(() => computerAction({ action: "click", ref, windowId })).toThrow(/windowId/)
    expect(() => computerAction({ action: "click", ref, foreground: "yes" })).toThrow(/foreground/)
    expect(computerAction({ action: "click", ref, foreground: true })).toEqual({ argv: ["click", "--headed", ref] })
  })

  test("selects windows by inventory ID, including Linux bus paths, never just by name", () => {
    expect(computerAction({ action: "windows", app: "Image Editor" }).argv).toEqual(["list-windows", "--app=Image Editor"])
    expect(computerAction({ action: "snapshot", windowId: linuxWindow, interactive: true }).argv).toEqual([
      "snapshot", "--window-id", linuxWindow, "--compact", "--include-bounds", "--interactive-only",
    ])
    expect(computerAction({ action: "screenshot", windowId, app: "Viewer" }).argv).toEqual([
      "screenshot", "--window-id", windowId, "--app=Viewer", "window.png",
    ])
    expect(() => computerAction({ action: "screenshot", app: "Viewer" })).toThrow(/windowId/)
    expect(() => computerAction({ action: "snapshot", windowId, surface: "desktop" })).toThrow(/surface/)
    expect(() => computerAction({ action: "snapshot", windowId: "--headed" })).toThrow(/windowId/)
    expect(() => computerAction({ action: "status", trace: "out" })).toThrow(/trace/)
  })

  test("targets native window units only and refuses implicit focus changes", () => {
    expect(computerAction({ action: "clickPoint", windowId, x: 0, y: 120 }).argv).toEqual([
      "mouse-click", "--window-id", windowId, "--window-xy", "0,120",
    ])
    expect(() => computerAction({ action: "clickPoint", x: 2, y: 3 })).toThrow(/windowId/)
    expect(() => computerAction({ action: "clickPoint", windowId, x: -1, y: 3 })).toThrow(/x/)
    expect(() => computerAction({ action: "focusWindow", windowId })).toThrow(/foreground/)
    expect(computerAction({ action: "focusWindow", windowId, foreground: true }).argv).toEqual([
      "focus-window", "--headed", "--window-id", windowId,
    ])
  })

  test("keeps text out of argv and applies the distinct UTF-8 byte limits", () => {
    const text = "--trace\n café "
    expect(computerAction({ action: "type", ref, text })).toEqual({ argv: ["type", ref, "--stdin"], stdin: text })
    expect(computerAction({ action: "fill", ref, text: "" })).toEqual({ argv: ["set-value", ref, "--stdin"], stdin: "" })
    expect(() => computerAction({ action: "fill", ref, text: "a\0b" })).toThrow(/NUL/)
    expect(() => computerAction({ action: "type", ref, text: "é".repeat(5001) })).toThrow(/10000/)
    expect(() => computerAction({ action: "fill", ref, text: "é".repeat(65537) })).toThrow(/131072/)
  })

  test("keeps option-like labels literal and refuses shortcut overrides", () => {
    expect(computerAction({ action: "select", ref, option: "--headed" }).argv).toEqual(["select", ref, "--", "--headed"])
    expect(computerAction({ action: "find", windowId, name: "--debug", role: "button" }).argv).toEqual([
      "find", "--window-id", windowId, "--role=button", "--name=--debug",
    ])
    expect(() => computerAction({ action: "find", windowId })).toThrow(/role/)
    expect(() => computerAction({ action: "press", windowId, key: "ctrl+s", force: true })).toThrow(/force/)
    expect(() => computerAction({ action: "press", key: "return" })).toThrow(/windowId/)
    expect(() => computerAction({ action: "press", windowId, key: "--force" })).toThrow(/key/)
  })

  test("waits for an observable result in one window and bounds the wait", () => {
    expect(computerAction({ action: "wait", windowId, query: "Done", timeoutMs: 2400 }).argv).toEqual([
      "wait", "--window-id", windowId, "--text=Done", "--timeout", "2400",
    ])
    for (const timeoutMs of [0, 15.5, 60_000]) {
      expect(() => computerAction({ action: "wait", windowId, query: "Done", timeoutMs })).toThrow(/timeoutMs/)
    }
  })

  test("admits typed calls through the dispatcher schema without letting unrelated fields reach the CLI", () => {
    for (const call of [
      { action: "apps" }, { action: "surfaces", windowId }, { action: "focus", ref }, { action: "check", ref },
      { action: "uncheck", ref }, { action: "press", key: "shift+tab", windowId },
      { action: "scroll", ref, direction: "down", amount: 2 }, { action: "fill", ref, text: "abc" },
    ]) {
      expect(validateToolInput(call, computerInputSchema)).toEqual([])
      expect(computerAction(call).argv).not.toContain("--headed")
    }
    expect(() => computerAction({ action: "check", ref, direction: "down" })).toThrow(/direction/)
    expect(() => computerAction({ action: "scroll", ref, direction: "back" })).toThrow(/direction/)
    expect(() => computerAction({ action: "scroll", ref, direction: "left", amount: 0 })).toThrow(/amount/)
  })
})
