/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { createSignal } from "solid-js"
import { ScrollBoxRenderable, TextRenderable, type Renderable } from "@opentui/core"
import type { AuthView } from "../../../../../src/tui/modals/auth/auth-modal-options.js"
import type { ProviderModelRow } from "../../../../../src/protocol/auth/provider-model-preference-protocol-types.js"

import { modelsPage } from "./_auth-modal-model-fixtures.js"

const [{ testRender }, { createComponent }, { ThemeProvider }, { AuthModal }] = await Promise.all([
  import("../../../../helpers/tui-render.js"),
  import("solid-js/web"),
  import("../../../../../src/tui/context/theme.js"),
  import("../../../../../src/tui/modals/auth/auth-modal.js"),
])

const noOp = (): void => {}
const EMPTY_PRESENTATION = { value: "", cursor: 0, selection: null, preferredVisualColumn: null } as const

describe("AuthModal provider models", () => {
  it("keeps exact account preferences editable despite rejected authentication", async () => {
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          view: modelsPage({ profileId: "default", target: { kind: "singleton", providerId: "openai_api" }, providerTitle: "OpenAI API", rows: [{ modelId: "gpt-5", checked: true, optInAvailable: true, configured: true }], models: { autoEnableNewModels: true, catalog: { kind: "unavailable", reason: "authentication-invalid" } } }),
          rows: [],
          cursor: 0,
          inputPresentation: EMPTY_PRESENTATION,
          onSelect: noOp,
          onClose: noOp,
        })
      },
    }), { width: 80, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("[x] Enable new models automatically")
      expect(frame).not.toContain("alt+a auto new")
      expect(frame).toContain("[x] gpt-5")
      expect(frame).toContain("Preferences can be saved. Reconnect before sending requests.")
    } finally { result.renderer.destroy() }
  })

  it("shows the profile and lets a click choose between accounts on the same provider", async () => {
    const choices = ["Alex", "Jules"].map((detail) => ({
      label: "ChatGPT", detail, target: { kind: "subscription" as const, providerId: "chatgpt", accountCorrelationId: detail },
    }))
    const selections: number[] = []
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, {
          view: { kind: "model-accounts", profileId: "work", profileName: "Work", choices },
          rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp,
          onAnswerLoginQuestion: noOp, onSelectModel: (index) => { selections.push(index) },
        })
      },
    }), { width: 40, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("Profile: Work")
      expect(frame).toContain("Alex - ChatGPT")
      expect(frame).toContain("Jules - ChatGPT")
      const lines = frame.split("\n")
      const line = lines.findIndex((value) => value.includes("Jules"))
      await result.mockMouse.click(lines[line]!.indexOf("Jules"), line)
      expect(selections).toEqual([1])
    } finally { result.renderer.destroy() }
  })

  it("keeps provider model renderables and scroll anchor when catalog rows change", async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ modelId: `model-${i}`, checked: true, optInAvailable: true, configured: true }))
    const [view, setView] = createSignal<Extract<AuthView, { kind: "provider-models" }>>(modelsPage({ profileId: "default", target: { kind: "singleton", providerId: "openrouter" }, providerTitle: "OpenRouter", rows, query: "model" }))
    const [cursor, setCursor] = createSignal(12)
    const selections: number[] = []
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() { return createComponent(AuthModal, { onAnswerLoginQuestion: () => {}, get view() { return view() }, rows: [], get cursor() { return cursor() }, inputPresentation: { ...EMPTY_PRESENTATION, value: "model" }, onSelect: noOp, onSelectModel: (index) => { selections.push(index) }, onClose: noOp }) },
    }), { width: 80, height: 24 })
    const nodes = (): Renderable[] => {
      const all: Renderable[] = [result.renderer.root]
      for (let i = 0; i < all.length; i++) all.push(...all[i]!.getChildren())
      return all
    }
    try {
      await result.renderOnce()
      const before = nodes().find((node) => node instanceof TextRenderable && node.plainText.includes("model-12"))
      const scroll = nodes().find((node): node is ScrollBoxRenderable => node instanceof ScrollBoxRenderable)!
      scroll.scrollTo(8)
      await result.renderOnce()
      const top = scroll.scrollTop
      setCursor(13)
      setView(({ models: _shown, ...previous }) => modelsPage({ ...previous, rows: [{ ...rows[0]!, modelId: "new-model" }, ...rows.map((row) => ({ ...row }))] }))
      await result.renderOnce()
      expect(nodes().find((node) => node instanceof TextRenderable && node.plainText.includes("model-12")) === before).toBe(true)
      expect(scroll.scrollTop).toBe(top + 1)
      expect(result.captureCharFrame()).not.toContain("Loading models")
      const lines = result.captureCharFrame().split("\n")
      const line = lines.findIndex((value) => value.includes("model-12"))
      await result.mockMouse.click(lines[line]!.indexOf("model-12"), line)
      expect(selections).toEqual([13])
    } finally { result.renderer.destroy() }
  })
  it("prioritizes model names over unavailable details at width 40", async () => {
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          view: modelsPage({ profileId: "default", target: { kind: "singleton", providerId: "openrouter" }, providerTitle: "OpenRouter", rows: [{ modelId: "openai/gpt-6-luna", checked: false, optInAvailable: false, configured: true, unavailableReason: "This unavailable reason is intentionally much too long" }, { modelId: "model-1", checked: false, optInAvailable: false, configured: true, unavailableReason: "Blocked" }], models: { autoEnableNewModels: true, catalog: { kind: "available", provenance: "first-party", liveOutcome: "valid" } } }),
          rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp,
        })
      },
    }), { width: 40, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("ctrl+t")
      const lines = frame.split("\n")
      expect(lines.find((line) => line.includes("gpt-6-luna"))?.split("│")[1]?.trimEnd()).toEndWith(">     openai/gpt-6-luna")
      expect(lines.find((line) => line.includes("model-1"))?.split("│")[1]?.trimEnd()).toEndWith("Unavailable")
      expect(frame).not.toContain("intentionally much too long")
    } finally {
      result.renderer.destroy()
    }
  })

  it("uses the full model row width and truncates only the variable reason at width 60", async () => {
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          view: modelsPage({ profileId: "default", target: { kind: "singleton", providerId: "openrouter" }, providerTitle: "OpenRouter", rows: [{ modelId: "openai/gpt-6-luna", checked: false, optInAvailable: false, configured: true, unavailableReason: "This unavailable reason is intentionally much too long" }], models: { catalog: { kind: "available", provenance: "first-party", liveOutcome: "valid" } } }),
          rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp,
        })
      },
    }), { width: 60, height: 14 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain(">     openai/gpt-6-luna · Unavailable · This un...")
      expect(frame).not.toContain("intentionally much too long")
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders nested checkbox rows, selection, and footer conventions", async () => {
    let toggles = 0
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          onToggleAutoEnable: () => { toggles++ },
          view: modelsPage({ profileId: "default", profileName: "Personal", accountDetail: "Alex · Pro", target: { kind: "subscription", providerId: "chatgpt", accountCorrelationId: "opaque" }, providerTitle: "ChatGPT", rows: [{ modelId: "openai/gpt-5", checked: true, optInAvailable: true, configured: true }, { modelId: "anthropic/claude-sonnet-4", checked: false, optInAvailable: true, configured: true, unavailableReason: "Allow training routes" }], models: { autoEnableNewModels: false, catalog: { kind: "available", provenance: "first-party", liveOutcome: "valid" } } }),
          rows: [], cursor: 1, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp,
        })
      },
    }), { width: 80, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("Available models")
      expect(frame).toContain("Profile: Personal")
      expect(frame).toContain("ChatGPT · Alex · Pro")
      expect(frame).toContain("[x] openai/gpt-5")
      expect(frame).toContain("> [ ] anthropic/claude-sonnet-4")
      expect(frame).toContain("· Unavailable · Allow training routes")
      expect(frame).not.toContain("· Free")
      expect(frame).toContain("[ ] Enable new models automatically · all logins")
      const lines = frame.split("\n")
      const line = lines.findIndex((value) => value.includes("Enable new models"))
      await result.mockMouse.click(lines[line]!.indexOf("Enable"), line)
      expect(toggles).toBe(1)
      expect(frame).toContain("type search · ctrl+d deselect all · space/enter toggle")
      expect(frame).toContain("↑↓ navigate · ← back · esc close")
    } finally {
      result.renderer.destroy()
    }
  })

  it("labels pending routes neutrally and offers Recheck access even with no rows", async () => {
    const render = async (rows: readonly ProviderModelRow[]) => {
      const result = await testRender(() => createComponent(ThemeProvider, {
        mode: "dark",
        get children() {
          return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
            view: modelsPage({ profileId: "default", target: { kind: "singleton", providerId: "openrouter" }, providerTitle: "OpenRouter API Key", rows, notice: "Model access changed. The list was refreshed; review it and try again.", models: { recheckAvailable: true, audit: { remaining: rows.length, refused: rows.length === 0 ? 1 : 0 }, catalog: { kind: "unavailable", reason: rows.length === 0 ? "unusable" : "discovery-pending" } } }),
            rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp,
          })
        },
      }), { width: 80, height: 20 })
      await result.renderOnce()
      const frame = result.captureCharFrame()
      result.renderer.destroy()
      return frame
    }
    const pending = await render([{ modelId: "grok-4", checked: false, optInAvailable: true, configured: true, accessState: "pending" }])
    expect(pending).toContain("[ ] grok-4 · Access pending")
    expect(pending).toContain("1 access check pending")
    expect(pending).toContain("Recheck access")
    expect(pending).toContain("ctrl+r")
    expect(pending).toContain("Model access changed.")
    const refused = await render([])
    expect(refused).toContain("Recheck access")
    expect(refused).toContain("No models are currently available for this account.")
  })

  it("names ctrl+r for one action, Retry, while a reread has failed, and Recheck access stays pressable", async () => {
    const page = modelsPage({ rows: [{ modelId: "gpt-5", checked: true, optInAvailable: true, configured: true }], models: { recheckAvailable: true } })
    const [view, setView] = createSignal(page)
    let rechecks = 0
    const result = await testRender(() => createComponent(ThemeProvider, { mode: "dark", get children() {
      return createComponent(AuthModal, { onAnswerLoginQuestion: noOp, get view() { return view() }, rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp, onRecheckModels: () => { rechecks++ } })
    } }), { width: 80, height: 24 })
    const lines = async () => { await result.renderOnce(); return result.captureCharFrame().split("\n") }
    try {
      const before = await lines()
      const button = before.findIndex((line) => line.includes("Recheck access"))
      expect(before[button]).toContain("ctrl+r")
      const { models } = page
      if (models.kind !== "ready") throw new Error("the fixture holds models that were read")
      setView({ ...page, models: { ...models, newer: { kind: "failed", cause: new Error("offline") } } })
      const failed = await lines()
      expect(failed.filter((line) => line.includes("ctrl+r"))).toEqual([expect.stringContaining("Not updated: offline · ctrl+r retry")])
      expect(failed.findIndex((line) => line.includes("Recheck access"))).toBe(button)
      await result.mockMouse.click(failed[button]!.indexOf("Recheck"), button)
      expect(rechecks).toBe(1)
    } finally { result.renderer.destroy() }
  })

  it("says why an account lists no models below the empty list", async () => {
    const result = await testRender(() => createComponent(ThemeProvider, { mode: "dark", get children() {
      return createComponent(AuthModal, { onAnswerLoginQuestion: noOp, view: modelsPage({ rows: [], models: { catalog: { kind: "unavailable", reason: "discovery-failed", discoveryReason: "http" } } }), rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
    } }), { width: 80, height: 24 })
    try {
      await result.renderOnce()
      const lines = result.captureCharFrame().split("\n")
      expect(lines.findIndex((line) => line.includes("Provider list unavailable · Provider request failed"))).toBeGreaterThan(lines.findIndex((line) => line.includes("Search models")) + 5)
    } finally { result.renderer.destroy() }
  })

  it("explains auth-invalid fallback inventory without actionable checkboxes", async () => {
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          view: modelsPage({ profileId: "default", target: { kind: "subscription", providerId: "github_copilot", accountCorrelationId: "opaque" }, providerTitle: "GitHub Copilot", rows: [{ modelId: "gpt-5", checked: true, optInAvailable: false, configured: true }], models: { catalog: { kind: "available", provenance: "models-dev-bundled", liveOutcome: "authentication-invalid" } } }),
          rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp,
        })
      },
    }), { width: 52, height: 16 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("Preferences can be saved. Reconnect before")
      expect(frame).toContain("sending requests.")
      expect(frame).toContain(">     gpt-5")
      expect(frame).not.toContain("[x] gpt-5")
      expect(frame).not.toContain("deselect all")
      expect(frame).not.toContain("toggle")
    } finally {
      result.renderer.destroy()
    }
  })
})

