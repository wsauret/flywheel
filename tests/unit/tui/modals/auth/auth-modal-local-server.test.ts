import { describe, expect, it, mock } from "bun:test"
import { createRoot } from "solid-js"
import type { AuthProviderStatus } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { LocalProviderSuggestion } from "../../../../../src/protocol/auth/auth-login-protocol-types.js"
import type { FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import { createModalStack } from "../../../../../src/tui/components/modal-stack.js"
import { useAuthModal } from "../../../../../src/tui/hooks/overlays/modals/auth/use-auth-modal.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { recordedDispatch, runtimeDispatch, runtimeQuery, type DispatchAnswer } from "../../../../helpers/runtime-dispatch.js"
import { LOCAL_SIGN_IN } from "./auth-modal-test-harness.js"

const OLLAMA: AuthProviderStatus = { providerId: "ollama", kind: "singleton", source: "keyless", expired: false, modelCapable: true, loginMethod: "none", statusRank: 50, group: "model", displayName: "ollama", accounts: [], localProviderId: "ollama" }
const REJECTED_BOX: AuthProviderStatus = { providerId: "rejected-local:box", kind: "singleton", source: "misconfigured", expired: false, modelCapable: false, loginMethod: "none", statusRank: 50, group: "model", displayName: "[local_providers.box] (rejected)", accounts: [], detail: "base_url must be an http(s) URL.", localProviderId: "box" }

/** The auth modal over a fake runtime whose suggestion, add, and remove answers a test scripts. */
function createModal(providers: readonly AuthProviderStatus[], suggestion: Promise<LocalProviderSuggestion>) {
  const showToast = mock((_toast: { message: string }) => {})
  const dispatch = mock((_request: FrontendMutation) => {})
  const add = mock<DispatchAnswer<"auth.local.add">>(async () => ({ ok: true, id: "ollama", baseUrl: "http://localhost:11434/v1", models: ["inkling-2-mini:latest"] }))
  const remove = mock<DispatchAnswer<"auth.local.remove">>(async () => ({ ok: true }))
  const modals = createModalStack()
  const modal = useAuthModal({
    auth: () => ({
      providers,
      warnings: [],
      profile: { id: "default", displayName: "Default", source: "default", availableProfiles: [{ id: "default", displayName: "Default" }] },
      subscriptionSpendConsent: { kind: "available", profileId: "default", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
    }),
    modal: modals,
    renderModal: () => "mock-auth-modal",
    showToast,
    appService: { subscribe: () => () => {}, onLane: fakeLanes().onLane, dispatch: recordedDispatch(dispatch, runtimeDispatch({ "auth.local.add": add, "auth.local.remove": remove })), query: runtimeQuery({ localProviderSuggestion: () => suggestion }) },
    openBrowser: async () => true,
    signInPage: LOCAL_SIGN_IN,
    clipboard: { copy: async () => "clipboard", readImage: async () => null },
  })
  modal.openAuthModal()
  const moveTo = (kind: "add-local" | "provider") => { while (modal.authRows()[modal.authModalCursor()]?.kind !== kind) modals.input({ name: "down" }) }
  const sent = (type: FrontendMutation["type"]) => dispatch.mock.calls.flatMap(([request]) => request.type === type ? [request] : [])
  return { modal, modals, add, remove, sent, showToast, moveTo }
}

describe("auth modal Add local server", () => {
  it("prefills the suggested server, adds it on Enter, and reports the id and model count", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, sent, showToast, moveTo } = createModal([], Promise.resolve({ address: "http://localhost:11434" }))
      moveTo("add-local")
      modals.input({ name: "return" })
      expect(modal.localServer()).toEqual({ kind: "add", phase: "searching", found: false })
      await Bun.sleep(0)
      expect(modal.localServer()).toEqual({ kind: "add", phase: "ready", found: true })
      expect(modal.authInputPresentation().value).toBe("http://localhost:11434")
      modals.input({ name: "return" })
      expect(modal.localServer()).toMatchObject({ phase: "checking" })
      await Bun.sleep(0)
      expect(sent("auth.local.add")).toEqual([{ type: "auth.local.add", address: "http://localhost:11434" }])
      expect(modal.localServer()).toBeUndefined()
      expect(showToast.mock.calls.map(([toast]) => toast.message)).toEqual(["Added ollama: 1 model at http://localhost:11434/v1"])
      expect(modal.authView().kind).toBe("list")
      dispose()
    })
  })

  it("clears the found line on edit and ignores Escape while checking the edited server", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, add, sent, moveTo, showToast } = createModal([], Promise.resolve({ address: "http://localhost:11434" }))
      add.mockResolvedValueOnce({ ok: true, id: "ollama", baseUrl: "http://localhost:11435/v1", models: [] })
      moveTo("add-local")
      modals.input({ name: "return" })
      await Bun.sleep(0)
      expect(modal.localServer()).toEqual({ kind: "add", phase: "ready", found: true })
      modals.input({ name: "backspace" })
      modals.paste("5")
      expect(modal.localServer()).toEqual({ kind: "add", phase: "ready", found: false })
      modals.input({ name: "return" })
      modals.input({ name: "escape" })
      expect(modal.localServer()).toMatchObject({ kind: "add", phase: "checking" })
      expect(sent("auth.local.add")).toEqual([{ type: "auth.local.add", address: "http://localhost:11435" }])
      await Bun.sleep(0)
      expect(modal.localServer()).toBeUndefined()
      expect(showToast.mock.calls.map(([toast]) => toast.message)).toEqual(["Added ollama: 0 models at http://localhost:11435/v1"])
      dispose()
    })
  })

  it("keeps what the person typed over a late suggestion", async () => {
    await createRoot(async (dispose) => {
      const { promise, resolve: answer } = Promise.withResolvers<LocalProviderSuggestion>()
      const { modal, modals, moveTo } = createModal([], promise)
      moveTo("add-local")
      modals.input({ name: "return" })
      modals.paste("gpu:8000")
      answer({ address: "http://localhost:11434" })
      await Bun.sleep(0)
      expect(modal.authInputPresentation().value).toBe("gpu:8000")
      expect(modal.localServer()).toEqual({ kind: "add", phase: "ready", found: false })
      dispose()
    })
  })

  it("accepts a manual address after suggestion failure and clears a refused address's error on edit", async () => {
    await createRoot(async (dispose) => {
      const suggestion = Promise.withResolvers<LocalProviderSuggestion>()
      const { modal, modals, add, moveTo, sent, showToast } = createModal([], suggestion.promise)
      add.mockResolvedValueOnce({ ok: false, error: "Could not connect to http://box:1/v1/models." })
      moveTo("add-local")
      modals.input({ name: "return" })
      suggestion.reject(new Error("Suggestion unavailable"))
      await Bun.sleep(0)
      expect(modal.localServer()).toEqual({ kind: "add", phase: "ready", found: false })
      expect(modal.authInputPresentation().value).toBe("")
      modals.paste("box:1")
      modals.input({ name: "return" })
      await Bun.sleep(0)
      expect(sent("auth.local.add")).toEqual([{ type: "auth.local.add", address: "box:1" }])
      expect(modal.localServer()).toEqual({ kind: "add", phase: "ready", found: false, error: "Could not connect to http://box:1/v1/models." })
      expect(showToast).not.toHaveBeenCalled()
      modals.paste("0")
      expect(modal.localServer()).toEqual({ kind: "add", phase: "ready", found: false })
      modals.input({ name: "escape" })
      expect(modal.localServer()).toBeUndefined()
      expect(modals.stack).toHaveLength(1)
      dispose()
    })
  })

  it("removes a local server's entry after d and y, and n cancels", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, sent, moveTo, showToast } = createModal([OLLAMA], Promise.resolve({ address: null }))
      moveTo("provider")
      modals.input({ name: "d" })
      expect(modal.localServer()).toEqual({ kind: "remove", id: "ollama", label: "ollama", removing: false })
      expect(modal.disconnectConfirmation()).toBeUndefined()
      modals.input({ name: "n" })
      expect(modal.localServer()).toBeUndefined()
      modals.input({ name: "d" })
      modals.input({ name: "y" })
      await Bun.sleep(0)
      expect(sent("auth.local.remove")).toEqual([{ type: "auth.local.remove", id: "ollama" }])
      expect(sent("auth.account.disconnect")).toEqual([])
      expect(modal.localServer()).toBeUndefined()
      expect(showToast.mock.calls.map(([toast]) => toast.message)).toEqual(["Removed ollama"])
      dispose()
    })
  })

  it("removes a misconfigured local server's entry by its authored id", async () => {
    await createRoot(async (dispose) => {
      const { modal, modals, sent, moveTo } = createModal([REJECTED_BOX], Promise.resolve({ address: null }))
      moveTo("provider")
      modals.input({ name: "d" })
      expect(modal.localServer()).toEqual({ kind: "remove", id: "box", label: "[local_providers.box] (rejected)", removing: false })
      modals.input({ name: "y" })
      await Bun.sleep(0)
      expect(sent("auth.local.remove")).toEqual([{ type: "auth.local.remove", id: "box" }])
      dispose()
    })
  })
})
