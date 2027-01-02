/** @jsxImportSource @opentui/solid */

import type { RuntimeAuthProfileDeletionPreview } from "../../../../../src/protocol/auth/auth-profile-selection-protocol-types.js"
import { currentHeld } from "../../../../helpers/current-held.js"
import { describe, expect, it, spyOn } from "bun:test"
import { type Renderable, ScrollBoxRenderable } from "@opentui/core"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import { createSignal } from "solid-js"
import type { AuthView } from "../../../../../src/tui/modals/auth/auth-modal-options.js"

const [{ testRender, clickControl }, { createComponent }, { ThemeProvider }, { AuthModal }, { buildAuthRows }] = await Promise.all([
  import("../../../../helpers/tui-render.js"),
  import("solid-js/web"),
  import("../../../../../src/tui/context/theme.js"),
  import("../../../../../src/tui/modals/auth/auth-modal.js"),
  import("../../../../../src/tui/modals/auth/auth-modal-options.js"),
])
const { createModal, setAuthStatuses } = await import("./auth-modal-test-harness.js")
const { listFooter } = await import("../../../../../src/tui/modals/auth/auth-list-footer.js")

const noOp = (): void => {}
const EMPTY_PRESENTATION = { value: "", cursor: 0, selection: null, preferredVisualColumn: null } as const

describe("AuthModal list scrolling", () => {
  it.each([[80, 14], [80, 20], [160, 40], [80, 24], [40, 24]])("reveals keyboard selection and restores it after settings at %sx%s", async (width, height) => {
    setAuthStatuses(
      { providerId: "chatgpt", source: "oauth", statusRank: 0, accounts: ["Work", "Personal", "Team", "Research", "Testing"].map((label) => ({ instanceId: label, accountCorrelationId: label, identity: label, displayLabel: label, expired: false, source: "oauth" as const })) },
      { providerId: "exa", source: "stored_key" },
    )
    let harness!: ReturnType<typeof createModal>
    const result = await testRender(() => {
      harness = createModal()
      harness.modal.openAuthModal()
      return createComponent(ThemeProvider, { mode: "dark", get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          get view() { return harness.modal.authView() },
          get rows() { return harness.modal.authRows() },
          get cursor() { return harness.modal.authModalCursor() },
          get inputPresentation() { return harness.modal.authInputPresentation() },
          onSelect: harness.modal.selectProvider, onClose: harness.modal.closeAuthModal,
        })
      } })
    }, { width, height })
    const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
    const list = () => descendants(result.renderer.root).find((node): node is ScrollBoxRenderable => node instanceof ScrollBoxRenderable)!
    let viewportHeight: number | undefined
    const expectSelectionVisible = () => {
      const scroll = list()
      const overflow = scroll.scrollHeight > scroll.viewport.height
      expect(scroll.verticalScrollBar.visible).toBe(overflow)
      if (!overflow) expect(scroll.viewport.width).toBe(scroll.width)
      // The footer keeps its height as its rows follow the cursor, so the
      // list viewport never moves (PI-INTERACTION-062).
      expect(scroll.viewport.height).toBe(viewportHeight ??= scroll.viewport.height)
      const cursor = harness.modal.authModalCursor()
      const selected = scroll.getChildren()[cursor]!
      expect(scroll.getChildren()).toHaveLength(harness.modal.authRows().length)
      expect(selected.height).toBeGreaterThan(0)
      expect(selected.y).toBeGreaterThanOrEqual(scroll.viewport.y)
      expect(selected.y + selected.height).toBeLessThanOrEqual(scroll.viewport.y + scroll.viewport.height)
      const frame = result.captureCharFrame()
      expect(frame).toContain(">")
      // The footer wraps whole hints, and the frame keeps its bottom border on screen (PI-INTERACTION-192).
      if (height >= 24) for (const shown of ["╰", ...listFooter(harness.modal.authRows(), cursor).flatMap((row) => row.split(/ · | {2,}/))]) expect(frame).toContain(shown)
      for (let index = cursor - 1; index >= 0; index--) {
        const row = harness.modal.authRows()[index]!
        if (row.kind !== "heading" && row.kind !== "provider-group") break
        expect(scroll.getChildren()[index]!.y).toBeGreaterThanOrEqual(scroll.viewport.y)
      }
    }
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Subscriptions")
      if (height >= 40) expect(result.captureCharFrame()).toMatch(/ {2}Subscriptions[^]*Testing[^]* {2}API keys and servers[^]*Exa API Key/)
      harness.modals.input({ name: "up" })
      let maximumScroll = 0
      const selectableCount = harness.modal.authRows().filter((row) => row.kind === "profile" || row.kind === "provider" || row.kind === "account").length
      for (const direction of ["down", "up"]) {
        for (let step = 0; step < selectableCount; step++) {
          harness.modals.input({ name: direction })
          await result.renderOnce()
          maximumScroll = Math.max(maximumScroll, list().scrollTop)
          if (height === 20 && direction === "down" && step < 2) expect(list().scrollTop).toBe(0)
          expectSelectionVisible()
          const cursor = harness.modal.authModalCursor()
          const row = harness.modal.authRows()[cursor]!
          if (row.kind === "provider" && row.option.id === "exa") {
            harness.modals.input({ name: "return" })
            await result.renderOnce()
            expect(harness.modal.authView().kind).toBe("provider-settings")
            expect(result.captureCharFrame()).toContain("Authentication › Exa API Key")
            harness.modals.input({ name: "left" })
            await result.renderOnce()
            await new Promise<void>((resolve) => setTimeout(resolve, 0))
            await result.renderOnce()
            expect(harness.modal.authView().kind).toBe("list")
            expect(harness.modal.authModalCursor()).toBe(cursor)
            expectSelectionVisible()
            const frame = result.captureCharFrame()
            expect(frame).toMatch(/> Exa API Key (· )?Search/)
            expect(frame).toContain("d disconnect")
            expect(frame).toContain("← back")
          }
        }
      }
      expect(list().scrollTop).toBe(0)
      expect(maximumScroll).toBeGreaterThan(0)
      harness.modal.focusProvider("exa")
      harness.modals.input({ name: "return" })
      await result.renderOnce()
      harness.modals.input({ name: "left" })
      await result.renderOnce()
      const pendingReveal = spyOn(list(), "getChildren")
      try {
        harness.modals.input({ name: "return" })
        expect(harness.modal.authView().kind).toBe("provider-settings")
        pendingReveal.mockClear()
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        expect(pendingReveal).not.toHaveBeenCalled()
      } finally { pendingReveal.mockRestore() }
    } finally { harness.modals.clear(); result.renderer.destroy(); setAuthStatuses() }
  })
})

