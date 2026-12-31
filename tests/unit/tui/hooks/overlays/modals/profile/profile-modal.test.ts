import { currentHeld } from "../../../../../../helpers/current-held.js"
import { describe, expect, it, mock } from "bun:test"
import { createComponent, createRoot, createSignal } from "solid-js"
import { testRender } from "../../../../../../helpers/tui-render.js"
import { ThemeProvider } from "../../../../../../../src/tui/context/theme.js"
import { ProfileModal } from "../../../../../../../src/tui/modals/auth/profile-modal.js"
import type { Held } from "../../../../../../../src/protocol/runtime/reading.js"
import { createModalStack } from "../../../../../../../src/tui/components/modal-stack.js"
import type { FrontendEvent, MutationResult } from "../../../../../../../src/protocol/runtime/app-service-types.js"
import { runtimeDispatch, runtimeQuery } from "../../../../../../helpers/runtime-dispatch.js"
import { brokenReadingRule, shownOfHeld, type DrivenReading, type ReadingRuntime, type Scope } from "../../../../../../helpers/reading-orders.js"
import { createAuthStatusCache } from "../../../../../../../src/tui/hooks/state/create-auth-status-cache.js"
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
    setAuth: (next: Held<RuntimeAuthView>) => void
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
    const [auth, setAuth] = createSignal(currentHeld(initialAuth))
    const [foreground] = createSignal(foregroundSessionId ?? undefined)
    const reviewActiveProfile = mock(async () => true)
    const listeners = new Set<(event: FrontendEvent) => void>()
    const authProfileSelection = createAuthProfileSelection({ reviewActiveProfile, appService: { dispatch: runtimeDispatch({ "auth.profile.select": dispatch }) }, foregroundSessionId: foreground, showToast })
    const modal: ProfileModalHook = useProfileModal({
      auth,
      refreshAuth: () => setAuth(currentHeld(authView({ id: "work", displayName: "Work Account" }))),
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
      renderModal: () => createComponent(ProfileModal, {
        get auth() { return auth() },
        get result() { return modal.profileModalResult() },
        get cursor() { return modal.profileModalCursor() },
        get current() { return modal.profileModalCurrent() },
        onClose: modals.clear, onRowClick: modal.selectProfileRow,
      }),
      showToast,
    })
    const flush = async (): Promise<void> => {
      await Promise.resolve()
      await Promise.resolve()
    }
    let outcome: void | Promise<void> = undefined
    try {
      outcome = run({ modal, setAuth, modals, dispatch, showToast, reviewActiveProfile, flush, listeners })
      if (outcome) return outcome.finally(dispose)
    } finally { if (!outcome) dispose() }
  })
}

function rowIndexOf(modal: ProfileModalHook, id: string): number {
  const row = modal.profileModalResult().rows.find((candidate) => candidate.kind === "option" && candidate.option.value === id)
  if (row?.kind !== "option") throw new Error(`Profile row not found: ${id}`)
  return row.rowIndex
}

/** The picker over the auth of the chat in front. A choice opens it for another chat. */
function profilePicker({ client, read }: ReadingRuntime): DrivenReading {
  return createRoot((dispose) => {
    const appService = { ...client, query: runtimeQuery({ authStatusSnapshot: ({ scope }) => scope.kind === "defaults" ? { snapshotPosition: 0, auth: authView() }
      : read(scope.sessionId === "A" ? "A" : "B", ({ n, text }) => ({ snapshotPosition: n, auth: authView({ availableProfiles: [{ id: "default", displayName: text }] }) })) }) }
    const [front, setFront] = createSignal<Scope>("A")
    const auth = createAuthStatusCache({ appService, foregroundId: front })
    const modals = createModalStack()
    const picker = useProfileModal({
      auth: auth.view, refreshAuth: () => { void auth.refresh() }, appService, modal: modals, renderModal: () => null, showToast: () => {},
      authProfileSelection: createAuthProfileSelection({ appService: { dispatch: runtimeDispatch({}) }, foregroundSessionId: front, showToast: () => {} }),
    })
    return {
      choose(scope) { modals.clear(); setFront(scope); picker.openProfileSwitcher() },
      retry: () => { modals.input({ name: "r", ctrl: true }) },
      shown() {
        const [row] = picker.profileModalResult().rows
        return shownOfHeld(auth.view(), () => row?.kind === "option" ? row.option.title : "")
      },
      dispose,
    }
  })
}

