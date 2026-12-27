/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { createSignal } from "solid-js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import { maskedPresentation, type TextEditorPresentation } from "../../../../../src/tui/terminal/keymap/text-entry.js"
import type { AuthView, ProviderOption, ServerDialog } from "../../../../../src/tui/modals/auth/auth-modal-options.js"

const [{ testRender }, { createComponent }, { ThemeProvider }, { AuthModal }, { buildAuthRows }] = await Promise.all([
  import("../../../../helpers/tui-render.js"),
  import("solid-js/web"),
  import("../../../../../src/tui/context/theme.js"),
  import("../../../../../src/tui/modals/auth/auth-modal.js"),
  import("../../../../../src/tui/modals/auth/auth-modal-options.js"),
])

const noOp = (): void => {}
const field = (value: string): TextEditorPresentation => ({ value, cursor: value.length, selection: null, preferredVisualColumn: null })
const server = (id: string, api: "chat-completions" | "responses", stored: boolean): ProviderOption => ({
  id, label: id, kind: "singleton", source: stored ? "stored_key" : "unconfigured", expired: false, loginMethod: "api-key",
  modelSelectionAvailable: true, accounts: [], capabilityAccounts: [], group: "model", server: { id, section: "custom_providers", api, removable: !stored },
})

async function render(options: { mode?: "dark" | "light"; width: number; height: number; dialog?: ServerDialog; presentation?: TextEditorPresentation; view?: AuthView; providers?: readonly ProviderOption[] }) {
  const [dialog, setDialog] = createSignal(options.dialog)
  const [presentation, setPresentation] = createSignal(options.presentation ?? field(""))
  const mode = options.mode ?? "dark"
  const result = await testRender(() => createComponent(ThemeProvider, { mode, get children() {
    return createComponent(AuthModal, {
      onAnswerLoginQuestion: noOp, view: options.view ?? { kind: "list" }, get serverDialog() { return dialog() }, rows: buildAuthRows(options.providers ?? []), cursor: 1,
      get inputPresentation() { return presentation() }, onSelect: noOp, onClose: noOp,
    })
  } }), { width: options.width, height: options.height })
  await result.renderOnce()
  const theme = resolveTheme(flywheelTheme, mode)
  const color = (text: string) => result.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes(text))?.fg
  const prose = () => result.captureCharFrame().replace(/[│\s]+/g, " ")
  const show = async (next: ServerDialog, secret = "") => { setDialog(next); setPresentation(maskedPresentation(field(secret))); await result.renderOnce() }
  return { result, theme, color, prose, show, frame: () => result.captureCharFrame() }
}

const KEY_STEP = { kind: "key", address: "https://llm.corp.example", profile: { id: "work", displayName: "Work" }, checking: false } as const

