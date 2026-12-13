import { describe, expect, it, mock } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { createModalStack } from "../../../../../../../src/tui/components/modal-stack.js"
import type { FrontendEvent, MutationResult } from "../../../../../../../src/protocol/runtime/app-service-types.js"
import { runtimeDispatch, runtimeQuery } from "../../../../../../helpers/runtime-dispatch.js"
import { fakeLanes } from "../../../../../../helpers/fake-lanes.js"
import type { RuntimeAuthProfileSelectMutation } from "../../../../../../../src/protocol/auth/auth-profile-selection-protocol-types.js"
import { authStatusCursor, type RuntimeAuthView } from "../../../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { useProfileModal, type ProfileModalHook } from "../../../../../../../src/tui/hooks/overlays/modals/profile/use-profile-modal.js"
import { createAuthProfileSelection } from "../../../../../../../src/tui/hooks/overlays/modals/profile/auth-profile-selection.js"

function authView(overrides: Partial<RuntimeAuthView["profile"]> = {}): RuntimeAuthView {
  return {
    providers: [],
    warnings: [],
    authFilePath: "/profiles/default/auth.json",
    subscriptionSpendConsent: { kind: "available", profileId: "default", usageGeneration: 0, authorityIncarnation: "test-authority", authorityRevision: 0, accounts: [] },
    profile: {
      id: "default",
      displayName: "Default",
      source: "sticky",
      availableProfiles: [
        { id: "default", displayName: "Default" },
        { id: "work", displayName: "Work Account" },
      ],
      ...overrides,
    },
  }
}

function harness(
  initialAuth: RuntimeAuthView | undefined,
  run: (context: {
    modal: ProfileModalHook
    modals: ReturnType<typeof createModalStack>
    dispatch: ReturnType<typeof mock>
    showToast: ReturnType<typeof mock>
    reviewActiveProfile: ReturnType<typeof mock>
    listeners: Set<(event: FrontendEvent) => void>
    flush: () => Promise<void>
  }) => void | Promise<void>,
  dispatchImpl?: () => Promise<MutationResult<RuntimeAuthProfileSelectMutation>>,
  foregroundSessionId: string | null = "session-1",
): void | Promise<void> {
  return createRoot((dispose) => {
    const modals = createModalStack()
    const showToast = mock(() => {})
    // Returns the impl's promise as is: the flush below allows only two promise turns.
    const dispatch = mock((command: RuntimeAuthProfileSelectMutation) => dispatchImpl ? dispatchImpl() : Promise.resolve({ id: command.id }))
    const [auth] = createSignal(initialAuth)
    const [foreground] = createSignal(foregroundSessionId ?? undefined)
    const reviewActiveProfile = mock(async () => true)
    const listeners = new Set<(event: FrontendEvent) => void>()
    const authProfileSelection = createAuthProfileSelection({ reviewActiveProfile, appService: { dispatch: runtimeDispatch({ "auth.profile.select": dispatch }) }, foregroundSessionId: foreground, showToast })
    const modal = useProfileModal({
      auth,
      appService: {
        onLane: fakeLanes().onLane,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
        query: runtimeQuery({
          authStatusSnapshot: async ({ scope }) => ({
            snapshotPosition: 0,
            auth: scope.kind === "defaults" ? authView({ id: "work", displayName: "Work Account" }) : authView(),
          }),
        }),
      },
      authProfileSelection,
      modal: modals,
      renderModal: () => "mock-profile-modal",
      showToast,
    })
    const flush = async (): Promise<void> => {
      await Promise.resolve()
      await Promise.resolve()
    }
    let outcome: void | Promise<void> = undefined
    try {
      outcome = run({ modal, modals, dispatch, showToast, reviewActiveProfile, flush, listeners })
      if (outcome) return outcome.finally(dispose)
    } finally { if (!outcome) dispose() }
  })
}