describe("AuthModal profile row", () => {
  it.each(["dark", "light"] as const)("bounds deletion choices and renders disabled and busy states in %s", async (mode) => {
    const candidates = Array.from({ length: 40 }, (_, index) => ({ id: `profile-${index}`, displayName: `Destination ${index} ${"long name ".repeat(10)}` }))
    const question = { displayName: "Work", others: candidates.map(({ displayName }) => displayName), choice: "cancel", deleting: false, error: undefined, successorId: undefined, preview: currentHeld<RuntimeAuthProfileDeletionPreview>({ kind: "choose", source: { id: "work", displayName: "Work" }, candidates }) } as const
    const [view, setView] = createSignal<AuthView>({ kind: "profile-deletion", question })
    const [busy, setBusy] = createSignal<string>()
    const result = await testRender(() => createComponent(ThemeProvider, { mode, get children() {
      return createComponent(AuthModal, { onAnswerLoginQuestion: () => {}, get view() { return view() }, get busy() { return busy() }, rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
    } }), { width: 80, height: 20 })
    const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
    try {
      await result.renderOnce()
      const disabled = result.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes("Delete (disabled)"))
      expect(disabled?.fg.equals(resolveTheme(flywheelTheme, mode).textMuted)).toBe(true)
      expect(result.captureCharFrame()).toContain("> Cancel")
      const scroll = descendants(result.renderer.root).find((node): node is ScrollBoxRenderable => node instanceof ScrollBoxRenderable)!
      expect(scroll.height).toBeLessThan(10)
      setView({ kind: "profile-deletion", question: { ...question, successorId: "profile-39" } })
      await result.renderOnce()
      await result.renderOnce()
      expect(scroll.scrollTop).toBeGreaterThan(0)
      expect(result.captureCharFrame()).toContain("> Destination 39")
      expect(result.captureCharFrame()).not.toContain("Delete (disabled)")
      const asked = result.captureCharFrame().split("\n").slice(1)
      setView({ kind: "profile-deletion", question: { ...question, successorId: "profile-39", deleting: true } })
      setBusy("Deleting...")
      await result.renderOnce()
      const deleting = result.captureCharFrame().split("\n")
      expect(deleting[0]).toContain("Deleting...")
      expect(deleting.slice(1)).toEqual(asked)
      expect(result.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes("> Cancel"))?.fg.equals(resolveTheme(flywheelTheme, mode).textMuted)).toBe(true)
    } finally { result.renderer.destroy() }
  })

  it.each(["default", "environment"] as const)("renders the profile scope and available actions for %s selection", async (source) => {
    const rows = buildAuthRows([], { id: "default", displayName: "Default", source, availableProfiles: [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }] }, "New sessions")
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          view: { kind: "list" },
          rows,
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
      expect(frame).toContain("Profile: Default")
      expect(frame).toContain("1/2")
      expect(frame).toContain("New sessions")
      expect(frame).not.toContain("Enable new models automatically")
      expect(frame).not.toContain("a auto models")
      if (source === "environment") {
        expect(frame).toContain("FLYWHEEL_AUTH_PROFILE locks profile changes")
        for (const action of ["cycle", "g scope", "n new", "r rename", "d delete"]) expect(frame).not.toContain(action)
      } else {
        expect(frame).toContain("→ switch")
        expect(frame).not.toContain("g scope")
        expect(frame).toContain("n new")
        expect(frame).toContain("d delete")
      }
    } finally { result.renderer.destroy() }
  })
})