describe("useProfileModal", () => {
  it("keeps the rules of a reading in every short order of events", async () => {
    expect(await brokenReadingRule(profilePicker)).toBeUndefined()
  })

  it("opens the picker on a name mismatch, follows default changes, and stops on close", async () => {
    await harness(authView(), async ({ modal, modals, listeners, flush, dispatch }) => {
      const details = () => modal.profileModalResult().rows.map(row => row.kind === "option" && row.option.rightDetail)
      modal.openProfileSwitcher("work")
      expect(modal.profileModalResult().scopeFor).toBeUndefined()
      expect(modals.stack).toHaveLength(1)
      expect(modal.profileModalCursor()).toBe(rowIndexOf(modal, "default"))
      expect(dispatch).not.toHaveBeenCalled()
      await flush()
      expect(details()).toEqual(["This session", "New sessions"])
      modal.selectProfileRow(rowIndexOf(modal, "work"))
      expect(details()).toEqual(["Currently Default", "Currently Work Account", undefined])
      for (const listener of listeners) listener({ type: "patch", patch: {
        cursor: authStatusCursor({ kind: "defaults" }), position: 1, prevPosition: 0, payload: { kind: "auth.changed", auth: authView() },
      } })
      expect(details()).toEqual(["Currently Default", "Currently Default", undefined])
      modals.input({ name: "left" })
      expect(details()).toEqual(["This session · New sessions", undefined])
      expect(modal.profileModalCursor()).toBe(rowIndexOf(modal, "work"))
      expect(modal.profileModalCurrent()).toBe("default")
      expect(modals.stack).toHaveLength(1)
      expect(dispatch).not.toHaveBeenCalled()
      modals.clear()
      expect(listeners.size).toBe(0)
    })
  })

  it("asks for scope on an exact case-insensitive display-name match", async () => {
    await harness(authView(), async ({ modal, modals, dispatch, showToast, flush }) => {
      modal.openProfileSwitcher("  work account ")
      expect(dispatch).not.toHaveBeenCalled()
      expect(modal.profileModalResult().rows.map(row => row.kind === "option" && row.option.title)).toEqual(["This session", "New sessions", "Both"])
      expect(modal.profileModalResult().scopeFor).toBe("Work Account")
      modals.input({ name: "return" })
      await flush()
      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.select", scope: { kind: "session", sessionId: "session-1" }, id: "work" })
      expect(showToast).toHaveBeenCalledWith({ message: "This session: Work Account", variant: "success" })
      expect(modals.stack.length).toBe(0)
    })
  })

  it("uses the defaults scope when no tab is foreground", async () => {
    await harness(authView(), async ({ modal, dispatch, flush }) => {
      modal.openProfileSwitcher("work account")
      expect(modal.profileModalResult().rows).toHaveLength(1)
      modal.selectProfileRow(rowIndexOf(modal, "defaults"))
      await flush()
      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.select", scope: { kind: "defaults" }, id: "work" })
    }, undefined, null)
  })

  it("surfaces a scoped service warning without reporting success", async () => {
    await harness(authView(), async ({ modal, showToast, reviewActiveProfile, flush }) => {
      modal.openProfileSwitcher("work account")
      modal.selectProfileRow(rowIndexOf(modal, "defaults-and-session"))
      await flush()
      expect(reviewActiveProfile).not.toHaveBeenCalled()
      expect(showToast).toHaveBeenCalledWith({ message: "Default selected, but this tab was not updated", variant: "warning", duration: 8000 })
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }))
    }, async () => ({ id: "work", mirrored: false, warning: "Default selected, but this tab was not updated" }))
  })

  it("can save the current chat profile for new chats without reviewing the foreground chat", async () => {
    await harness(authView(), async ({ modal, dispatch, reviewActiveProfile, flush }) => {
      modal.openProfileSwitcher("default")
      expect(dispatch).not.toHaveBeenCalled()
      modal.selectProfileRow(rowIndexOf(modal, "defaults"))
      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.select", scope: { kind: "defaults" }, id: "default" })
      await flush()
      expect(reviewActiveProfile).not.toHaveBeenCalled()
    })
  })

  it("opens on a failed first read and lets the person retry in the picker", async () => {
    await harness(undefined, async ({ modal, setAuth, modals, dispatch, showToast }) => {
      setAuth({ kind: "failed", scope: "wanted", cause: new Error("offline") })
      modal.openProfileSwitcher()
      const entry = modals.stack[0]
      expect(entry).toBeDefined()
      const result = await testRender(() => createComponent(ThemeProvider, {
        mode: "dark",
        get children() { return typeof entry?.element === "function" ? entry.element() : entry?.element },
      }), { width: 80, height: 24 })
      try {
        await result.flush()
        expect(result.captureCharFrame()).toContain("offline · ctrl+r retry")
        modals.input({ name: "return" })
        expect(dispatch).not.toHaveBeenCalled()
        expect(showToast).not.toHaveBeenCalled()
        modals.input({ name: "r", ctrl: true })
        await result.flush()
        expect(result.captureCharFrame()).toContain("Work Account")
        expect(modals.stack[0]).toBe(entry)
        expect(modal.profileModalCursor()).toBe(rowIndexOf(modal, "work"))
        modals.input({ name: "up" })
        setAuth(currentHeld(authView({ id: "work", displayName: "Work Account" })))
        expect(modal.profileModalCursor()).toBe(rowIndexOf(modal, "default"))
      } finally { result.renderer.destroy() }
    })
  })

  it("opens while the first read waits without acting on a profile name", () => {
    harness(undefined, ({ modal, modals, dispatch, showToast }) => {
      modal.openProfileSwitcher("work account")
      expect(modals.stack).toHaveLength(1)
      expect(dispatch).not.toHaveBeenCalled()
      expect(showToast).not.toHaveBeenCalled()
    })
  })

  it("reports the runtime error and no success on a refused switch", async () => {
    await harness(authView(), async ({ modal, showToast, flush }) => {
      modal.openProfileSwitcher("work account")
      modal.selectProfileRow(rowIndexOf(modal, "session"))
      await flush()
      expect(showToast).toHaveBeenCalledWith({ message: "profile is locked", variant: "error" })
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }))
    }, async () => ({ ok: false, error: "profile is locked" }))
  })

  it("reports a rejected dispatch as an error toast", async () => {
    await harness(authView(), async ({ modal, showToast, flush }) => {
      modal.openProfileSwitcher("work account")
      modal.selectProfileRow(rowIndexOf(modal, "session"))
      await flush()
      expect(showToast).toHaveBeenCalledWith({ message: "runtime unreachable", variant: "error" })
      expect(showToast).not.toHaveBeenCalledWith(expect.objectContaining({ variant: "success" }))
    }, async () => {
      throw new Error("runtime unreachable")
    })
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
    await harness(authView({ projectBinding: "default" }), async ({ modal, modals, dispatch, reviewActiveProfile, flush }) => {
      const auth = modals.push("Authentication")
      modal.openProfileSwitcher(undefined, true)
      modal.selectProfileRow(rowIndexOf(modal, "work"))
      expect(dispatch).not.toHaveBeenCalled()
      expect(modal.profileModalResult().warning).toContain("Default")
      modal.selectProfileRow(rowIndexOf(modal, "defaults-and-session"))
      expect(auth.isTop()).toBe(true)
      expect(dispatch).toHaveBeenCalledWith({ type: "auth.profile.select", scope: { kind: "defaults-and-session", sessionId: "session-1" }, id: "work" })
      await flush()
      expect(reviewActiveProfile).toHaveBeenCalledTimes(1)
    })
  })
})
