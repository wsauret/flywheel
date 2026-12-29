import type { RuntimeAuthLoginQuestion, RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import { Redacted } from "effect"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { prepareBrowserLogin } from "./auth-modal-login-input.js"
import type { AuthModalDeps } from "./auth-modal-types.js"
import type { AuthView } from "../../../../modals/auth/auth-modal-options.js"

interface LoginQuestionDeps {
  auth: () => RuntimeAuthView | undefined
  dispatch: AuthModalDeps["appService"]["dispatch"]
  showToast: AuthModalDeps["showToast"]
  signInPage: AuthModalDeps["signInPage"]
  /** Opens a reported page where the person sits, when the runtime does not. */
  openSignInPage: (url: string) => void
  setView: (view: AuthView) => void
  prepareInput: () => void
  close: () => void
}

interface OwnedQuestion {
  readonly question: RuntimeAuthLoginQuestion
  readonly onUndelivered?: () => void
}

/** The question while the person decides whether to log in. */
interface AskingQuestion extends OwnedQuestion {
  readonly phase: "asking"
}

/** The login the person accepted: its operation once the runtime starts it,
 *  the page it shows, whether the person submitted the input that completes
 *  it, and how many inputs the runtime refused. */
interface LoginInProgress extends OwnedQuestion {
  readonly phase: "login"
  readonly waiting: AbortController
  operationId?: string
  page?: Extract<AuthView, { kind: "browser-auth" }>
  submitted: boolean
  refusals: number
}

/** Owns one modal's runtime login, not the account's answer authority. */
export function createAuthModalLoginQuestion(deps: LoginQuestionDeps) {
  let current: AskingQuestion | LoginInProgress | undefined

  function cancel(): void {
    const owned = current
    current = undefined
    if (owned === undefined) return
    if (owned.phase === "login") owned.waiting.abort()
    const request = owned.phase === "asking"
      ? { type: "auth.login.decline" as const, providerId: owned.question.providerId, loginQuestionId: owned.question.questionId }
      : { type: "auth.login.cancel" as const, loginQuestionId: owned.question.questionId, ...(owned.operationId === undefined ? {} : { operationId: owned.operationId }) }
    void deps.dispatch(request).catch(() => { owned.onUndelivered?.() })
  }

  function finish(owned: AskingQuestion | LoginInProgress, message?: string): void {
    if (current !== owned) return
    current = undefined
    if (owned.phase === "login") owned.waiting.abort()
    if (message !== undefined) deps.showToast({ message, variant: "error" })
    deps.close()
  }

  function observe(auth: RuntimeAuthView | undefined): void {
    const owned = current
    if (owned === undefined || auth === undefined) return
    if (owned.phase === "asking") {
      if (auth.loginQuestions?.some((question) => question.questionId === owned.question.questionId)) return
      finish(owned)
      return
    }
    const refusal = auth.inputRefusal
    if (owned.page !== undefined && refusal !== undefined && refusal.operationId === owned.operationId && refusal.attempt > owned.refusals) {
      owned.refusals = refusal.attempt
      owned.submitted = false
      deps.setView({ ...owned.page, refusal: refusal.message })
      deps.prepareInput()
      return
    }
    const settlement = auth.settlement
    if (owned.operationId === undefined || settlement?.operationId !== owned.operationId || settlement.providerId !== owned.question.providerId) return
    if (settlement.kind === "failed") finish(owned, settlement.message)
    else {
      deps.showToast({ message: `Connected to ${owned.question.providerDisplayName}.`, variant: "success" })
      finish(owned)
    }
  }

  function complete(owned: LoginInProgress, input: Redacted.Redacted<string>): void {
    if (owned.operationId === undefined || owned.submitted) return
    owned.submitted = true
    owned.waiting.abort()
    void deps.dispatch({ type: "auth.login.complete", operationId: owned.operationId, input }).then((result) => {
      if (current === owned && !result.ok) { cancel(); deps.showToast({ message: `Login failed: ${result.error}`, variant: "error" }); deps.close() }
    }).catch((error: unknown) => {
      if (current === owned) { cancel(); deps.showToast({ message: `Login failed: ${errorMessage(error)}`, variant: "error" }); deps.close() }
    })
  }

  async function login(owned: LoginInProgress): Promise<void> {
    try {
      const question = owned.question
      const result = await deps.dispatch({ type: "auth.login", providerId: question.providerId, instanceId: question.instanceId, loginQuestionId: question.questionId, ...deps.signInPage.request })
      if (current !== owned) return
      if (result.kind === "ignored") { finish(owned); return }
      if (result.kind === "browser") {
        owned.operationId = result.operationId
        const { address, ...page } = await prepareBrowserLogin(deps.signInPage, result.authorizeUri, owned.waiting.signal)
        if (current !== owned) return
        const view = { kind: "browser-auth", providerId: question.providerId, label: question.providerDisplayName, question, ...page, ...(result.token === undefined ? {} : { token: result.token }) } as const
        owned.page = view
        deps.setView(view)
        deps.openSignInPage(result.authorizeUri)
        deps.prepareInput()
        observe(deps.auth())
        if (address) {
          const input = await address
          if (current !== owned || owned.submitted) return
          deps.setView({ ...view, submitted: true })
          complete(owned, input)
        }
      } else if (result.kind === "device_code") {
        owned.operationId = result.operationId
        deps.setView({ kind: "device-code", providerId: question.providerId, label: question.providerDisplayName, url: result.verificationUri, question, ...(result.userCode === undefined ? {} : { userCode: result.userCode }) })
        deps.openSignInPage(result.verificationUri)
        observe(deps.auth())
      } else if (result.kind === "completed") {
        deps.showToast({ message: `Connected to ${question.providerDisplayName}.`, variant: "success" })
        finish(owned)
      } else {
        finish(owned, result.kind === "failed" ? result.message : result.kind === "unsupported" ? result.detail : "This account requires a different login method.")
      }
    } catch (error) {
      if (current !== owned) return
      owned.waiting.abort()
      current = undefined
      owned.onUndelivered?.()
      deps.showToast({ message: `Login failed: ${errorMessage(error)}`, variant: "error" })
      deps.close()
    }
  }

  return {
    open(question: RuntimeAuthLoginQuestion, onUndelivered?: () => void): void {
      cancel()
      current = { question, phase: "asking", ...(onUndelivered === undefined ? {} : { onUndelivered }) }
      deps.setView({ kind: "login-question", question, choice: "login" })
    },
    answer(yes: boolean): void {
      const owned = current
      if (owned?.phase !== "asking") return
      if (!yes) { cancel(); deps.close(); return }
      const accepted: LoginInProgress = { ...owned, phase: "login", waiting: new AbortController(), submitted: false, refusals: 0 }
      current = accepted
      deps.setView({ kind: "login-question", question: accepted.question, choice: "login", submitting: true })
      void login(accepted)
    },
    cancel,
    observe,
    submit(text: string): boolean {
      const owned = current
      if (owned?.phase !== "login") return false
      if (text.trim() !== "") complete(owned, Redacted.make(text))
      return true
    },
    ownsLogin: (): boolean => current?.phase === "login",
  }
}