describe("AuthModal provider settings", () => {
  it.each([["no provider", [], true], ["only a search provider", [{ providerId: "exa", source: "stored_key" }], true], ["a model provider", [{ providerId: "openai_api", source: "stored_key" }], false]] as const)("asks for a model provider with %s connected: %#", async (_name, statuses, asks) => {
    setAuthStatuses(...statuses)
    let harness!: ReturnType<typeof createModal>
    const result = await testRender(() => {
      harness = createModal()
      harness.modal.openAuthModal()
      return createComponent(ThemeProvider, { mode: "dark", get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: noOp, view: { kind: "list" }, get rows() { return harness.modal.authRows() }, cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
      } })
    }, { width: 80, height: 30 })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame().includes("Connect a model provider to start.")).toBe(asks)
    } finally { result.renderer.destroy() }
  })

  it("renders invalid auth as Needs attention in the provider list", async () => {
    const option = {
      id: "anthropic_api" as const, label: "Anthropic API Key", kind: "singleton" as const, source: "invalid" as const, expired: false,
      loginMethod: "api-key" as const, modelSelectionAvailable: true, accounts: [], capabilityAccounts: [], group: "model" as const,
    }
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {}, view: { kind: "list" }, rows: buildAuthRows([option]), cursor: 1, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
      },
    }), { width: 72, height: 14 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("Anthropic API Key")
      expect(frame).toContain("Needs attention")
      expect(frame).not.toContain(" invalid")
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders the same intermediary settings surface for a configured API provider", async () => {
    const option = {
      id: "anthropic_api" as const, label: "Anthropic API Key", kind: "singleton" as const, source: "stored_key" as const, expired: false,
      loginMethod: "api-key" as const, modelSelectionAvailable: true, accounts: [], capabilityAccounts: [], group: "model" as const,
      keyHint: "••••wxyz", catalog: { kind: "available" as const, provenance: "first-party" as const, liveOutcome: "valid" as const },
    }
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          view: { kind: "provider-settings", option, target: { kind: "provider", modelTarget: { kind: "singleton", providerId: option.id } } }, rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp,
        })
      },
    }), { width: 80, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("Authentication › Anthropic API Key")
      expect(frame).toContain("Account")
      expect(frame).toContain("Status   Connected")
      expect(frame).toContain("API key  ••••wxyz")
      expect(frame).not.toContain("Catalog")
      expect(frame).toContain("> Available models enter")
      expect(frame).toContain("r replace key · d disconnect · ← back")
      expect(frame).not.toContain("enter/m models")
      expect(frame).not.toContain("Paid use")
      expect(frame).not.toContain("Include and prefer free routes")
    } finally {
      result.renderer.destroy()
    }
  })

  it("toggles the exact-account OpenRouter free-route preference without selecting its label", async () => {
    let toggles = 0
    const option = {
      id: "openrouter" as const, label: "OpenRouter API Key", kind: "singleton" as const, source: "stored_key" as const, expired: false,
      loginMethod: "api-key" as const, modelSelectionAvailable: true, accounts: [], capabilityAccounts: [], group: "model" as const,
    }
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          view: {
            kind: "provider-settings",
            option,
            target: { kind: "provider", modelTarget: { kind: "singleton", providerId: option.id } },
            freeRoutes: { enabled: true, eligibilityRevision: 2, changing: false },
          },
          onToggleFreeRoutes: () => { toggles++ },
          rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION,
          onSelect: noOp, onClose: noOp,
        })
      },
    }), { width: 80, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("Routing")
      expect(frame).toContain("[x] Include and prefer free routes")
      expect(frame).toContain("f free routes · r replace key")
      const lines = frame.split("\n")
      const y = lines.findIndex(line => line.includes("Include and prefer free routes"))
      await clickControl(result, lines[y]!.indexOf("prefer"), y)
      expect(toggles).toBe(1)
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps auth-invalid account and catalog status consistent", async () => {
    const catalog = { kind: "unavailable" as const, reason: "authentication-invalid" as const, discoveryReason: "timeout" as const }
    const account = { instanceId: "account", accountCorrelationId: "opaque", identity: "me@example.com", displayLabel: "me@example.com", expired: false, source: "oauth" as const, catalog }
    const option = {
      id: "github_copilot" as const, label: "GitHub Copilot", kind: "subscription" as const, source: "oauth" as const, expired: false,
      loginMethod: "device-code" as const, modelSelectionAvailable: true, accounts: [account], capabilityAccounts: [], group: "model" as const, catalog,
    }
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          view: { kind: "provider-settings", option, target: { kind: "account", account, modelTarget: { kind: "subscription", providerId: option.id, accountCorrelationId: "opaque" } } },
          rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp,
        })
      },
    }), { width: 72, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("Status   Needs attention · reconnect to continue")
      expect(frame).toContain("Catalog  Authentication invalid · Discovery timed out")
      expect(frame).not.toContain("Status   Connected")
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders provider attention in Authentication and Provider Settings", async () => {
    const option = {
      id: "github_copilot" as const, label: "GitHub Copilot", kind: "subscription" as const, source: "oauth" as const, expired: false,
      loginMethod: "device-code" as const, modelSelectionAvailable: true, accounts: [{ instanceId: "account", accountCorrelationId: "opaque", identity: "account", displayLabel: "Account", expired: false, source: "oauth" as const }], capabilityAccounts: [], group: "model" as const,
      attention: { kind: "malformed" as const, message: "Stored authentication data is malformed." },
    }
    const capabilityAccount = { accountCorrelationId: "opaque", providerId: "github_copilot", providerDisplayName: "GitHub Copilot", label: "Account", providerStatus: "exhausted" as const, modes: [] }
    const rows = buildAuthRows([option]).map((row) => row.kind === "provider" ? { ...row, capabilityAccount } : row)
    const list = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {}, view: { kind: "list" }, rows, cursor: 1, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
      },
    }), { width: 80, height: 20 })
    const settings = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {}, view: { kind: "provider-settings", option, target: { kind: "account", account: option.accounts[0]!, modelTarget: { kind: "subscription", providerId: option.id, accountCorrelationId: "opaque" } }, attentionPath: "/profile/auth.json" }, rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
      },
    }), { width: 80, height: 20 })
    try {
      await list.renderOnce()
      expect(list.captureCharFrame()).toContain("Needs attention")
      expect(list.captureCharFrame()).not.toContain("Usage exhausted")
      const status = list.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes("Needs attention"))
      expect(status?.fg.equals(resolveTheme(flywheelTheme, "dark").warning)).toBe(true)
      await settings.renderOnce()
      const settingsFrame = settings.captureCharFrame()
      expect(settingsFrame).toContain("Status               Needs attention")
      expect(settingsFrame).not.toContain("reconnect to continue")
      expect(settingsFrame).toContain("Attention            Stored authentication data is malformed.")
      expect(settingsFrame).toContain("Authentication file  /profile/auth.json")
    } finally {
      list.renderer.destroy()
      settings.renderer.destroy()
    }
  })

  it("names a Claude account's plan on its row, and a refused login tells the person to log in again", async () => {
    const refused = { kind: "login-rejected" as const, message: "Claude refused the login of person@example.com in this profile. Log in again." }
    const person = { instanceId: "uuid-person", accountCorrelationId: "opaque-person", identity: "person@example.com", displayLabel: "person@example.com", plan: "Claude Max", expired: true, source: "oauth" as const, attention: refused }
    const other = { instanceId: "uuid-other", accountCorrelationId: "opaque-other", identity: "other@example.com", displayLabel: "other@example.com", plan: "Claude Pro", expired: false, source: "oauth" as const }
    const option = {
      id: "claude_agent_sdk" as const, label: "Anthropic Subscription", kind: "subscription" as const, source: "oauth" as const, expired: false,
      loginMethod: "browser-auth" as const, modelSelectionAvailable: true, accounts: [person, other], capabilityAccounts: [], group: "model" as const,
    }
    const list = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {}, view: { kind: "list" }, rows: buildAuthRows([option]), cursor: 2, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
      },
    }), { width: 80, height: 20 })
    const settings = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {}, view: { kind: "provider-settings", option, target: { kind: "account", account: person, modelTarget: { kind: "subscription", providerId: option.id, accountCorrelationId: "opaque-person" } } }, rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
      },
    }), { width: 100, height: 20 })
    try {
      await list.renderOnce()
      const lines = list.captureCharFrame().split("\n")
      expect(lines.find((line) => line.includes("person@example.com"))).toMatch(/└ person@example\.com · Claude Max\s+Needs attention/)
      expect(lines.find((line) => line.includes("other@example.com"))).toMatch(/└ other@example\.com · Claude Pro\s+Connected/)
      await settings.renderOnce()
      const frame = settings.captureCharFrame().replace(/[│\s]+/g, " ")
      expect(frame).toContain("Status Needs attention")
      expect(frame).toContain(`Attention ${refused.message}`)
      expect(frame).toContain("Plan Claude Max")
    } finally {
      list.renderer.destroy()
      settings.renderer.destroy()
    }
  })

  it("renders wrapped file attention after the profile row", async () => {
    const path = "/a/very/long/profile/directory/whose/authentication/file/path/is/selectable/auth.json"
    const rows = buildAuthRows([], { id: "default", displayName: "Default", source: "default", availableProfiles: [{ id: "default", displayName: "Default" }] }, "New sessions", undefined, { kind: "malformed", path, message: "The authentication file is malformed." })
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {}, view: { kind: "list" }, rows, cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
      },
    }), { width: 80, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame.indexOf("Authentication file needs attention")).toBeGreaterThan(frame.indexOf("Profile: Default"))
      expect(frame).toContain("auth.json")
      expect(result.captureSpans().lines.flatMap((line) => line.spans).some((span) => span.text.includes("Authentication file needs attention"))).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })
})

