import type { AuthActionTarget } from "../auth-modal-types.js"
import type { AuthProviderAccountStatus } from "../../../../../../protocol/auth/auth-status-protocol-types.js"
import type { ListModalKeyEvent } from "../../../../../components/modal/select/modal-list-keys.js"
import { soleAccount, type AuthRow, type DisconnectConfirmation, type ProviderOption } from "../../../../../modals/auth/auth-modal-options.js"

/** The target as the published providers show it now, or undefined when it has left them. */
export function resolveDisconnect(providers: readonly ProviderOption[], target: AuthActionTarget | undefined, profileId: string | undefined): DisconnectConfirmation | undefined {
  if (target === undefined || target.profileId !== profileId) return undefined
  const option = providers.find((candidate) => candidate.id === target.providerId)
  if (option === undefined) return undefined
  if (target.instanceId === undefined) return { option }
  const account = option.accounts.find((candidate) => candidate.instanceId === target.instanceId && candidate.accountCorrelationId === target.accountCorrelationId)
  return account === undefined ? undefined : { option, account }
}

interface AuthModalDisconnectDeps {
  readonly providers: () => readonly ProviderOption[]
  readonly profileId: () => string | undefined
  readonly target: () => AuthActionTarget | undefined
  readonly setTarget: (target: AuthActionTarget | undefined) => void
  /** Whether a disconnect runs. No other one is asked meanwhile. */
  readonly busy: () => boolean
  /** Runs the disconnect that the person confirmed. */
  readonly disconnect: (target: AuthActionTarget, label: string) => void
}

/**
 * The Disconnect question. A disconnect asks first, as it does in every client: a login that an external program
 * owns ends in that program for every app that uses it, so the question states that consequence. The
 * question covers the open view without replacing it, so Cancel returns to the same list row or settings page.
 */
export function createAuthModalDisconnect(deps: AuthModalDisconnectDeps) {
  const confirmation = (): DisconnectConfirmation | undefined => resolveDisconnect(deps.providers(), deps.target(), deps.profileId())

  function request(option: ProviderOption, account?: AuthProviderAccountStatus): void {
    const profileId = deps.profileId()
    if (profileId === undefined || deps.busy()) return
    deps.setTarget({ profileId, providerId: option.id, ...(account === undefined ? {} : { instanceId: account.instanceId, accountCorrelationId: account.accountCorrelationId }) })
  }

  /** Asks about the list row that d acts on: an account, a subscription's one account, or a provider's stored
   *  credential. A row without one asks nothing. */
  function requestRow(row: AuthRow): void {
    if (row.kind === "account") { request(row.option, row.account); return }
    if (row.kind !== "provider") return
    if (row.option.kind === "subscription") {
      const account = soleAccount(row.option)
      if (account) request(row.option, account)
    } else if (row.option.source === "stored_key" || row.option.source === "oauth") request(row.option)
  }

  function confirm(): void {
    const target = deps.target()
    const confirmed = confirmation()
    deps.setTarget(undefined)
    if (target && confirmed) deps.disconnect(target, confirmed.account?.displayLabel ?? confirmed.option.label)
  }

  function cancel(): void {
    deps.setTarget(undefined)
  }

  /** The question owns the keyboard until it is answered: y confirms, n or Escape cancels, and no other key acts. */
  function handleKey(event: ListModalKeyEvent): boolean {
    if (confirmation() === undefined) return false
    event.preventDefault?.()
    const key = event.name.toLowerCase()
    if (key === "y") confirm()
    else if (key === "n" || key === "escape") cancel()
    return true
  }

  return { confirmation, request, requestRow, confirm, cancel, handleKey }
}
