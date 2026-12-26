import type { Accessor } from "solid-js"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import type { RuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import type { RuntimeAuthProfileScope, RuntimeAuthProfileWriteScope } from "../../../../../protocol/auth/auth-profile-selection-protocol-types.js"
import type { ShellServices } from "../../../state/shell-state.js"

export const AUTH_PROFILE_PENDING = "Auth profiles are unavailable until the runtime publishes its auth view"

export type AuthProfileScopeLabel = "This session" | "New sessions"

export interface AuthProfileSelection {
  scope: () => RuntimeAuthProfileScope
  scopeLabel: () => AuthProfileScopeLabel
  select: (id: string, displayName: string, scope?: RuntimeAuthProfileWriteScope) => Promise<void>
}

/** Adapts profile selection to the foreground tab or account defaults and owns result feedback. */
export function createAuthProfileSelection(deps: {
  appService: Pick<RuntimeClient, "dispatch">
  foregroundSessionId: Accessor<string | undefined>
  showToast: ShellServices["showToast"]
  /** Asks the newly active profile's paid-use question; resolves whether one opened. */
  reviewActiveProfile?: () => Promise<boolean>
}): AuthProfileSelection {
  function scope(): RuntimeAuthProfileScope {
    const sessionId = deps.foregroundSessionId()
    return sessionId === undefined ? { kind: "defaults" } : { kind: "session", sessionId }
  }

  function scopeLabel(): AuthProfileScopeLabel {
    return scope().kind === "session" ? "This session" : "New sessions"
  }

  async function select(id: string, displayName: string, selectionScope: RuntimeAuthProfileWriteScope = scope()): Promise<void> {
    try {
      const selected = await deps.appService.dispatch({ type: "auth.profile.select", scope: selectionScope, id })
      if (selected === undefined) {
        deps.showToast({ message: "Auth profile selection returned no result", variant: "error" })
        return
      }
      if ("ok" in selected && selected.ok === false) {
        const message = "error" in selected && typeof selected.error === "string" ? selected.error : "Auth profile selection failed"
        deps.showToast({ message, variant: "error" })
        return
      }
      const foreground = deps.foregroundSessionId()
      const warning = "warning" in selected ? selected.warning : undefined
      const affectsActive = selectionScope.kind === "defaults"
        ? foreground === undefined && !warning
        : foreground === selectionScope.sessionId && !("mirrored" in selected && selected.mirrored === false)
      if (affectsActive) await deps.reviewActiveProfile?.()
      if (warning) {
        deps.showToast({ message: warning, variant: "warning", duration: 8000 })
        return
      }
      const target = selectionScope.kind === "defaults" ? "New sessions" : selectionScope.kind === "session" ? "This session" : "This session and new sessions"
      deps.showToast({ message: `${target}: ${displayName}`, variant: "success" })
    } catch (err) {
      deps.showToast({ message: errorMessage(err), variant: "error" })
    }
  }

  return { scope, scopeLabel, select }
}
