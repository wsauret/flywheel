/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { createSignal } from "solid-js"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
import type { AuthView } from "../../../../../src/tui/modals/auth/auth-modal-options.js"
import { maskedPresentation, type TextEditorPresentation } from "../../../../../src/tui/terminal/keymap/text-entry.js"

const [{ testRender }, { createComponent }, { ThemeProvider }, { AuthModal }] = await Promise.all([
  import("../../../../helpers/tui-render.js"),
  import("solid-js/web"),
  import("../../../../../src/tui/context/theme.js"),
  import("../../../../../src/tui/modals/auth/auth-modal.js"),
])

const noOp = (): void => {}
const EMPTY_PRESENTATION = { value: "", cursor: 0, selection: null, preferredVisualColumn: null } as const

// The views that a login in progress shows: the device code, and the browser page with its pasted code.
describe("AuthModal device-code view", () => {
  const url = "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234"
  const renderDeviceCode = async (userCode?: string) => {
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: () => {},
          view: { kind: "device-code", providerId: "xai", label: "Grok", ownerLabel: "Profile: Work · Account: Office", url, ...(userCode === undefined ? {} : { userCode }) },
          rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp,
        })
      },
    }), { width: 60, height: 14 })
    await result.renderOnce()
    return result
  }

  it("shows the complete provider link and waiting status without code controls when no code is supplied", async () => {
    const result = await renderDeviceCode()
    try {
      const frame = result.captureCharFrame()
      // Modal borders and wrapping may split the link across rows; the characters must all remain.
      expect(frame.replace(/[│\s]/g, "")).toContain(url)
      expect(frame).toContain("Waiting for authorization...")
      expect(frame).not.toContain("Enter code")
      expect(frame).not.toContain("c copy")
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps the code and copy control when a code is supplied", async () => {
    const result = await renderDeviceCode("ABCD-1234")
    try {
      const frame = result.captureCharFrame()
      expect(frame.replace(/[│\s]/g, "")).toContain(url)
      expect(frame).toContain("Enter code: ABCD-1234")
      expect(frame).toContain("Profile: Work · Account: Office")
      expect(frame).toContain("Waiting for authorization...")
      expect(frame).toContain("c copy code")
    } finally {
      result.renderer.destroy()
    }
  })
})

describe("AuthModal browser login view", () => {
  it("shows the whole sign-in page link and a field for the code that the page shows", async () => {
    const url = "https://claude.com/cai/oauth/authorize?code=true&client_id=client-id&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=state-value"
    const login = { kind: "browser-auth", providerId: "claude_agent_sdk", label: "Anthropic Subscription", url, returnMode: "manual" } as const
    const [view, setView] = createSignal<AuthView>(login)
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: noOp, get view() { return view() }, rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp })
      },
    }), { width: 60, height: 24 })
    try {
      await result.renderOnce()
      const frame = result.captureCharFrame()
      expect(frame.replace(/[│\s]/g, "")).toContain(url)
      expect(frame.replace(/[│\s]+/g, " ")).toContain("If the page shows a code, paste it here.")
      expect(frame.replace(/[│\s]+/g, " ")).toContain("copy the whole address from the address bar and paste it here")
      expect(frame).toContain("Code or address")
      expect(frame).toContain("enter finish login")
      setView({ ...login, submitted: true })
      await result.renderOnce()
      const after = result.captureCharFrame()
      expect(after).toContain("Finishing login…")
      // The field keeps its place, so nothing moves while the login is checked.
      expect(after.split("\n").slice(1)).toEqual(frame.split("\n").slice(1))
    } finally {
      result.renderer.destroy()
    }
  })

  it.each([["dark", 80], ["light", 80], ["dark", 40]] as const)("offers a login token beside the field in %s at width %d, with its count and the refusal in place", async (mode, width) => {
    const login = { kind: "browser-auth", providerId: "claude_agent_sdk", label: "Anthropic Subscription", url: "https://claude.com/authorize", token: { prefix: "made-up-", hint: "No browser here? Paste a made-up token instead." } } as const
    const [view, setView] = createSignal<AuthView>(login)
    const [presentation, setPresentation] = createSignal<TextEditorPresentation>(EMPTY_PRESENTATION)
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode,
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: noOp, get view() { return view() }, rows: [], cursor: 0, get inputPresentation() { return presentation() }, onSelect: noOp, onClose: noOp })
      },
    }), { width, height: 30 })
    const theme = resolveTheme(flywheelTheme, mode)
    const color = (text: string) => result.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes(text))?.fg
    const prose = () => result.captureCharFrame().replace(/[│\s]+/g, " ")
    try {
      await result.renderOnce()
      expect(prose()).toContain(login.token.hint)
      expect(color("No browser here?")?.equals(theme.textMuted)).toBe(true)
      expect(prose()).not.toContain("character")

      setPresentation({ ...EMPTY_PRESENTATION, value: "code#state", cursor: 10 })
      await result.renderOnce()
      expect(prose()).toContain("code#state")
      expect(prose()).not.toContain("character")

      setPresentation(maskedPresentation({ ...EMPTY_PRESENTATION, value: "x".repeat(108), cursor: 108 }))
      await result.renderOnce()
      expect(prose()).toContain("108 characters")
      expect(color("108 characters")?.equals(theme.textMuted)).toBe(true)
      expect(result.captureCharFrame()).not.toContain("x".repeat(8))

      setView({ ...login, refusal: "Claude refused this token." })
      setPresentation(EMPTY_PRESENTATION)
      await result.renderOnce()
      expect(prose()).toContain("Claude refused this token.")
      expect(color("Claude refused")?.equals(theme.error)).toBe(true)
      expect(prose()).toContain("Code or address")
      const refused = result.captureCharFrame().split("\n").slice(1)

      setView({ ...login, refusal: "Claude refused this token.", submitted: true })
      await result.renderOnce()
      expect(prose()).toContain("Finishing login…")
      expect(result.captureCharFrame().split("\n").slice(1)).toEqual(refused)
    } finally {
      result.renderer.destroy()
    }
  })

  it("keeps a refusal, the field, and the keys on an 80x24 screen beside the address that a Claude login prints", async () => {
    const refusal = "The Claude engine did not run, so Flywheel could not check this token. Nothing was stored. Run flywheel doctor to find the cause."
    const result = await testRender(() => createComponent(ThemeProvider, {
      mode: "dark",
      get children() {
        return createComponent(AuthModal, { onAnswerLoginQuestion: noOp, rows: [], cursor: 0, inputPresentation: EMPTY_PRESENTATION, onSelect: noOp, onClose: noOp,
          view: { kind: "browser-auth", providerId: "claude_agent_sdk", label: "Anthropic Subscription", ownerLabel: "Profile: Default", url: `https://claude.com/authorize?${"q".repeat(430)}`, token: { prefix: "made-up-", hint: "No browser here? Paste a made-up token instead." }, refusal } })
      },
    }), { width: 80, height: 24 })
    try {
      await result.renderOnce()
      const prose = result.captureCharFrame().replace(/[│\s]+/g, " ")
      expect(prose).toContain(refusal)
      expect(prose).toContain("Code or address")
      expect(prose).toContain("enter finish login")
    } finally {
      result.renderer.destroy()
    }
  })
})