describe("AuthModal attention footers", () => {
  it("advertises provider actions for singleton attention and account actions for multi-account attention, with rename only where the account takes a label", async () => {
    const account = { instanceId: "account", accountCorrelationId: "opaque", identity: "account", displayLabel: "Account", expired: false, source: "oauth" as const }
    const singleton = {
      id: "anthropic_api" as const, label: "Anthropic", kind: "singleton" as const, source: "stored_key" as const, expired: false,
      loginMethod: "api-key" as const, modelSelectionAvailable: true, accounts: [], capabilityAccounts: [], group: "model" as const,
      attention: { kind: "malformed" as const, message: "Malformed." },
    }
    const multi = { ...singleton, id: "chatgpt" as const, kind: "subscription" as const, source: "oauth" as const, loginMethod: "browser-auth" as const, accounts: [account, { ...account, instanceId: "other" }] }
    // An external login names each account by its email and takes no label, so its account row offers no rename.
    const external = { ...multi, id: "claude_agent_sdk" as const, label: "Anthropic Subscription", loginProgram: "Example CLI" }
    const rows = buildAuthRows([singleton, multi, external])
    const [cursor, setCursor] = createSignal(rows.findIndex((row) => row.kind === "provider" && row.option.id === singleton.id))
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: noOp, view: { kind: "list" }, rows, get cursor() { return cursor() }, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
      },
    }), { width: 80, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("enter settings · r replace key")
      expect(frame).toContain("d disconnect")
      expect(frame).not.toContain("r rename")
      expect(frame).not.toContain("a add")
      setCursor(rows.findIndex((row) => row.kind === "account" && row.option.id === multi.id))
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("enter provider settings · r rename · d disconnect · a add")
      setCursor(rows.findIndex((row) => row.kind === "account" && row.option.id === external.id))
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("enter provider settings · d disconnect · a add")
      expect(result.captureCharFrame()).not.toContain("r rename")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps a realistic authentication path fully visible and selectable", async () => {
    const path = "/Users/person/Library/Application Support/Flywheel/profiles/default/auth.json"
    const option = {
      id: "anthropic_api" as const, label: "Anthropic", kind: "singleton" as const, source: "stored_key" as const, expired: false,
      loginMethod: "api-key" as const, modelSelectionAvailable: true, accounts: [], capabilityAccounts: [], group: "model" as const,
      attention: { kind: "malformed" as const, message: "Stored authentication data is malformed." },
    }
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {}, view: { kind: "provider-settings", option, target: { kind: "provider", modelTarget: { kind: "singleton", providerId: option.id } }, attentionPath: path }, rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
      },
    }), { width: 80, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("/Users/person/Library/Application Support/Flywheel/")
      expect(frame).toContain("profiles/default/auth.json")
      expect(frame).not.toContain("...")
      expect(result.captureSpans().lines.flatMap((line) => line.spans).some((span) => span.text.includes("auth.json"))).toBe(true)
    } finally {
      result.renderer.destroy()
    }
  })
})

