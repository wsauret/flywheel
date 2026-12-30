import { currentHeld } from "../../../../helpers/current-held.js"
import { describe, expect, it, mock } from "bun:test"
import { Redacted } from "effect"
import { createRoot } from "solid-js"
import type { AuthProviderStatus } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { ServerSuggestion } from "../../../../../src/protocol/auth/auth-login-protocol-types.js"
import type { FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import { createModalStack } from "../../../../../src/tui/components/modal-stack.js"
import { useAuthModal } from "../../../../../src/tui/hooks/overlays/modals/auth/use-auth-modal.js"
import { listFooter } from "../../../../../src/tui/modals/auth/auth-list-footer.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { recordedDispatch, runtimeDispatch, runtimeQuery, type DispatchAnswer } from "../../../../helpers/runtime-dispatch.js"
import { LOCAL_SIGN_IN } from "./auth-modal-test-harness.js"

const OLLAMA: AuthProviderStatus = { providerId: "ollama", kind: "singleton", source: "keyless", expired: false, modelCapable: true, loginMethod: "none", statusRank: 50, group: "model", displayName: "ollama", accounts: [], server: { id: "ollama", section: "local_providers", api: "chat-completions", removable: true } }
const REJECTED_BOX: AuthProviderStatus = { providerId: "rejected-local:box", kind: "singleton", source: "misconfigured", expired: false, modelCapable: false, loginMethod: "none", statusRank: 50, group: "model", displayName: "[local_providers.box] (rejected)", accounts: [], detail: "base_url must be an http(s) URL.", server: { id: "box", section: "local_providers", removable: true } }
/** A row of a [custom_providers] entry, with its key in the profile or without one. */
const corp = (stored: boolean): AuthProviderStatus => ({ providerId: "corp", kind: "singleton", source: stored ? "stored_key" : "unconfigured", expired: false, modelCapable: true, loginMethod: "api-key", statusRank: 50, group: "model", displayName: "corp", accounts: [], server: { id: "corp", section: "custom_providers", api: "responses", removable: !stored } })
const REFUSED_WITHOUT_KEY = { ok: false, error: "https://llm.corp.example/v1/models needs an API key (HTTP 401).", needsKey: true } as const

/** The auth modal over a fake runtime whose suggestion, add, and remove answers a test scripts. */
function createModal(providers: readonly AuthProviderStatus[], suggestion: Promise<ServerSuggestion>) {
  const showToast = mock((_toast: { message: string }) => {})
  const dispatch = mock((_request: FrontendMutation) => {})
  const add = mock<DispatchAnswer<"auth.server.add">>(async () => ({ ok: true, id: "ollama", baseUrl: "http://localhost:11434/v1", models: ["inkling-2-mini:latest"] }))
  const remove = mock<DispatchAnswer<"auth.server.remove">>(async () => ({ ok: true }))
  const modals = createModalStack()
  const modal = useAuthModal({
    refreshAuth: () => {},
    auth: () => currentHeld({
      providers,
      warnings: [],
      profile: { id: "default", displayName: "Default", source: "default", availableProfiles: [{ id: "default", displayName: "Default" }] },
      subscriptionSpendConsent: { kind: "available", profileId: "default", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
    }),
    modal: modals,
    renderModal: () => "mock-auth-modal",
    showToast,
    appService: { subscribe: () => () => {}, onLane: fakeLanes().onLane, dispatch: recordedDispatch(dispatch, runtimeDispatch({ "auth.server.add": add, "auth.server.remove": remove })), query: runtimeQuery({ serverSuggestion: () => suggestion }) },
    openBrowser: async () => true,
    signInPage: LOCAL_SIGN_IN,
    clipboard: { copy: async () => "clipboard", readImage: async () => null },
  })
  modal.openAuthModal()
  const moveTo = (kind: "add-server" | "provider") => { while (modal.authRows()[modal.authModalCursor()]?.kind !== kind) modals.input({ name: "down" }) }
  const sent = (type: FrontendMutation["type"]) => dispatch.mock.calls.flatMap(([request]) => request.type === type ? [request] : [])
  return { modal, modals, add, remove, sent, showToast, moveTo }
}

describe("auth modal Add server", () => {
  it("prefills the suggested server, adds it on Enter, shows its models, and returns to its row", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, sent, showToast, moveTo } = createModal([corp(true), OLLAMA], Promise.resolve({ address: "http://localhost:11434" }))
      moveTo("add-server")
      modals.input({ name: "return" })
      expect(modal.serverDialog()).toEqual({ kind: "address", phase: "searching", found: false })
      await Bun.sleep(0)
      expect(modal.serverDialog()).toEqual({ kind: "address", phase: "ready", found: true })
      expect(modal.authInputPresentation()).toMatchObject({ value: "http://localhost:11434", selection: { start: 0, end: 22 } })
      modals.input({ name: "return" })
      expect(modal.serverDialog()).toMatchObject({ phase: "checking" })
      await Bun.sleep(0)
      expect(sent("auth.server.add")).toEqual([{ type: "auth.server.add", address: "http://localhost:11434" }])
      expect(modal.serverDialog()).toEqual({ kind: "added", id: "ollama", baseUrl: "http://localhost:11434/v1", models: ["inkling-2-mini:latest"] })
      expect(showToast).not.toHaveBeenCalled()
      modals.input({ name: "return" })
      expect(modal.serverDialog()).toBeUndefined()
      expect(modal.authView().kind).toBe("list")
      expect(modal.authRows()[modal.authModalCursor()]).toMatchObject({ kind: "provider", option: { id: "ollama" } })
      dispose()
    })
  })

  it("clears the found line on edit and ignores Escape while checking the edited server", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, add, sent, moveTo } = createModal([], Promise.resolve({ address: "http://localhost:11434" }))
      add.mockResolvedValueOnce({ ok: true, id: "ollama", baseUrl: "http://localhost:11435/v1", models: [] })
      moveTo("add-server")
      modals.input({ name: "return" })
      await Bun.sleep(0)
      expect(modal.serverDialog()).toEqual({ kind: "address", phase: "ready", found: true })
      modals.input({ name: "right" })
      modals.input({ name: "backspace" })
      modals.paste("5")
      expect(modal.serverDialog()).toEqual({ kind: "address", phase: "ready", found: false })
      modals.input({ name: "return" })
      modals.input({ name: "escape" })
      expect(modal.serverDialog()).toMatchObject({ kind: "address", phase: "checking" })
      expect(sent("auth.server.add")).toEqual([{ type: "auth.server.add", address: "http://localhost:11435" }])
      await Bun.sleep(0)
      expect(modal.serverDialog()).toMatchObject({ kind: "added", baseUrl: "http://localhost:11435/v1" })
      dispose()
    })
  })

  it("replaces the suggestion with another address that the person types", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, moveTo } = createModal([], Promise.resolve({ address: "http://localhost:11434" }))
      moveTo("add-server")
      modals.input({ name: "return" })
      await Bun.sleep(0)
      for (const key of "gpu") modals.input({ name: key, sequence: key })
      expect(modal.authInputPresentation()).toMatchObject({ value: "gpu", selection: null })
      dispose()
    })
  })

  it("keeps what the person typed over a late suggestion", async () => {
    await createRoot(async (dispose) => {
      const { promise, resolve: answer } = Promise.withResolvers<ServerSuggestion>()
      const { modal, modals, moveTo } = createModal([], promise)
      moveTo("add-server")
      modals.input({ name: "return" })
      modals.paste("gpu:8000")
      answer({ address: "http://localhost:11434" })
      await Bun.sleep(0)
      expect(modal.authInputPresentation().value).toBe("gpu:8000")
      expect(modal.serverDialog()).toEqual({ kind: "address", phase: "ready", found: false })
      dispose()
    })
  })

  it("accepts a manual address after suggestion failure and clears a refused address's error on edit", async () => {
    await createRoot(async (dispose) => {
      const suggestion = Promise.withResolvers<ServerSuggestion>()
      const { modal, modals, add, moveTo, sent, showToast } = createModal([], suggestion.promise)
      add.mockResolvedValueOnce({ ok: false, error: "Could not connect to http://box:1/v1/models." })
      moveTo("add-server")
      modals.input({ name: "return" })
      suggestion.reject(new Error("Suggestion unavailable"))
      await Bun.sleep(0)
      expect(modal.serverDialog()).toEqual({ kind: "address", phase: "ready", found: false })
      expect(modal.authInputPresentation().value).toBe("")
      modals.paste("box:1")
      modals.input({ name: "return" })
      await Bun.sleep(0)
      expect(sent("auth.server.add")).toEqual([{ type: "auth.server.add", address: "box:1" }])
      expect(modal.serverDialog()).toEqual({ kind: "address", phase: "ready", found: false, error: "Could not connect to http://box:1/v1/models." })
      expect(showToast).not.toHaveBeenCalled()
      modals.paste("0")
      expect(modal.serverDialog()).toEqual({ kind: "address", phase: "ready", found: false })
      modals.input({ name: "escape" })
      expect(modal.serverDialog()).toBeUndefined()
      expect(modals.stack).toHaveLength(1)
      dispose()
    })
  })

  it("removes a local server's entry after d and y, and n cancels", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, sent, moveTo, showToast } = createModal([OLLAMA], Promise.resolve({ address: null }))
      moveTo("provider")
      modals.input({ name: "d" })
      expect(modal.serverDialog()).toEqual({ kind: "remove", server: { id: "ollama", section: "local_providers" }, label: "ollama", removing: false })
      expect(modal.disconnectConfirmation()).toBeUndefined()
      modals.input({ name: "n" })
      expect(modal.serverDialog()).toBeUndefined()
      modals.input({ name: "d" })
      modals.input({ name: "y" })
      await Bun.sleep(0)
      expect(sent("auth.server.remove")).toEqual([{ type: "auth.server.remove", id: "ollama", section: "local_providers" }])
      expect(sent("auth.account.disconnect")).toEqual([])
      expect(modal.serverDialog()).toBeUndefined()
      expect(showToast.mock.calls.map(([toast]) => toast.message)).toEqual(["Removed ollama"])
      dispose()
    })
  })

  it("removes a misconfigured local server's entry by its authored id", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, sent, moveTo } = createModal([REJECTED_BOX], Promise.resolve({ address: null }))
      moveTo("provider")
      modals.input({ name: "d" })
      expect(modal.serverDialog()).toEqual({ kind: "remove", server: { id: "box", section: "local_providers" }, label: "[local_providers.box] (rejected)", removing: false })
      modals.input({ name: "y" })
      await Bun.sleep(0)
      expect(sent("auth.server.remove")).toEqual([{ type: "auth.server.remove", id: "box", section: "local_providers" }])
      dispose()
    })
  })

  it("asks for the key in the same dialog, refuses a wrong one in place, and adds the typed address with the right one", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, add, moveTo, sent, showToast } = createModal([], Promise.resolve({ address: null }))
      const profile = { id: "default", displayName: "Default" }
      add.mockResolvedValueOnce(REFUSED_WITHOUT_KEY)
      add.mockResolvedValueOnce({ ok: false, error: "https://llm.corp.example/v1/models refused this API key (HTTP 401).", needsKey: true })
      add.mockResolvedValueOnce({ ok: false, error: "Flywheel could not save flywheel.toml: disk full" })
      add.mockResolvedValueOnce({ ok: true, id: "corp", baseUrl: "https://llm.corp.example/v1", models: ["corp-alias"] })
      moveTo("add-server")
      modals.input({ name: "return" })
      modals.paste("https://llm.corp.example")
      modals.input({ name: "return" })
      await Bun.sleep(0)
      expect(modal.serverDialog()).toEqual({ kind: "key", address: "https://llm.corp.example", profile, checking: false, answer: { text: REFUSED_WITHOUT_KEY.error, problem: false } })
      expect(modal.authInputPresentation().value).toBe("")

      modals.paste("wrong-key")
      expect(modal.authInputPresentation().value).toBe("*********")
      expect(modal.serverDialog()).toMatchObject({ kind: "key", answer: undefined })
      modals.input({ name: "return" })
      modals.input({ name: "escape" })
      expect(modal.serverDialog()).toMatchObject({ kind: "key", checking: true })
      await Bun.sleep(0)
      expect(modal.serverDialog()).toEqual({ kind: "key", address: "https://llm.corp.example", profile, checking: false, answer: { text: "https://llm.corp.example/v1/models refused this API key (HTTP 401).", problem: true } })
      expect(modal.authInputPresentation().value).toBe("")

      // A failure that is not about the key keeps the key, so Enter tries again.
      modals.paste("right-key")
      modals.input({ name: "return" })
      await Bun.sleep(0)
      expect(modal.serverDialog()).toMatchObject({ kind: "key", answer: { text: "Flywheel could not save flywheel.toml: disk full", problem: true } })
      modals.input({ name: "return" })
      await Bun.sleep(0)
      expect(modal.serverDialog()).toEqual({ kind: "added", id: "corp", baseUrl: "https://llm.corp.example/v1", models: ["corp-alias"] })

      const requests = sent("auth.server.add").map((request) => request.type === "auth.server.add" ? { address: request.address, profileId: request.profileId, key: request.apiKey && Redacted.value(request.apiKey) } : undefined)
      expect(requests).toEqual([
        { address: "https://llm.corp.example", profileId: undefined, key: undefined },
        { address: "https://llm.corp.example", profileId: "default", key: "wrong-key" },
        { address: "https://llm.corp.example", profileId: "default", key: "right-key" },
        { address: "https://llm.corp.example", profileId: "default", key: "right-key" },
      ])
      expect(JSON.stringify(sent("auth.server.add"))).not.toContain("right-key")
      expect(showToast).not.toHaveBeenCalled()
      dispose()
    })
  })

  it("returns from an empty key field to the typed address, and another address never gets the key", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, add, moveTo, sent } = createModal([], Promise.resolve({ address: null }))
      add.mockResolvedValueOnce(REFUSED_WITHOUT_KEY)
      moveTo("add-server")
      modals.input({ name: "return" })
      modals.paste("llm.corp.example")
      modals.input({ name: "return" })
      await Bun.sleep(0)
      modals.paste("k")
      modals.input({ name: "left" })
      expect(modal.serverDialog()).toMatchObject({ kind: "key" })
      modals.input({ name: "delete" })
      modals.input({ name: "left" })
      expect(modal.serverDialog()).toEqual({ kind: "address", phase: "ready", found: false })
      expect(modal.authInputPresentation().value).toBe("llm.corp.example")
      modals.paste(":8443")
      modals.input({ name: "return" })
      await Bun.sleep(0)
      expect(sent("auth.server.add").at(-1)).toEqual({ type: "auth.server.add", address: "llm.corp.example:8443" })
      dispose()
    })
  })

  it("reports an add whose modal closed meanwhile as a toast", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, add, moveTo, showToast } = createModal([], Promise.resolve({ address: null }))
      for (const answer of [REFUSED_WITHOUT_KEY, { ok: true, id: "ollama", baseUrl: "http://gpu:11434/v1", models: ["a", "b"] } as const]) {
        add.mockResolvedValueOnce(answer)
        modal.openAuthModal()
        moveTo("add-server")
        modals.input({ name: "return" })
        modals.paste("gpu:11434")
        modals.input({ name: "return" })
        modals.clear()
        expect(modal.serverDialog()).toBeUndefined()
        await Bun.sleep(0)
        expect(modal.serverDialog()).toBeUndefined()
      }
      expect(showToast.mock.calls.map(([toast]) => toast.message)).toEqual([REFUSED_WITHOUT_KEY.error, "Added ollama: 2 models at http://gpu:11434/v1"])
      dispose()
    })
  })

  it("disconnects a server with a key on d, and removes the entry of one without", async () => {
    await createRoot(async (dispose) => {
      const keyed = createModal([corp(true)], Promise.resolve({ address: null }))
      keyed.moveTo("provider")
      expect(listFooter(keyed.modal.authRows(), keyed.modal.authModalCursor())[0]).toBe("enter settings · r replace key · d disconnect")
      keyed.modals.input({ name: "r" })
      expect(keyed.modal.authView()).toMatchObject({ kind: "api-key-input", providerId: "corp" })
      keyed.modals.input({ name: "escape" })
      keyed.modals.input({ name: "d" })
      expect(keyed.modal.serverDialog()).toBeUndefined()
      expect(keyed.modal.disconnectConfirmation()).toMatchObject({ option: { id: "corp" } })

      const keyless = createModal([corp(false)], Promise.resolve({ address: null }))
      keyless.moveTo("provider")
      expect(listFooter(keyless.modal.authRows(), keyless.modal.authModalCursor())[0]).toBe("enter connect · d remove")
      keyless.modals.input({ name: "d" })
      expect(keyless.modal.disconnectConfirmation()).toBeUndefined()
      keyless.modals.input({ name: "y" })
      await Bun.sleep(0)
      expect(keyless.sent("auth.server.remove")).toEqual([{ type: "auth.server.remove", id: "corp", section: "custom_providers" }])
      dispose()
    })
  })
})
