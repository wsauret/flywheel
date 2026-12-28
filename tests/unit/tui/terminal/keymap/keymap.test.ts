import { describe, expect, it } from "bun:test"
import { createComponent, createMemo, createRoot, createSignal } from "solid-js"
import { createKeymap, DEFAULT_BINDINGS } from "../../../../../src/tui/terminal/keymap/keymap.js"
import { createToastPresenter } from "../../../../../src/tui/context/toast-presenter.js"
import type { RuntimeConfigView } from "../../../../../src/protocol/settings/runtime-config-protocol-types.js"
import { configView } from "../../../../helpers/runtime-views.js"

const { KeymapProvider, presentKeymapIssues, useKeymap } = await import("../../../../../src/tui/context/keymap.js")

describe("override chord parsing", () => {
  it("normalizes case, whitespace and modifier order for resolution and display", () => {
    const { keymap, issues } = createKeymap({ help: " Shift + Ctrl+G ", sessions: "meta+ctrl+home", new: "space" })
    expect(issues).toEqual([])
    expect(keymap.chordFor("help")).toBe("ctrl+shift+g")
    expect(keymap.resolve({ name: "g", ctrl: true, shift: true })).toBe("help")
    expect(keymap.resolve({ name: "p", ctrl: true })).toBe("chat.pin")
    expect(keymap.chordFor("sessions")).toBe("ctrl+meta+home")
    expect(keymap.resolve({ name: "space" })).toBe("new")
  })

  it("rejects malformed chords with a reason and keeps the default", () => {
    for (const bad of ["", "ctrl+", "ctrl+shift", "a+b", "ctrl+bogus", "ctrl+ctrl+p"]) {
      const { keymap, issues } = createKeymap({ help: bad })
      expect(issues).toHaveLength(1)
      const prefix = `Ignoring [keybindings] entry help = "${bad}": `
      expect(issues[0]).toStartWith(prefix)
      // A non-empty parse reason sits between the prefix and the ". " before the usage hint.
      expect(issues[0]!.slice(prefix.length)).toMatch(/^[^.]+\. /)
      expect(keymap.chordFor("help")).toBe("")
      expect(keymap.resolve({ name: "p", ctrl: true })).toBe("chat.pin")
    }
  })
})

describe("createKeymap defaults", () => {
  const { keymap } = createKeymap()

  it("resolves pin, jump keys and first and last tab shortcuts", () => {
    expect(keymap.resolve({ name: "p", ctrl: true })).toBe("chat.pin")
    expect(keymap.resolve({ name: "home" })).toBe("output.top")
    expect(keymap.resolve({ name: "end" })).toBe("output.bottom")
    expect(keymap.resolve({ name: "1", ctrl: true })).toBe("tab.1")
    expect(keymap.resolve({ name: "9", ctrl: true })).toBe("tab.9")
  })

  it("resolves tab cycling including the shift-tab terminal name", () => {
    expect(keymap.resolve({ name: "tab" })).toBe("tab.next")
    expect(keymap.resolve({ name: "tab", shift: true })).toBe("tab.previous")
    expect(keymap.resolve({ name: "shift-tab" })).toBe("tab.previous")
    expect(keymap.chordFor("tab.previous")).toBe("shift+tab")
  })

  it("leaves unbound keys, unmatched modifiers and empty events unresolved", () => {
    expect(keymap.resolve({ name: "g", ctrl: true })).toBeNull()
    expect(keymap.resolve({ name: "home", ctrl: true })).toBeNull()
    expect(keymap.resolve({ name: "end", meta: true })).toBeNull()
    expect(keymap.resolve({ name: "p" })).toBeNull()
    expect(keymap.resolve({ name: "" })).toBeNull()
    expect(keymap.resolve({ name: "escape" })).toBeNull()
  })
})

