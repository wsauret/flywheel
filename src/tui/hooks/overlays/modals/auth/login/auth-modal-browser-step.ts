import { Redacted } from "effect"
import type { AuthOperationConfirmation, AuthOperationSettlement } from "../../../../../../protocol/auth/auth-status-protocol-types.js"
import type { LoginStep } from "../../../../../../protocol/client/auth-login.js"
import type { AuthView } from "../../../../../modals/auth/auth-modal-options.js"
import { prepareBrowserLogin, type createAuthModalLoginInput } from "../auth-modal-login-input.js"
import type { AuthModalDeps, ManualLogin } from "../auth-modal-types.js"
import type { createAuthModalLoginSettlement } from "./auth-modal-login-settlement.js"

type BrowserAuthView = Extract<AuthView, { kind: "browser-auth" }>

/** One attempt at a manual sign-in. `current` turns false when a newer attempt or another account view replaces it. */
interface LoginAttempt {
  readonly signal: AbortSignal
  readonly current: () => boolean
}

/** Runs the browser step of a manual sign-in: it shows the address of the page with the field for its code, and sends
 *  the runtime what the person enters or what the browser returns. When the runtime refuses a login token, its login
 *  stays open, so the field opens again with the reason. */
export function createAuthModalBrowserStep(deps: Pick<AuthModalDeps, "signInPage"> & Pick<AuthModalDeps["appService"], "dispatch">
  & Pick<ReturnType<typeof createAuthModalLoginSettlement>, "awaitSettlement"> & Pick<ReturnType<typeof createAuthModalLoginInput>, "awaitAnswer"> & {
    /** Shows the view with an empty field. */
    readonly show: (view: AuthView) => void
    readonly openSignInPage: (url: string) => void
  }) {
  /** Resolves with the login's end, or with the question that it asks before it stores the account. Undefined when the
   *  attempt ended before the page could show. Rejects when it ends later, or when the runtime takes no input. */
  return async function runBrowserStep(step: Extract<LoginStep, { kind: "browser" }>, login: ManualLogin, attempt: LoginAttempt): Promise<AuthOperationSettlement | AuthOperationConfirmation | undefined> {
    const { operationId, authorizeUri, token } = step
    // Ends the wait for the current input: the field, and the listener for the browser's return.
    let waiting = new AbortController()
    try {
      const { address, ...page } = await prepareBrowserLogin(deps.signInPage, authorizeUri, AbortSignal.any([attempt.signal, waiting.signal]))
      if (!attempt.current()) return undefined
      const undelivered = Promise.withResolvers<never>()
      const takeInput = async (view: BrowserAuthView, returned?: Promise<Redacted.Redacted<string>>): Promise<void> => {
        const inputWait = waiting
        const signal = AbortSignal.any([attempt.signal, inputWait.signal])
        const pasted = deps.awaitAnswer(signal).then((text) => Redacted.make(text))
        const input = await (returned ? Promise.race([returned, pasted]) : pasted)
        if (signal.aborted || !attempt.current()) return
        inputWait.abort()
        deps.show({ ...view, submitted: true })
        const completion = await deps.dispatch({ type: "auth.login.complete", operationId, input })
        if (!completion.ok) throw new Error(completion.error)
      }

      const opened: BrowserAuthView = { kind: "browser-auth", providerId: login.providerId, label: login.label, ownerLabel: login.ownerLabel, ...page, ...(token === undefined ? {} : { token }) }
      deps.show(opened)
      deps.openSignInPage(authorizeUri)
      const ended = deps.awaitSettlement(operationId, attempt.signal, (refusal) => {
        waiting = new AbortController()
        const reopened = { ...opened, refusal }
        deps.show(reopened)
        takeInput(reopened).catch(undelivered.reject)
      })
      takeInput(opened, address).catch(undelivered.reject)
      return await Promise.race([ended, undelivered.promise])
    } finally {
      waiting.abort()
    }
  }
}
