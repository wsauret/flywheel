import { beforeEach, describe, expect, it } from "bun:test"
import { Redacted } from "effect"
import { createRoot } from "solid-js"
import { isConfigured, statusText } from "../../../../../src/tui/modals/auth/auth-modal-options.js"
import { signInPage } from "../../../../../src/tui/terminal-attach.js"
import { browserLoginPage } from "../../../../helpers/browser-login-return.js"
import type { RuntimeAuthLoginResult } from "../../../../../src/protocol/auth/auth-login-protocol-types.js"
import {
  clearMocks,
  COPILOT_PROMPT,
  createModal,
  flush,
  providerOptions,
  rowIndexOf,
  runtimeAnswer,
  runtimeLogin,
  setAuthStatuses,
} from "./auth-modal-test-harness.js"
import { FREE_PLAN_REPLACE_QUESTION } from "../../../../../src/infra/providers/llm/access/free-plan-accounts.js"
import { keptFreePlanMessage } from "../../../../../src/protocol/client/auth-login.js"

/** Opens the modal on the unconfigured Copilot row and waits for the flow's
 *  own question, which the runtime asks first. */
async function openCopilotPrompt(modal: ReturnType<typeof createModal>["modal"]): Promise<void> {
  modal.openAuthModal()
  modal.selectProvider(rowIndexOf(modal, "github_copilot"))
  for (let i = 0; i < 5 && modal.authView().kind !== "login-prompt"; i++) await Bun.sleep(0)
}

/** A browser login whose field also takes a login token, which only its prefix tells from a code. */
const TOKEN_LOGIN = { kind: "browser", operationId: "login", providerId: "chatgpt", authorizeUri: "https://auth.example/authorize", token: { prefix: "made-up-", hint: "Paste a made-up token instead." } } as const
/** The view of {@link TOKEN_LOGIN} while its field is open. */
const OPEN_FIELD = { kind: "browser-auth", providerId: "chatgpt", label: "ChatGPT Subscription", ownerLabel: "Profile: Default", url: TOKEN_LOGIN.authorizeUri, token: TOKEN_LOGIN.token } as const