describe("AuthModal subscription rows", () => {
  const account = (instanceId: string, displayLabel: string) => ({ instanceId, accountCorrelationId: `opaque-${instanceId}`, identity: displayLabel, displayLabel, expired: false, source: "oauth" as const })
  const option = (accounts: ReturnType<typeof account>[]) => ({
    id: "chatgpt" as const,
    label: "ChatGPT Subscription",
    kind: "subscription" as const,
    source: "oauth" as const,
    expired: false,
    loginMethod: "browser-auth" as const,
    modelSelectionAvailable: true,
    accounts,
    capabilityAccounts: [],
    group: "model" as const,
  })

  it.each([
    [1, "exhausted", "Usage exhausted"],
    [2, "exhausted", "Usage exhausted"],
    [1, "warning", "Usage low"],
  ] as const)("warns about usage with a valid login (%i accounts, %s)", async (count, providerStatus, label) => {
    const provider = option([account("one", "personal"), account("two", "work")].slice(0, count))
    const rows = buildAuthRows([provider], undefined, "New sessions", {
      kind: "available", profileId: "p", usageGeneration: 1, authorityIncarnation: "a", authorityRevision: 1,
      accounts: [{ providerId: provider.id, providerDisplayName: provider.label, accountCorrelationId: "opaque-one", providerStatus, modes: [] }],
    })
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() { return createComponent(AuthModal, { onAnswerLoginQuestion: noOp, view: { kind: "list" }, rows, cursor: 1, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp }) },
    }), { width: 80, height: 20 })
    try {
      await result.renderOnce()
      const status = result.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes(label))
      expect(status?.fg.equals(resolveTheme(flywheelTheme, "dark").warning)).toBe(true)
      expect(status?.text).not.toContain("✓")
    } finally {
      result.renderer.destroy()
    }
  })

  it("aligns providers and offers rename on their nested account rows", async () => {
    const singleton = { id: "anthropic_api" as const, label: "Anthropic API Key", kind: "singleton" as const, source: "stored_key" as const, expired: false, loginMethod: "api-key" as const, modelSelectionAvailable: true, accounts: [], capabilityAccounts: [], group: "model" as const }
    const rows = buildAuthRows([singleton, option([account("account-1", "personal"), account("account-2", "work")])])
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() { return createComponent(AuthModal, { onAnswerLoginQuestion: () => {}, view: { kind: "list" }, rows, cursor: 3, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp }) },
    }), { width: 80, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("└ personal")
      expect(frame).toContain("└ work")
      expect(frame).toContain("r rename")
      const lines = frame.split("\n")
      const singletonColumn = lines.find((line) => line.includes(singleton.label))?.indexOf(singleton.label)
      const groupedColumn = lines.find((line) => line.includes("ChatGPT Subscription"))?.indexOf("ChatGPT Subscription")
      const accountColumn = lines.find((line) => line.includes("personal"))?.indexOf("personal")
      expect(singletonColumn).toBeGreaterThanOrEqual(0)
      expect(groupedColumn).toBe(singletonColumn)
      expect(accountColumn ?? -1).toBeGreaterThan(groupedColumn ?? -1)
    } finally {
      result.renderer.destroy()
    }
  })

  it("renders one subscription as the compact provider row", async () => {
    const rows = buildAuthRows([option([account("account-1", "legacy")])])
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          view: { kind: "list" },
          rows,
          cursor: 1,
          inputPresentation: EMPTY_PRESENTATION,
          onSelect: noOp,
          onClose: noOp,
        })
      },
    }), { width: 80, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("ChatGPT Subscription")
      expect(frame).not.toContain("legacy")
      expect(frame).not.toContain("r rename")
      expect(frame).toContain("d disconnect · a add")
      expect(frame).toContain("enter provider settings")
      expect(frame).not.toContain("enter adjust models")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps account status visible when its label is long at width 40", async () => {
    const rows = buildAuthRows([option([
      account("account-1", "an extremely long personal account label"),
      account("account-2", "another account"),
    ])])
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {}, view: { kind: "list" }, rows, cursor: 2, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
      },
    }), { width: 40, height: 20 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame).toContain("Connected")
      expect(frame).not.toContain("extremely long personal account label")
    } finally {
      result.renderer.destroy()
    }
  })
})

describe("AuthModal controlled input", () => {
  it("keeps a long masked API key inside the modal frame", async () => {
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          view: { kind: "api-key-input", providerId: "anthropic_api", label: "Anthropic" },
          rows: [], cursor: 0, inputPresentation: { value: "*".repeat(120), cursor: 120, selection: null, preferredVisualColumn: null }, onSelect: noOp, onClose: noOp,
        })
      },
    }), { width: 60, height: 16 })
    try {
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Authentication › Anthropic")
      expect(result.captureCharFrame()).toContain("Paste the API key:")
      const inputLine = result.captureCharFrame().split("\n").find((line) => line.includes("****"))
      expect(inputLine?.match(/│/g)?.length).toBe(4)
      expect(result.captureCharFrame().replace(/[│\s]+/g, " ")).toContain("such as $CORP_KEY, to read the key from your environment")
    } finally {
      result.renderer.destroy()
    }
  })
})
