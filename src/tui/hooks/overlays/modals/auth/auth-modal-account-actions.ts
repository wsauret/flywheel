import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import type { AuthActionTarget, AuthModalDeps } from "./auth-modal-types.js"
import type { RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import type { AuthView } from "../../../../modals/auth/auth-modal-options.js"
import type { SettingsEditSpec, SettingsEditResult } from "../../../../modals/settings/settings-modal-types.js"

type AuthModalAccountActionDeps = Pick<AuthModalDeps, "auth" | "appService" | "showToast"> & {
  beginAttempt: () => { id: number }
  settleAttempt: (id: number) => boolean
}

/** Checks a captured target against the latest publication before a mutation. */
export function ownsTarget(auth: RuntimeAuthView | undefined, target: AuthActionTarget): boolean {
  if (auth?.profile.id !== target.profileId) return false
  const provider = auth.providers.find((candidate) => candidate.providerId === target.providerId)
  return provider !== undefined && (target.instanceId === undefined || provider.accounts.some((account) =>
    account.instanceId === target.instanceId && account.accountCorrelationId === target.accountCorrelationId))
}

/** Disconnect and rename, sent to the runtime that serves this session. The
 *  runtime owns every credential write and republishes the auth view; each
 *  request names the profile the modal shows. */
export function createAuthModalAccountActions(deps: AuthModalAccountActionDeps) {
  async function disconnect(target: AuthActionTarget, label: string): Promise<void> {
    if (!ownsTarget(deps.auth(), target)) return
    const { providerId, instanceId, profileId } = target
    const attempt = deps.beginAttempt()
    try {
      const result = await deps.appService.dispatch({ type: "auth.account.disconnect", providerId, profileId, ...(instanceId === undefined ? {} : { instanceId }) })
      if (!result.ok) throw new Error(result.error)
      if (!deps.settleAttempt(attempt.id)) return
      deps.showToast({ message: `${label} disconnected`, variant: "success" })
    } catch (err) {
      if (!deps.settleAttempt(attempt.id)) return
      deps.showToast({ message: `${label} disconnect failed: ${errorMessage(err)}`, variant: "error" })
    }
  }

  function renameEdit(target: Extract<AuthView, { kind: "rename-input" }>): SettingsEditSpec {
    const { providerId, instanceId, profileId } = target
    const current = () => deps.auth()?.providers.find((provider) => provider.providerId === providerId)?.accounts.find((account) => account.accountCorrelationId === target.accountCorrelationId)?.label ?? ""
    return {
      hint: "Leave blank to clear the account label.",
      current, initialDraft: current,
      submit: async (draft): Promise<SettingsEditResult> => {
        if (!ownsTarget(deps.auth(), target)) return { ok: false, error: "The account changed. Reopen Rename." }
        const label = draft.trim()
        try {
          const result = await deps.appService.dispatch({ type: "auth.account.rename", providerId, instanceId, profileId, ...(label === "" ? {} : { label }) })
          return result.ok ? { ok: true } : { ok: false, error: `Account rename failed: ${result.error}` }
        } catch (err) {
          return { ok: false, error: `Account rename failed: ${errorMessage(err)}` }
        }
      },
    }
  }

  return { disconnect, renameEdit }
}