describe("useAuthModal", () => {
  beforeEach(clearMocks)

  it("skips headings in both directions and closes the provider list on Escape", () => {
    createRoot((dispose) => {
      try {
        const { modal, modals } = createModal()
        modal.openAuthModal()
        expect(modals.stack).toHaveLength(1)
        expect(modal.authRows()[modal.authModalCursor()]).toMatchObject({ kind: "provider", option: { id: "anthropic_api" } })
        modals.input({ name: "up" })
        expect(modal.authRows()[modal.authModalCursor()]?.kind).toBe("profile")

        // Up from the profile row wraps to the last provider, skipping headings.
        modals.input({ name: "up" })
        let row = modal.authRows()[modal.authModalCursor()]
        expect(row?.kind).toBe("add-server")

        // Down from the last provider wraps to the profile row, then the first provider.
        modals.input({ name: "down" })
        modals.input({ name: "down" })
        row = modal.authRows()[modal.authModalCursor()]
        expect(row?.kind === "provider" && row.option.id).toBe("anthropic_api")
        modals.input({ name: "escape" })
        expect(modals.stack).toHaveLength(0)
      } finally {
        dispose()
      }
    })
  })

  it("a stored credential that needs attention renders as warning and unconfigured", () => {
    setAuthStatuses({ providerId: "anthropic_api", source: "invalid" })
    createRoot((dispose) => {
      const { modal } = createModal()
      modal.openAuthModal()
      const anthropic = providerOptions(modal)[0]!
      expect(statusText(anthropic)).toBe("Needs attention")
      expect(isConfigured(anthropic)).toBe(false)
      dispose()
    })
  })

  it("a terminal attached through the relay opens the sign-in page here and sends its return to the runtime", async () => {
    setAuthStatuses({ providerId: "chatgpt", source: "oauth", expired: true })
    const { authorizeUri, address } = await browserLoginPage()
    runtimeLogin.mockResolvedValueOnce({ kind: "browser", operationId: "login", providerId: "chatgpt", authorizeUri })
    await createRoot(async (dispose) => {
      const opened: string[] = []
      let response: Promise<Response> | undefined
      try {
        const { modal, modals, sent } = createModal("default", undefined, { signInPage: signInPage({ kind: "relay" }), openBrowser: async (url) => {
          opened.push(url)
          response = fetch(address)
          return (await response).ok
        } })
        modal.openAuthModal()
        modal.selectProvider(rowIndexOf(modal, "chatgpt"))
        modals.input({ name: "r" })
        await flush()
        expect(sent("auth.login")).toEqual([{ type: "auth.login", providerId: "chatgpt", profileId: "default" }])
        expect(modal.authView()).toMatchObject({ kind: "browser-auth", url: authorizeUri, returnMode: "automatic" })
        expect(opened).toEqual([authorizeUri])
        expect((await response)?.ok).toBe(true)
        expect(sent("auth.login.complete").map(({ operationId, input }) => [operationId, Redacted.value(input)])).toEqual([["login", address]])
      } finally {
        dispose()
      }
    })
  })

  it("reconnects expired ChatGPT with r and sends the pasted code to that login", async () => {
    setAuthStatuses({ providerId: "chatgpt", source: "oauth", expired: true })
    const { authorizeUri, address } = await browserLoginPage()
    runtimeLogin.mockResolvedValueOnce({ kind: "browser", operationId: "chatgpt-operation", providerId: "chatgpt", authorizeUri })
    await createRoot(async (dispose) => {
      const { modal, modals, sent } = createModal()
      modal.openAuthModal()
      const chatgpt = providerOptions(modal).find((option) => option.id === "chatgpt")!
      expect(statusText(chatgpt)).toBe("Expired")
      expect(isConfigured(chatgpt)).toBe(true)
      modal.selectProvider(rowIndexOf(modal, "chatgpt"))
      expect(modal.authView().kind).toBe("provider-settings")
      modals.input({ name: "r" })
      await flush()
      expect(sent("auth.login")).toEqual([{ type: "auth.login", providerId: "chatgpt", profileId: "default", openBrowser: true }])
      expect(sent("auth.account.disconnect")).toEqual([])
      expect(modal.authView()).toMatchObject({ kind: "browser-auth", url: authorizeUri })
      await expect(fetch(address)).rejects.toMatchObject({ code: "ECONNREFUSED" })
      modals.paste("  code-from-the-page#state  ")
      modals.input({ name: "return" })
      await flush()
      const completion = sent("auth.login.complete")
      expect(completion.map(({ operationId }) => operationId)).toEqual(["chatgpt-operation"])
      expect(completion.map(({ input }) => Redacted.value(input))).toEqual(["code-from-the-page#state"])
      dispose()
    })
  })

  it("hides a login token, reopens the field with each refusal, and connects with the next token in the same login (PI-MODEL-112)", async () => {
    runtimeLogin.mockResolvedValueOnce(TOKEN_LOGIN)
    await createRoot(async (dispose) => {
      const { modal, modals, sent, settle, showToast, refuse } = createModal()
      modal.openAuthModal()
      modal.selectProvider(rowIndexOf(modal, "chatgpt"))
      await flush()
      expect(modal.authView()).toMatchObject({ kind: "browser-auth", token: TOKEN_LOGIN.token })

      modals.paste(" made-up-first\n")
      expect(modal.authInputPresentation()).toMatchObject({ value: "*".repeat(14), masked: true })
      modals.input({ name: "return" })
      await flush()
      expect(modal.authView()).toMatchObject({ submitted: true })
      expect(modal.authInputPresentation().value).toBe("")

      refuse({ kind: "input-refused", operationId: "another-login", providerId: "chatgpt", message: "Not this one.", attempt: 1 })
      await flush()
      expect(modal.authView()).toMatchObject({ submitted: true })
      for (const [attempt, input] of [[1, "made-up-second"], [2, "made-up-third"]] as const) {
        // The same reason again is a new refusal.
        refuse({ kind: "input-refused", operationId: "login", providerId: "chatgpt", message: "Claude refused this token.", attempt })
        await flush()
        expect(modal.authView()).toEqual({ ...OPEN_FIELD, refusal: "Claude refused this token." })
        expect(modal.authInputPresentation().value).toBe("")
        modals.paste(input)
        modals.input({ name: "return" })
        await flush()
        expect(modal.authView()).toMatchObject({ submitted: true })
      }
      expect(sent("auth.login.complete").map(({ operationId, input }) => [operationId, Redacted.value(input)])).toEqual([["login", "made-up-first"], ["login", "made-up-second"], ["login", "made-up-third"]])
      expect(sent("auth.login.cancel")).toEqual([])
      expect(showToast).not.toHaveBeenCalled()

      settle({ kind: "completed", operationId: "login", providerId: "chatgpt" })
      await flush()
      expect(modal.authView().kind).toBe("list")
      expect(showToast.mock.calls).toEqual([[{ message: "Connected to ChatGPT Subscription.", variant: "success" }]])
      dispose()
    })
  })

  it("accepts a login that the browser finishes after a refused token, and stops one that the person leaves", async () => {
    for (const end of ["browser", "escape"] as const) {
      runtimeLogin.mockResolvedValueOnce(TOKEN_LOGIN)
      await createRoot(async (dispose) => {
        const { modal, modals, sent, settle, refuse, showToast } = createModal()
        modal.openAuthModal()
        modal.selectProvider(rowIndexOf(modal, "chatgpt"))
        await flush()
        modals.paste("made-up-first")
        modals.input({ name: "return" })
        await flush()
        refuse({ kind: "input-refused", operationId: "login", providerId: "chatgpt", message: "Claude refused this token.", attempt: 1 })
        await flush()
        modals.paste("made-up-second")
        if (end === "browser") settle({ kind: "completed", operationId: "login", providerId: "chatgpt" })
        else modals.input({ name: "escape" })
        await flush()
        expect(sent("auth.login.complete")).toHaveLength(1)
        expect(sent("auth.login.cancel")).toHaveLength(end === "browser" ? 0 : 1)
        expect(modals.stack).toHaveLength(end === "browser" ? 1 : 0)
        expect(showToast).toHaveBeenCalledTimes(end === "browser" ? 1 : 0)
        // The draft of the closed field does not reach the next one.
        expect(modal.authInputPresentation().value).toBe("")
        dispose()
      })
    }
  })

  it("shows a code, hides a login token until the field is empty, and hides nothing where a login takes no token", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals } = createModal()
      modal.openAuthModal()
      const open = async (login: Extract<RuntimeAuthLoginResult, { kind: "browser" }>) => {
        runtimeLogin.mockResolvedValueOnce(login)
        modal.openAuthModal()
        modal.selectProvider(rowIndexOf(modal, "chatgpt"))
        await flush()
      }
      await open(TOKEN_LOGIN)
      modals.paste("code#state")
      expect(modal.authInputPresentation()).toEqual({ value: "code#state", cursor: 10, selection: null, preferredVisualColumn: null })
      modals.input({ name: "u", ctrl: true })
      modals.paste("made-up-token")
      expect(modal.authInputPresentation().value).toBe("*".repeat(13))
      // Without its first character the text no longer starts like a token.
      modals.input({ name: "home" })
      modals.input({ name: "delete" })
      expect(modal.authInputPresentation().value).toBe("*".repeat(12))
      modals.input({ name: "k", ctrl: true })
      modals.paste("code")
      expect(modal.authInputPresentation().value).toBe("code")

      const { token: _token, ...codeOnly } = TOKEN_LOGIN
      await open(codeOnly)
      modals.paste("made-up-token")
      expect(modal.authInputPresentation().value).toBe("made-up-token")
      dispose()
    })
  })

  it("answers Copilot, shows repeated progress once, and waits for settlement", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, sent, settle, showToast, clipboard, progress } = createModal()
      await openCopilotPrompt(modal)
      expect(modal.authView()).toMatchObject({ kind: "login-prompt", providerId: "github_copilot", label: "Copilot Subscription", prompt: COPILOT_PROMPT })

      modals.input({ name: "return" })
      await flush()
      expect(sent("auth.login.answer")).toEqual([{ type: "auth.login.answer", providerId: "github_copilot", operationId: "copilot-operation", answer: "" }])
      expect(modal.authView()).toMatchObject({ kind: "device-code", userCode: "COPI-LOT1", url: "https://github.com/login/device" })
      expect(clipboard.copy).toHaveBeenCalledWith("COPI-LOT1")
      expect(showToast).toHaveBeenLastCalledWith({ message: "Code copied to clipboard", variant: "info" })
      clipboard.copy.mockImplementationOnce(async () => "tmux")
      modals.input({ name: "c" })
      await flush()
      expect(showToast).toHaveBeenLastCalledWith({ message: "Code copied to the tmux buffer", variant: "info" })
      expect(sent("auth.refresh")).toEqual([])

      showToast.mockClear()

      progress({ kind: "progress", operationId: "copilot-operation", providerId: "github_copilot", message: "Exchanging for Copilot token..." })
      await flush()
      progress({ kind: "progress", operationId: "copilot-operation", providerId: "github_copilot", message: "Exchanging for Copilot token..." })
      await flush()
      expect(showToast.mock.calls).toEqual([[{ message: "Exchanging for Copilot token...", variant: "info" }]])
      expect(modal.authView().kind).toBe("device-code")

      settle({ kind: "completed", operationId: "copilot-operation", providerId: "github_copilot" })
      await flush()
      expect(modal.authView().kind).toBe("list")
      expect(showToast).toHaveBeenLastCalledWith({ message: "Connected to Copilot Subscription.", variant: "success" })
      dispose()
    })
  })

  it("reports a Copilot login that the runtime settles as failed", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, showToast, settle } = createModal()
      await openCopilotPrompt(modal)
      modals.input({ name: "return" })
      await flush()
      settle({ kind: "failed", operationId: "copilot-operation", providerId: "github_copilot", message: "refresh failed" })
      await flush()

      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: "Copilot Subscription login failed: refresh failed", variant: "error" }))
      expect(showToast.mock.calls.some(([toast]) => toast.message === "Connected to Copilot Subscription.")).toBe(false)
      dispose()
    })
  })

  it("asks the runtime's replace question after sign-in: return replaces, escape keeps the free account and stores nothing (PI-MODEL-069)", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, showToast, sent, ask } = createModal()
      await openCopilotPrompt(modal)
      modals.input({ name: "return" })
      await flush()
      const answered = Promise.withResolvers<{ kind: "completed"; providerId: string }>()
      runtimeAnswer.mockImplementationOnce(() => answered.promise)
      ask({ kind: "confirmation", operationId: "copilot-operation", providerId: "github_copilot", message: FREE_PLAN_REPLACE_QUESTION })
      await flush()
      expect(modal.authView()).toMatchObject({ kind: "login-confirmation", message: FREE_PLAN_REPLACE_QUESTION, choice: "replace" })

      modals.input({ name: "return" })
      await flush()
      expect(sent("auth.login.answer").at(-1)).toEqual({ type: "auth.login.answer", providerId: "github_copilot", operationId: "copilot-operation", answer: "confirm" })
      // The replacement runs in the runtime; the question shows that it does and takes no second answer.
      expect(modal.authView()).toMatchObject({ kind: "login-confirmation", submitting: true })
      modals.input({ name: "return" })
      answered.resolve({ kind: "completed", providerId: "github_copilot" })
      await flush()
      expect(sent("auth.login.answer").filter(({ answer }) => answer === "confirm")).toHaveLength(1)
      expect(modal.authView().kind).toBe("list")
      expect(showToast).toHaveBeenLastCalledWith({ message: "Connected to Copilot Subscription.", variant: "success" })
      dispose()
    })
    await createRoot(async (dispose) => {
      const { modal, modals, showToast, sent, ask } = createModal()
      await openCopilotPrompt(modal)
      modals.input({ name: "return" })
      await flush()
      ask({ kind: "confirmation", operationId: "copilot-operation", providerId: "github_copilot", message: FREE_PLAN_REPLACE_QUESTION })
      await flush()

      modals.input({ name: "escape" })
      await flush()
      expect(sent("auth.login.cancel")).toEqual([{ type: "auth.login.cancel", operationId: "copilot-operation" }])
      expect(sent("auth.login.answer").filter(({ answer }) => answer === "confirm")).toEqual([])
      expect(showToast).toHaveBeenLastCalledWith({ message: keptFreePlanMessage("Copilot Subscription"), variant: "info" })
      dispose()
    })
  })

  it("stops the runtime's Copilot flow when the modal closes, and ignores its later settlement", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, showToast, sent, settle } = createModal()
      await openCopilotPrompt(modal)
      modals.input({ name: "return" })
      await flush()
      modal.closeAuthModal()
      expect(sent("auth.login.cancel")).toEqual([{ type: "auth.login.cancel", operationId: "copilot-operation" }])
      showToast.mockClear()

      settle({ kind: "completed", operationId: "copilot-operation", providerId: "github_copilot" })
      await flush()
      expect(modals.stack).toHaveLength(0)
      expect(showToast).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("rejects an empty key and sends the sanitized, redacted key to the displayed profile", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, sent, showToast } = createModal("work")
      modal.openAuthModal()
      const anthropic = providerOptions(modal)[0]!
      expect(statusText(anthropic)).toBe("Not connected")
      expect(isConfigured(anthropic)).toBe(false)

      modal.selectProvider(rowIndexOf(modal, "anthropic_api"))
      expect(modal.authView().kind).toBe("api-key-input")
      modals.input({ name: "return" })
      expect(sent("auth.login")).toEqual([])

      const handled = modals.paste("sk-ant-\npasted\tkey")
      expect(handled).toBe(true)
      expect(modal.apiKeyDraft()).toBe("sk-ant-pastedkey")
      modals.input({ name: "return" })
      await flush()

      expect(sent("auth.account.disconnect")).toEqual([])
      expect(sent("auth.login")).toHaveLength(1)
      const [login] = sent("auth.login")
      expect(login).toMatchObject({ type: "auth.login", providerId: "anthropic_api", profileId: "work" })
      expect(login?.apiKey === undefined ? undefined : Redacted.value(login.apiKey)).toBe("sk-ant-pastedkey")
      expect(sent("auth.refresh")).toEqual([])
      expect(showToast).toHaveBeenCalledWith({ message: "Anthropic API Key API key saved", variant: "success" })
      expect(modal.authView().kind).toBe("list")

      modal.selectProvider(rowIndexOf(modal, "anthropic_api"))
      modals.paste("$CORP_KEY")
      modals.input({ name: "return" })
      await flush()
      expect(showToast).toHaveBeenLastCalledWith({ message: "Anthropic API Key API key saved as $CORP_KEY", variant: "success" })
      dispose()
    })
  })

  it("shows the refusal, keeps the key entry open and clears its draft on close", async () => {
    runtimeLogin.mockImplementation(async (request) => ({ kind: "failed", providerId: request.providerId, message: "invalid key" }))
    await createRoot(async (dispose) => {
      try {
        const { modal, modals, showToast } = createModal()
        modal.openAuthModal()
        modal.selectProvider(rowIndexOf(modal, "anthropic_api"))
        modals.input({ name: "x", sequence: "x" })
        modals.input({ name: "return" })
        await flush()
        expect(showToast).toHaveBeenCalledWith({ message: "API key save failed: invalid key", variant: "error" })
        expect(modal.authView().kind).toBe("api-key-input")
        expect(modal.apiKeyDraft()).toBe("x")
        modal.closeAuthModal()
        expect(modal.apiKeyDraft()).toBe("")
      } finally {
        dispose()
      }
    })
  })

  it("selects an account rename draft after a different prior auth draft", async () => {
    setAuthStatuses({ providerId: "chatgpt", source: "oauth", accounts: [
      { instanceId: "account-1", accountCorrelationId: "opaque-1", identity: "one@example.com", displayLabel: "one@example.com", label: "Personal", expired: false, source: "oauth" },
      { instanceId: "account-2", accountCorrelationId: "opaque-2", identity: "two@example.com", displayLabel: "two@example.com", expired: false, source: "oauth" },
    ] })
    await createRoot(async (dispose) => {
      const { modal, modals } = createModal()
      await openCopilotPrompt(modal)
      modals.input({ name: "x", raw: "x" })
      modals.input({ name: "escape" })
      while (modal.authRows()[modal.authModalCursor()]?.kind !== "account") modals.input({ name: "down" })
      modals.input({ name: "r" })
      expect(modal.authInputPresentation()).toMatchObject({ value: "Personal", cursor: 8, selection: { start: 0, end: 8 } })
      modals.input({ name: "N", raw: "N" })
      expect(modal.authInputPresentation()).toMatchObject({ value: "N", cursor: 1, selection: null })
      dispose()
    })
  })

  it("selects a profile rename draft after a different prior auth draft", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals } = createModal()
      await openCopilotPrompt(modal)
      modals.input({ name: "x", raw: "x" })
      modals.input({ name: "escape" })
      // Cancelling the prompt returns to the Copilot row; the profile row is the first.
      for (let step = 0; step < 20 && modal.authRows()[modal.authModalCursor()]?.kind !== "profile"; step++) modals.input({ name: "up" })
      modals.input({ name: "r" })
      expect(modal.authInputPresentation()).toMatchObject({ value: "Default", cursor: 7, selection: { start: 0, end: 7 } })
      modals.input({ name: "N", raw: "N" })
      expect(modal.authInputPresentation()).toMatchObject({ value: "N", cursor: 1, selection: null })
      dispose()
    })
  })

  it("reports a rename failure after the frame has closed", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, runtime, showToast } = createModal()
      modal.openAuthModal()
      modals.input({ name: "up" })
      modals.input({ name: "r" })
      modals.paste("New name")
      runtime["auth.profile.rename"].mockRejectedValueOnce(new Error("disk unavailable"))
      modal.closeAuthModal()
      await flush()
      expect(modals.stack).toHaveLength(0)
      expect(showToast).toHaveBeenCalledWith({ message: "disk unavailable", variant: "error" })
      dispose()
    })
  })

  it("SuperGrok starts directly with a complete link and does not copy a code", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, clipboard } = createModal()
      modal.openAuthModal()
      modal.selectProvider(rowIndexOf(modal, "supergrok"))
      await flush()
      expect(modal.authView()).toMatchObject({ kind: "device-code", providerId: "supergrok", url: "https://accounts.x.ai/oauth2/device?user_code=ABCD-1234" })
      expect(modal.authView()).not.toHaveProperty("userCode")
      modals.input({ name: "c" })
      expect(clipboard.copy).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("starts ChatGPT in the browser and ignores a late failure after Escape", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, showToast, sent, settle } = createModal()
      modal.openAuthModal()
      modal.selectProvider(rowIndexOf(modal, "chatgpt"))
      await flush()
      expect(modal.authView().kind).toBe("browser-auth")
      expect(sent("auth.login")).toEqual([{ type: "auth.login", providerId: "chatgpt", profileId: "default", openBrowser: true }])
      expect(sent("auth.login.cancel")).toEqual([])
      // Escape closes the whole modal and stops the runtime's flow; the
      // left arrow is the in-modal path back to the provider list.
      modals.input({ name: "escape" })
      expect(sent("auth.login.cancel")).toEqual([{ type: "auth.login.cancel", operationId: "chatgpt-operation" }])
      expect(modals.stack.length).toBe(0)
      settle({ kind: "failed", operationId: "chatgpt-operation", providerId: "chatgpt", message: "network down" })
      await flush()
      expect(showToast).not.toHaveBeenCalled()
      expect(modals.stack).toHaveLength(0)
      dispose()
    })
  })

  it("a backdrop-style raw clear cancels the live login attempt", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, showToast, sent } = createModal()
      modal.openAuthModal()
      modal.selectProvider(rowIndexOf(modal, "chatgpt"))
      await flush()
      expect(modal.authView().kind).toBe("browser-auth")
      // The backdrop click path calls the stack's raw clear, bypassing
      // closeAuthModal; the entry's onClose must still stop the flow.
      modals.clear()
      expect(sent("auth.login.cancel")).toEqual([{ type: "auth.login.cancel", operationId: "chatgpt-operation" }])
      await flush()
      expect(showToast).not.toHaveBeenCalled()
      dispose()
    })
  })
})