describe("AuthModal Add server", () => {
  it.each([["dark", 80], ["light", 80], ["dark", 40]] as const)("asks for the key of the typed address in %s at width %s, with its count and the refusal in place", async (mode, width) => {
    const { result, theme, color, prose, show, frame } = await render({ mode, width, height: 24, dialog: { kind: "address", phase: "ready", found: false, error: "Could not connect" }, presentation: field("https://llm.corp.example") })
    try {
      expect(frame()).toContain("Authentication › Add server")
      expect(frame()).toContain("https://llm.corp.example")
      expect(color("Could not connect")?.equals(theme.error)).toBe(true)

      await show({ ...KEY_STEP, answer: { text: "It needs an API key.", problem: false } })
      expect(frame()).toContain("Authentication › Add server")
      // A narrow dialog wraps the address, so only its characters are compared.
      const keyLead = "Paste the API key for https://llm.corp.example. Flywheel keeps it in the Work profile".replaceAll(" ", "")
      expect(prose().replaceAll(" ", "")).toContain(keyLead)
      expect(color("It needs an API key.")?.equals(theme.textMuted)).toBe(true)
      expect(frame()).toContain("← back")

      await show(KEY_STEP, "x".repeat(120))
      expect(frame()).toContain("120 characters")
      expect(color("120 characters")?.equals(theme.textMuted)).toBe(true)
      expect(frame().split("\n").find((line) => line.includes("****"))?.match(/│/g)).toHaveLength(4)

      await show({ ...KEY_STEP, answer: { text: "It refused this API key.", problem: true } })
      expect(color("It refused this")?.equals(theme.error)).toBe(true)
      expect(prose().replaceAll(" ", "")).toContain(keyLead)

      await show({ ...KEY_STEP, checking: true, answer: { text: "It refused this API key.", problem: true } }, "xxxx")
      expect(frame()).toContain("Checking the server...")
      expect(color("Checking the server")?.equals(theme.textMuted)).toBe(true)
      expect(frame()).not.toContain("It refused")
      expect(frame()).not.toContain("esc cancel")
    } finally {
      result.renderer.destroy()
    }
  })

  it.each([[80, 24], [40, 16]] as const)("lists the models that it found, and keeps the way out on screen at %sx%s", async (width, height) => {
    const { result, theme, color, show, frame } = await render({ width, height, dialog: { kind: "added", id: "corp", baseUrl: "https://llm.corp.example/v1", models: ["corp-small", "corp-alias"] } })
    try {
      expect(color("Added corp: 2 models")?.equals(theme.success)).toBe(true)
      for (const shown of ["corp-small", "corp-alias", "Done", "╰"]) expect(frame()).toContain(shown)
      expect(frame()).not.toContain("more")
      await show({ kind: "added", id: "corp", baseUrl: "https://llm.corp.example/v1", models: Array.from({ length: 300 }, (_, index) => `model-${index}-${"x".repeat(80)}`) })
      expect(frame()).toContain("model-0-")
      const listed = frame().split("\n").filter((line) => line.includes("model-")).length
      expect(frame()).toContain(`and ${300 - listed} more`)
      expect(frame()).toContain("Done")
      expect(frame()).toContain("╰")
    } finally {
      result.renderer.destroy()
    }
  })

  it("names the table of the entry that a removal takes", async () => {
    const { result, prose, frame } = await render({ width: 80, height: 20, dialog: { kind: "remove", server: { id: "corp", section: "custom_providers" }, label: "Corp", removing: false } })
    try {
      expect(frame()).toContain("Authentication › Remove server")
      expect(prose()).toContain("Flywheel removes [custom_providers.corp] from flywheel.toml.")
    } finally {
      result.renderer.destroy()
    }
  })
})

describe("AuthModal server rows", () => {
  it("states only the Responses API on a row, muted beside the name, and drops it before the name on a narrow row", async () => {
    const providers = [server("corp", "responses", true), server("groq", "chat-completions", true)]
    const wide = await render({ width: 80, height: 20, providers })
    try {
      const lines = wide.frame().split("\n")
      expect(lines.find((line) => line.includes("corp"))).toMatch(/corp · Responses API +Connected/)
      expect(wide.color(" · Responses API")?.equals(wide.theme.textMuted)).toBe(true)
      expect(lines.find((line) => line.includes("groq"))).not.toContain("API")
    } finally {
      wide.result.renderer.destroy()
    }
    const narrow = await render({ width: 30, height: 20, providers })
    try {
      expect(narrow.frame().split("\n").find((line) => line.includes("corp"))).toMatch(/corp +Connected/)
    } finally {
      narrow.result.renderer.destroy()
    }
  })

  it("states the Responses API in the server's settings", async () => {
    const option = server("corp", "responses", true)
    const { result, frame } = await render({ width: 80, height: 24, view: { kind: "provider-settings", option, target: { kind: "provider", modelTarget: { kind: "singleton", providerId: option.id } }, originCursor: 1 } })
    try {
      expect(frame()).toMatch(/API +Responses API/)
    } finally {
      result.renderer.destroy()
    }
  })
})