describe("createKeymap overrides", () => {
  it("rejects an unknown command id with an actionable issue, keeping other overrides", () => {
    const { keymap, issues } = createKeymap({ palete: "ctrl+g", sessions: "ctrl+e" })
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain('"palete"')
    expect(issues[0]).toContain("help")
    expect(keymap.resolve({ name: "e", ctrl: true })).toBe("sessions")
  })

  it("rejects an override that collides with another command's chord", () => {
    const { keymap, issues } = createKeymap({ help: "ctrl+s" })
    expect(issues).toHaveLength(1)
    expect(issues[0]).toContain("ctrl+s")
    expect(issues[0]).toContain("sessions")
    expect(keymap.resolve({ name: "s", ctrl: true })).toBe("sessions")
    expect(keymap.resolve({ name: "p", ctrl: true })).toBe("chat.pin")
    expect(keymap.chordFor("help")).toBe("")
    expect(keymap.chordFor("sessions")).toBe("ctrl+s")
    for (const binding of DEFAULT_BINDINGS) {
      expect(typeof keymap.chordFor(binding.commandId)).toBe("string")
    }
  })

  it("allows swapping two chords via paired overrides", () => {
    const { keymap, issues } = createKeymap({ "chat.pin": "ctrl+s", sessions: "ctrl+p" })
    expect(issues).toEqual([])
    expect(keymap.resolve({ name: "s", ctrl: true })).toBe("chat.pin")
    expect(keymap.resolve({ name: "p", ctrl: true })).toBe("sessions")
  })
})

describe("KeymapProvider config publications", () => {
  function mountKeymap(initial: RuntimeConfigView | undefined) {
    const [config, publish] = createSignal(initial)
    const toasts: string[] = []
    const presenter = createToastPresenter((toast) => { toasts.push(toast.message) })
    let helpChordComputations = 0
    let helpChord!: () => string
    const dispose = createRoot((disposeRoot) => {
      createComponent(KeymapProvider, {
        config,
        get children() {
          const { keymap } = useKeymap()
          helpChord = createMemo(() => { helpChordComputations += 1; return keymap.chordFor("help") })
          presentKeymapIssues(presenter)
          return undefined
        },
      })
      return disposeRoot
    })
    return { publish, toasts, presenter, helpChord, helpChordComputations: () => helpChordComputations, dispose }
  }

  it("a theme-only publication leaves the keymap as it was, and a keybinding change rebuilds it", () => {
    const shell = mountKeymap(configView({ keybindings: { help: "ctrl+g" } }))
    try {
      expect(shell.helpChord()).toBe("ctrl+g")
      const computations = shell.helpChordComputations()
      shell.publish(configView({ keybindings: { help: "ctrl+g" }, writeSyntaxTheme: "slate" }))
      expect(shell.helpChordComputations()).toBe(computations)
      shell.publish(configView({ keybindings: { help: "ctrl+e" } }))
      expect(shell.helpChord()).toBe("ctrl+e")
      expect(shell.helpChordComputations()).toBe(computations + 1)
    } finally { shell.dispose() }
  })

  it("reports a late invalid override once until it is fixed, then reports a recurrence", () => {
    const shell = mountKeymap(undefined)
    try {
      expect(shell.toasts).toEqual([])
      shell.publish(configView({ keybindings: { help: "ctrl+bogus" } }))
      expect(shell.toasts).toHaveLength(1)
      expect(shell.toasts[0]).toContain('"ctrl+bogus"')
      shell.publish(configView({ keybindings: { help: "ctrl+bogus" }, showThinking: false }))
      expect(shell.toasts).toHaveLength(1)
      shell.publish(configView())
      shell.publish(configView({ keybindings: { help: "ctrl+bogus" } }))
      expect(shell.toasts).toHaveLength(2)
      expect(shell.toasts[1]).toBe(shell.toasts[0])
    } finally { shell.dispose() }
  })

  it("shows two invalid overrides once each, and an unrelated publication after another config toast shows neither again", () => {
    const shell = mountKeymap(configView({ keybindings: { palete: "ctrl+g", help: "ctrl+bogus" } }))
    try {
      expect(shell.toasts).toHaveLength(2)
      // Another fact in the same family, such as the config status toast, moves the family's last shown key.
      shell.presenter.present("config.invalid", { message: "config.toml is invalid", variant: "warning" })
      shell.publish(configView({ keybindings: { palete: "ctrl+g", help: "ctrl+bogus" }, showThinking: false }))
      expect(shell.toasts).toHaveLength(3)
    } finally { shell.dispose() }
  })
})