// Attempt correlation: a login's answer or settlement may only mutate state,
// toast, or navigate while its attempt is still the current one. The fake
// runtime answers each login with its own operation, and a test settles it on
// demand, as a runtime that finishes late does.
describe("useAuthModal attempt correlation", () => {
  beforeEach(clearMocks)

  /** Answers each ChatGPT login with a browser step of a fresh operation. */
  function numberedChatGPTOperations(): void {
    let count = 0
    runtimeLogin.mockImplementation(async (request) => ({ kind: "browser", operationId: `chatgpt-${++count}`, providerId: request.providerId, authorizeUri: "https://auth.test" }))
  }

  const completed = (operationId: string) => ({ kind: "completed" as const, operationId, providerId: "chatgpt" })

  it("a cancelled login that settles late produces no side effects", async () => {
    numberedChatGPTOperations()
    await createRoot(async (dispose) => {
      const { modal, modals, showToast, settle, sent } = createModal()
      modal.openAuthModal()
      modal.selectProvider(rowIndexOf(modal, "chatgpt"))
      await flush()
      expect(modal.authView().kind).toBe("browser-auth")

      // The left arrow returns to the provider list, which stops the runtime's flow.
      modals.input({ name: "left" })
      expect(modal.authView().kind).toBe("list")
      expect(sent("auth.login.cancel")).toEqual([{ type: "auth.login.cancel", operationId: "chatgpt-1" }])
      showToast.mockClear()

      settle(completed("chatgpt-1"))
      await flush()
      expect(showToast).not.toHaveBeenCalled()
      expect(modals.stack.length).toBe(1)
      dispose()
    })
  })

  it("a superseded login cannot apply; only the current attempt's settlement does", async () => {
    numberedChatGPTOperations()
    await createRoot(async (dispose) => {
      const { modal, showToast, settle } = createModal()
      modal.openAuthModal()
      modal.selectProvider(rowIndexOf(modal, "chatgpt"))
      await flush()
      modal.selectProvider(rowIndexOf(modal, "chatgpt"))
      await flush()

      settle(completed("chatgpt-1"))
      await flush()
      expect(showToast).not.toHaveBeenCalled()
      expect(modal.authView().kind).toBe("browser-auth")

      settle(completed("chatgpt-2"))
      await flush()
      expect(showToast).toHaveBeenCalledWith({ message: "Connected to ChatGPT Subscription.", variant: "success" })
      expect(modal.authView().kind).toBe("list")
      dispose()
    })
  })

  it("a login answer that arrives after the attempt ended cannot change the view, and stops its flow", async () => {
    const answer = Promise.withResolvers<RuntimeAuthLoginResult>()
    runtimeLogin.mockImplementation(() => answer.promise)
    await createRoot(async (dispose) => {
      try {
        const { modal, modals, sent } = createModal()
        modal.openAuthModal()
        modal.selectProvider(rowIndexOf(modal, "chatgpt"))
        await flush()

        modals.input({ name: "escape" })
        answer.resolve({ kind: "browser", operationId: "late", providerId: "chatgpt", authorizeUri: "https://auth.test" })
        await flush()
        expect(modals.stack).toHaveLength(0)
        expect(modal.authView().kind).toBe("list")
        expect(sent("auth.login.cancel")).toEqual([{ type: "auth.login.cancel", operationId: "late" }])
      } finally {
        dispose()
      }
    })
  })

  it("a replacement modal detaches auth and cancels its in-flight login", async () => {
    numberedChatGPTOperations()
    await createRoot(async (dispose) => {
      const { modal, modals, showToast, settle, sent } = createModal()
      modal.openAuthModal()
      modal.selectProvider(rowIndexOf(modal, "chatgpt"))
      await flush()

      const newer = modals.replace("newer-modals")
      expect(sent("auth.login.cancel")).toEqual([{ type: "auth.login.cancel", operationId: "chatgpt-1" }])
      showToast.mockClear()
      settle(completed("chatgpt-1"))
      await flush()

      expect(newer.isOpen()).toBe(true)
      expect(modals.stack).toHaveLength(1)
      expect(showToast).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("disconnect sends the profile the modal shows, and a refusal names the provider", async () => {
    setAuthStatuses({ providerId: "anthropic_api", source: "stored_key" })
    await createRoot(async (dispose) => {
      const { modal, modals, showToast, runtime, sent } = createModal()
      runtime["auth.account.disconnect"].mockImplementationOnce(async () => ({ ok: false, error: "file locked" }))
      modal.openAuthModal()
      modals.input({ name: "d" })
      modals.input({ name: "y" })
      for (let i = 0; i < 10 && showToast.mock.calls.length === 0; i++) await Bun.sleep(0)

      expect(sent("auth.account.disconnect")).toEqual([{ type: "auth.account.disconnect", providerId: "anthropic_api", profileId: "default" }])
      expect(showToast).toHaveBeenCalledWith({ message: "Anthropic API Key disconnect failed: file locked", variant: "error" })
      dispose()
    })
  })
})