describe("AuthModal provider models on a small screen", () => {
  it.each([[40, 24], [80, 24]])("keeps the status lines, the footer, and the frame on a %sx%s screen (PI-INTERACTION-192)", async (width, height) => {
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          view: modelsPage({ profileId: "default", profileName: "Default", target: { kind: "singleton", providerId: "openai_api" }, providerTitle: "OpenAI API", rows: Array.from({ length: 30 }, (_, index) => ({ modelId: `gpt-model-${index}`, checked: index % 2 === 0, optInAvailable: true, configured: true })), notice: "Access checks run in the background. New models appear when the provider confirms access for this account.", models: { autoEnableNewModels: true, catalog: { kind: "available", provenance: "models-dev-live", liveOutcome: "valid" }, recheckAvailable: true, audit: { remaining: 3, refused: 1 } } }),
          rows: [], cursor: 29, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp,
        })
      },
    }), { width, height })
    try {
      await result.renderOnce()
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).not.toContain("alt+a auto new")
      for (const shown of ["Recheck access", "3 access checks pending", "> [ ] gpt-model-29", "ctrl+d deselect all", "space/enter toggle", "↑↓ navigate", "esc close", "╰"]) expect(frame).toContain(shown)
    } finally { result.renderer.destroy() }
  })
})