function rowIndexOf(modal: ProfileModalHook, id: string): number {
  const row = modal.profileModalResult().rows.find((candidate) => candidate.kind === "option" && candidate.option.value === id)
  if (row?.kind !== "option") throw new Error(`Profile row not found: ${id}`)
  return row.rowIndex
}

describe("useProfileModal", () => {
  it("shows both scoped readings in the picker, follows default changes, and stops on close", async () => {
    await harness(authView(), async ({ modal, modals, listeners, flush }) => {
      const details = () => modal.profileModalResult().rows.map(row => row.kind === "option" && row.option.rightDetail)
      modal.openProfileSwitcher()
      await flush()
      expect(details()).toEqual(["This chat", "New chats"])
      modal.selectProfileRow(rowIndexOf(modal, "work"))
      expect(details()).toEqual(["Currently Default", "Currently Work Account", undefined])
      for (const listener of listeners) listener({ type: "patch", patch: {
        cursor: authStatusCursor({ kind: "defaults" }), position: 1, prevPosition: 0, payload: { kind: "auth.changed", auth: authView() },
      } })
      expect(details()).toEqual(["Currently Default", "Currently Default", undefined])
      modals.input({ name: "left" })
      expect(details()).toEqual(["This chat · New chats", undefined])
      modals.clear()
      expect(listeners.size).toBe(0)
    })
  })

  it("asks for scope on an exact case-insensitive display-name match", async () => {
    let pending: Promise<void> = Promise.resolve()
    harness(authView(), ({ modal, modals, dispatch, showToast, flush }) => {
      modal.openProfileSwitcher("  work account ")
      expect(dispatch).not.toHaveBeenCalled()
      expect(modal.profileModalResult().rows.map(row => row.kind === "option" && row.option.title)).toEqual(["This chat", "New chats", "Both"])
      expect(modal.profileModalResult().scopeFor).toBe("Work Account")
      modals.input({ name: "return" })
      pending = flush().then(() => {
        expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.select", scope: { kind: "session", sessionId: "session-1" }, id: "work" })
        expect(showToast).toHaveBeenCalledWith({ message: "This chat: Work Account", variant: "success" })
        expect(modals.stack.length).toBe(0)
      })
    })
    await pending
  })

  it("uses the defaults scope when no tab is foreground", async () => {
    let pending: Promise<void> = Promise.resolve()
    harness(authView(), ({ modal, dispatch, flush }) => {
      modal.openProfileSwitcher("work account")
      expect(modal.profileModalResult().rows).toHaveLength(1)
      modal.selectProfileRow(rowIndexOf(modal, "defaults"))
      pending = flush().then(() => {
        expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.select", scope: { kind: "defaults" }, id: "work" })
      })
    }, undefined, null)
    await pending
  })

  it("surfaces a scoped service warning without reporting success", async () => {
    let pending: Promise<void> = Promise.resolve()
    harness(authView(), ({ modal, showToast, reviewActiveProfile, flush }) => {
      modal.openProfileSwitcher("work account")
      modal.selectProfileRow(rowIndexOf(modal, "defaults-and-session"))
      pending = flush().then(() => {
        expect(reviewActiveProfile).not.toHaveBeenCalled()
        expect(showToast).toHaveBeenCalledWith({ message: "Default selected, but this tab was not updated", variant: "warning", duration: 8000 })
        expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }))
      })
    }, async () => ({ id: "work", mirrored: false, warning: "Default selected, but this tab was not updated" }))
    await pending
  })

  it("opens the modal when no argument is given", () => {
    harness(authView(), ({ modal, modals, dispatch }) => {
      modal.openProfileSwitcher()
      expect(modals.stack.length).toBe(1)
      expect(dispatch).not.toHaveBeenCalled()
      expect(modal.profileModalCursor()).toBe(rowIndexOf(modal, "default"))
    })
  })

  it("opens the modal when the name does not match", () => {
    harness(authView(), ({ modal, modals, dispatch }) => {
      modal.openProfileSwitcher("nope")
      expect(modals.stack.length).toBe(1)
      expect(dispatch).not.toHaveBeenCalled()
    })
  })

  it("can save the current chat profile for new chats without reviewing the foreground chat", async () => {
    let pending: Promise<void> = Promise.resolve()
    harness(authView(), ({ modal, dispatch, reviewActiveProfile, flush }) => {
      modal.openProfileSwitcher("default")
      expect(dispatch).not.toHaveBeenCalled()
      modal.selectProfileRow(rowIndexOf(modal, "defaults"))
      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.select", scope: { kind: "defaults" }, id: "default" })
      pending = flush().then(() => { expect(reviewActiveProfile).not.toHaveBeenCalled() })
    })
    await pending
  })

  it("reports pending auth instead of opening the modal", () => {
    harness(undefined, ({ modal, modals, dispatch, showToast }) => {
      modal.openProfileSwitcher("work account")
      expect(dispatch).not.toHaveBeenCalled()
      expect(modals.stack.length).toBe(0)
      expect(showToast).toHaveBeenCalledWith({
        message: "Auth profiles are unavailable until the runtime publishes its auth view",
        variant: "error",
      })
    })
  })

  it("reports the runtime error and no success on a refused switch", async () => {
    let pending: Promise<void> = Promise.resolve()
    harness(authView(), ({ modal, showToast, flush }) => {
      modal.openProfileSwitcher("work account")
      modal.selectProfileRow(rowIndexOf(modal, "session"))
      pending = flush().then(() => {
        expect(showToast).toHaveBeenCalledWith({ message: "profile is locked", variant: "error" })
        expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }))
      })
    }, async () => ({ ok: false, error: "profile is locked" }))
    await pending
  })

  it("reports a rejected dispatch as an error toast", async () => {
    let pending: Promise<void> = Promise.resolve()
    harness(authView(), ({ modal, showToast, flush }) => {
      modal.openProfileSwitcher("work account")
      modal.selectProfileRow(rowIndexOf(modal, "session"))
      pending = flush().then(() => {
        expect(showToast).toHaveBeenCalledWith({ message: "runtime unreachable", variant: "error" })
        expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }))
      })
    }, async () => {
      throw new Error("runtime unreachable")
    })
    await pending
  })

  it("warns before attempting a switch locked by the environment", () => {
    harness(authView({ source: "environment" }), ({ modal, modals, dispatch, showToast }) => {
      modal.openProfileSwitcher("work account")
      expect(dispatch).not.toHaveBeenCalled()
      expect(modals.stack.length).toBe(0)
      expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("FLYWHEEL_AUTH_PROFILE"), variant: "warning" }))
    })
  })

  it("names the project override before saving both targets and returns to Authentication", async () => {
    let pending: Promise<void> = Promise.resolve()
    harness(authView({ projectBinding: "default" }), ({ modal, modals, dispatch, reviewActiveProfile, flush }) => {
      const auth = modals.push("Authentication")
      modal.openProfileSwitcher(undefined, true)
      modal.selectProfileRow(rowIndexOf(modal, "work"))
      expect(dispatch).not.toHaveBeenCalled()
      expect(modal.profileModalResult().warning).toContain("Default")
      modal.selectProfileRow(rowIndexOf(modal, "defaults-and-session"))
      expect(auth.isTop()).toBe(true)
      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.select", scope: { kind: "defaults-and-session", sessionId: "session-1" }, id: "work" })
      pending = flush().then(() => { expect(reviewActiveProfile).toHaveBeenCalledTimes(1) })
    })
    await pending
  })

  it("returns to the selected profile on left without saving", () => {
    harness(authView(), ({ modal, modals, dispatch }) => {
      modal.openProfileSwitcher()
      modal.selectProfileRow(rowIndexOf(modal, "work"))
      modals.input({ name: "left" })
      expect(modal.profileModalCursor()).toBe(rowIndexOf(modal, "work"))
      expect(modal.profileModalCurrent()).toBe("default")
      expect(modals.stack.length).toBe(1)
      expect(dispatch).not.toHaveBeenCalled()
    })
  })
})
