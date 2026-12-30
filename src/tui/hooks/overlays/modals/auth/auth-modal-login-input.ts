import type { RuntimeAuthLoginPrompt } from "../../../../../protocol/auth/auth-login-protocol-types.js"
import { listenForBrowserReturn } from "../../../../../infra/platform/browser-login-return.js"
import type { AuthProviderAccountStatus, RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import type { AuthModalDeps, AuthModalState, ManualLogin } from "./auth-modal-types.js"
import type { AuthView, ProviderOption } from "../../../../modals/auth/auth-modal-options.js"

/** A local runtime owns its own listener. A relay terminal must be ready for
 *  the return before it shows the link or opens the browser. */
export async function prepareBrowserLogin(page: AuthModalDeps["signInPage"], url: string, signal: AbortSignal) {
  if (!page.opensLocally) return { url }
  const listener = await listenForBrowserReturn(url, signal)
  return { url, returnMode: listener ? "automatic" as const : "manual" as const, address: listener?.address }
}

/** Owns the one outstanding login answer. Leaving its attempt aborts the
 * wait; browser codes are credentials, not settings edits. */
export function createAuthModalLoginInput(deps: {
  auth: () => RuntimeAuthView | undefined
  scope: () => ManualLogin["scope"]
  state: Pick<AuthModalState, "login" | "apiKeyDraft" | "attemptId">
  setLogin: (login: ManualLogin) => void
  run: (login: ManualLogin, key?: string) => Promise<void>
  view: () => AuthView
  text: () => string
  reset: () => void
  show: (view: AuthView, draft?: string) => void
  prepare: () => void
  attemptCurrent: (id: number) => boolean
  submitQuestion: (text: string) => boolean
}) {
  function apiKeyInput(login: ManualLogin): void {
    const { providerId, label, ownerLabel, keyPrefix, instanceId } = login
    deps.reset()
    deps.setLogin(login)
    deps.show({ kind: "api-key-input", providerId, label, ownerLabel, keyPrefix, reconnectInstanceId: instanceId })
    deps.prepare()
  }
  function start(option: ProviderOption, account?: AuthProviderAccountStatus): void {
    const profile = deps.auth()?.profile
    if (!profile) return
    const login: ManualLogin = {
      profileId: profile.id, scope: deps.scope(), providerId: option.id, label: option.label, keyPrefix: option.keyPrefix,
      ownerLabel: `Profile: ${profile.displayName}${account ? ` · Account: ${account.displayLabel}` : ""}`,
      ...(account ? { instanceId: account.instanceId, accountCorrelationId: account.accountCorrelationId } : {}),
    }
    if (option.loginMethod === "api-key") apiKeyInput(login)
    else {
      deps.reset()
      void deps.run(login)
    }
  }
  function submitApiKey(): void {
    const { login, apiKeyDraft, attemptId } = deps.state
    if (deps.view().kind !== "api-key-input" || !login || attemptId !== 0 || deps.auth() === undefined) return
    const key = apiKeyDraft.trim()
    if (key) void deps.run(login, key)
  }
  let textAnswer: ((answer: string) => void) | undefined
  function submit(): void {
    const answer = textAnswer
    const view = deps.view()
    const text = deps.text().trim()
    if (view.kind === "browser-auth" && deps.submitQuestion(text)) {
      if (text !== "") { deps.reset(); deps.show({ ...view, submitted: true }, "") }
      return
    }
    if (answer === undefined || (view.kind === "browser-auth" && text === "")) return
    textAnswer = undefined
    if (view.kind === "browser-auth") {
      deps.reset()
      deps.show({ ...view, submitted: true }, "")
    } else if (view.kind === "login-prompt") deps.show({ ...view, submitted: true })
    answer(text)
  }
  function awaitAnswer(signal: AbortSignal): Promise<string> {
    if (signal.aborted) return Promise.reject(new Error("Login cancelled"))
    const answer = Promise.withResolvers<string>()
    signal.addEventListener("abort", () => { textAnswer = undefined; answer.reject(new Error("Login cancelled")) }, { once: true })
    textAnswer = answer.resolve
    return answer.promise
  }
  function ask(attemptId: number, signal: AbortSignal, { providerId, label, ownerLabel }: ManualLogin, prompt: RuntimeAuthLoginPrompt): Promise<string> {
    if (!deps.attemptCurrent(attemptId) || signal.aborted) return Promise.reject(new Error("Login cancelled"))
    deps.show({ kind: "login-prompt", providerId, label, ownerLabel, prompt }, "")
    deps.prepare()
    return awaitAnswer(signal)
  }
  let confirmation: ((replace: boolean) => void) | undefined
  /** Shows the runtime's question before a new account replaces free-plan accounts, and resolves with the person's
   *  choice: true to replace them. Leaving the attempt rejects. */
  function confirm(attemptId: number, signal: AbortSignal, { providerId, label, ownerLabel }: ManualLogin, message: string): Promise<boolean> {
    if (!deps.attemptCurrent(attemptId) || signal.aborted) return Promise.reject(new Error("Login cancelled"))
    const answer = Promise.withResolvers<boolean>()
    signal.addEventListener("abort", () => { confirmation = undefined; answer.reject(new Error("Login cancelled")) }, { once: true })
    confirmation = answer.resolve
    deps.show({ kind: "login-confirmation", providerId, label, ownerLabel, message, choice: "replace" })
    return answer.promise
  }
  function answerConfirmation(replace: boolean): void {
    const answer = confirmation
    const view = deps.view()
    confirmation = undefined
    if (answer !== undefined && replace && view.kind === "login-confirmation") deps.show({ ...view, submitting: true })
    answer?.(replace)
  }
  return { start, apiKeyInput, submitApiKey, submit, awaitAnswer, ask, confirm, answerConfirmation }
}
