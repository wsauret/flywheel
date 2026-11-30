import { AUTH_CONTROL_COPY, AUTH_LIST_ACTION_COPY } from "../../components/modal/modal-copy.js"
import { soleAccount, type AuthRow } from "./auth-modal-options.js"
import { authStatusPresentation } from "./auth-status-presentation.js"

const ENVIRONMENT_PROFILE_FOOTER = [AUTH_CONTROL_COPY.environmentProfile, `a auto models  ${AUTH_CONTROL_COPY.navigation}`] as const

/** Every footer that {@link listFooter} can return. */
export const AUTH_LIST_FOOTERS: readonly (readonly [string, string])[] = [
  ENVIRONMENT_PROFILE_FOOTER,
  ...AUTH_LIST_ACTION_COPY.map((actions) => [actions, AUTH_CONTROL_COPY.navigation] as const),
]

/** The action keys and the navigation line under the provider list, for the row at the cursor. */
export function listFooter(rows: AuthRow[], cursor: number): readonly [string, string] {
  const row = rows[cursor]
  const navigation = AUTH_CONTROL_COPY.navigation
  if (row?.kind === "profile") {
    if (row.profile.source === "environment") return ENVIRONMENT_PROFILE_FOOTER
    const canDelete = !row.pending && row.profile.availableProfiles.some((profile) => profile.id === row.profile.id)
    return [AUTH_LIST_ACTION_COPY[canDelete ? 0 : 1], navigation]
  }
  if (row?.kind === "account") {
    if (row.option.loginProgram !== undefined) return [AUTH_LIST_ACTION_COPY[row.option.modelSelectionAvailable ? 7 : 9], navigation]
    return [AUTH_LIST_ACTION_COPY[row.option.modelSelectionAvailable ? 3 : 4], navigation]
  }
  if (row?.kind === "add-local") return [AUTH_LIST_ACTION_COPY[16], navigation]
  if (row?.kind !== "provider") return [AUTH_LIST_ACTION_COPY[5], navigation]
  const selected = row.option
  if (selected.source === "keyless") return [AUTH_LIST_ACTION_COPY[selected.localProviderId === undefined ? 14 : 15], navigation]
  if (selected.attention !== undefined) {
    if (selected.kind === "subscription" && soleAccount(selected) !== undefined) return [AUTH_LIST_ACTION_COPY[selected.modelSelectionAvailable ? 8 : 9], navigation]
    if (authStatusPresentation(selected).configured) return [AUTH_LIST_ACTION_COPY[selected.modelSelectionAvailable ? 12 : 13], navigation]
    return [AUTH_LIST_ACTION_COPY[14], navigation]
  }
  if (selected.source === "misconfigured") return [AUTH_LIST_ACTION_COPY[selected.localProviderId === undefined ? 6 : 17], navigation]
  if (selected.loginMethod === "none") return [AUTH_LIST_ACTION_COPY[14], navigation]
  if (selected.kind === "subscription") {
    const account = soleAccount(selected)
    if (account?.expired) return [AUTH_LIST_ACTION_COPY[selected.modelSelectionAvailable ? 8 : 9], navigation]
    if (account) return [AUTH_LIST_ACTION_COPY[selected.modelSelectionAvailable ? 8 : 9], navigation]
    return [AUTH_LIST_ACTION_COPY[selected.accounts.length > 0 && selected.modelSelectionAvailable ? 10 : 11], navigation]
  }
  if (authStatusPresentation(selected).configured) return [AUTH_LIST_ACTION_COPY[selected.modelSelectionAvailable ? 12 : 13], navigation]
  return [AUTH_LIST_ACTION_COPY[5], navigation]
}
