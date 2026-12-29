import { createSignal, untrack, type Accessor } from "solid-js"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import type { RuntimeAuthProfileDeletionPreview } from "../../../../../protocol/auth/auth-profile-selection-protocol-types.js"
import type { AttachedRuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import type { SettingsSelectionConfirmation } from "../../../../modals/settings/settings-modal-types.js"
import type { ShellServices } from "../../../state/shell-state.js"
import type { SettingsModalController } from "../settings/settings-modal-controller.js"

interface ProfileDeletion {
  readonly pending: Accessor<boolean>
  /** Opens the question that deletes the profile. */
  readonly ask: (id: string, displayName: string) => void
}

/** Deletes a profile after the person saw where its sessions move and confirmed it. One deletion runs at a time. */
export function createProfileDeletion(deps: {
  readonly appService: Pick<AttachedRuntimeClient, "dispatch" | "query">
  readonly showToast: ShellServices["showToast"]
  readonly confirm: SettingsModalController["confirmSelection"]
}): ProfileDeletion {
  const [pending, setPending] = createSignal(false)

  function ask(id: string, displayName: string): void {
    if (pending()) return
    const [state, setState] = createSignal<
      | { phase: "loading"; preview?: never; error?: never; successorId?: never }
      | { phase: "preview-error"; error: string; preview?: never; successorId?: never }
      | { phase: "ready"; preview: RuntimeAuthProfileDeletionPreview; successorId?: string; error?: string }
    >({ phase: "loading" })
    const load = async () => {
      setState({ phase: "loading" })
      try {
        const preview = await deps.appService.query({ type: "authProfileDeletionPreview", id })
        setState({ phase: "ready", preview })
      } catch (error) {
        setState({ phase: "preview-error", error: errorMessage(error) })
      }
    }
    // A plain derivation, not a memo. The `d` hotkey runs with no Solid owner.
    // A memo made here has no owner to dispose it, so it runs again on every
    // later change of `pending`. The controller view memo tracks
    // these reads, and the key handlers read them once.
    const details = (): SettingsSelectionConfirmation => {
      const current = state()
      const base = { kind: "confirmation", label: "Delete Profile", choice: "cancel" } as const
      if (current.phase === "loading") return { ...base, phase: "loading", message: "Loading deletion preview...", actionLabel: "Delete" }
      if (current.phase === "preview-error") return { ...base, phase: "preview-error", message: `Could not preview deletion of ${displayName}.`, actionLabel: "Retry", error: current.error }
      const preview = current.preview
      const destination = preview?.kind === "automatic" ? `Sessions will move to ${preview.successor.displayName}. ` : preview?.kind === "fresh-default" ? "A fresh Default will be created. Sessions will move to it. " : ""
      return { ...base, phase: "ready", pending: pending(), message: `Delete ${displayName}? ${destination}Credentials and profile settings will be removed.`, actionLabel: "Delete", ...(preview.kind === "choose" ? { candidates: preview.candidates } : {}), ...(current.successorId ? { selectedId: current.successorId } : {}), ...(current.error ? { error: current.error } : {}) }
    }
    untrack(() => deps.confirm(details, (successorId) => {
      const current = untrack(state)
      if (current.phase === "ready") setState({ ...current, successorId })
    }, async () => {
      if (untrack(pending)) return false
      const current = untrack(state)
      if (current.phase === "loading") return false
      if (current.phase === "preview-error") { await load(); return false }
      const preview = current.preview
      const successorId = preview.kind === "fresh-default" ? null : preview.kind === "automatic" ? preview.successor.id : current.successorId
      if (successorId === undefined) return false
      setPending(true)
      try {
        const result = await deps.appService.dispatch({ type: "auth.profile.delete", scope: { kind: "defaults" }, id, successorId })
        if ("warning" in result && result.warning) deps.showToast({ message: result.warning, variant: "warning", duration: 8000 })
        else deps.showToast({ message: `Profile ${displayName} deleted`, variant: "success" })
        return true
      } catch (error) {
        setState({ ...current, error: errorMessage(error) })
        return false
      } finally {
        setPending(false)
      }
    }))
    void load()
  }

  return { pending, ask }
}
