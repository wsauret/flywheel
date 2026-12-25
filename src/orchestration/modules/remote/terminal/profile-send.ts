import { Redacted } from "effect"

import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { listenForBrowserReturn } from "../../../../infra/platform/browser-login-return.js"
import { BROWSER_LOGIN_COPY } from "../../../../protocol/client/auth/provider-account-copy.js"
import { loginOutcome, type LoginStep, type LoginTarget } from "../../../../protocol/client/auth-login.js"
import type { RuntimeAuthLoginPrompt, RuntimeAuthLoginResult } from "../../../../protocol/auth/auth-login-protocol-types.js"
import { authStatusCursor, type AuthOperationConfirmation, type AuthOperationSettlement, type AuthProviderStatus, type RuntimeAuthView } from "../../../../protocol/auth/auth-status-protocol-types.js"
import { isStaleProviderModelMutation, type ProviderModelTarget, type ProviderModelView } from "../../../../protocol/auth/provider-model-preference-protocol-types.js"
import type { AttachedRuntimeClient } from "../../../../protocol/runtime/app-service-types.js"
import { cursorKey } from "../../../../protocol/runtime/runtime-ui-protocol-types.js"
import { confirm } from "./confirm.js"

/** Sending an auth profile to a project runtime on a paired machine
 *  (PI-REMOTE-036). The terminal holds the profile; the runtime on the paired
 *  machine owns every credential write there (ARCH-PROVIDERS-012), so each
 *  part travels as the mutation that a client of that runtime sends: an API
 *  key as a login with the key, a sign-in as a login whose steps this
 *  terminal shows and answers, and model settings as the provider-model
 *  mutations. No sign-in token of this machine is read or sent. */

/** What the profile on this machine holds for one provider. */
export type ProfileCredential =
  /** Stored API keys, one for each account. */
  | { readonly kind: "keys"; readonly keys: readonly Redacted.Redacted<string>[] }
  /** A key that a command on this machine prints, which the paired machine cannot run. */
  | { readonly kind: "command" }
  /** A key that a variable of this machine holds. The paired machine has its own variables, so the name could mean
   *  nothing or another key there. */
  | { readonly kind: "variable"; readonly name: string }
  /** A subscription or external login, which the paired machine makes again. */
  | { readonly kind: "sign-in" }

export interface ProfileProvider {
  readonly providerId: string
  readonly displayName: string
  readonly credential: ProfileCredential
}

/** The model settings of one provider's account, as the profile on this machine records them. */
export interface ProviderModelChoices {
  readonly enabled: readonly string[]
  readonly disabled: readonly string[]
  readonly preferFreeRoutes: boolean
}

/** The model settings of the profile, or why this machine could not read them. */
export type ProfileModelSettings =
  | { readonly kind: "read"; readonly manualProviders: ReadonlySet<string>; readonly providers: ReadonlyMap<string, ProviderModelChoices> }
  | { readonly kind: "unreadable"; readonly reason: string }

export interface SentProfile {
  readonly displayName: string
  /** In the order the command processes them: keys, then sign-ins. */
  readonly providers: readonly ProfileProvider[]
  readonly models: ProfileModelSettings
}

/** The machine and project the runtime serves, as the result lines name them. */
export interface SendDestination {
  readonly machine: string
  readonly project: string
  /** The machine's profile that takes the accounts. Without it, the one with the same display name does. */
  readonly profileId?: string
}

/** The terminal that the person sends from. */
export interface SendTerminal {
  /** Whether a person can answer at this terminal. Without one, a sign-in
   *  that needs a typed or pasted answer is skipped. Other sign-ins wait
   *  for the browser alone (PI-REMOTE-038). */
  readonly interactive: boolean
  /** Set by setup, which asks no yes or no question after the person starts
   *  it (PI-REMOTE-047): a paid account then never replaces the machine's
   *  free-plan account. Without it, the person decides. */
  readonly keepsFreePlan?: boolean
  readonly print: (line: string) => void
  /** Resolves with the trimmed answer. Rejects when the person presses
   *  Ctrl+C, input ends, or `signal` aborts. */
  readonly prompt: (question: string, options?: { readonly secret?: boolean; readonly keyHint?: false; readonly signal?: AbortSignal; readonly tokenPrefix?: string }) => Promise<string>
  /** Opens a sign-in page in this machine's browser, and resolves whether
   *  the browser took it. */
  readonly openUrl: (url: string) => Promise<boolean>
}

type SendRuntime = Pick<AttachedRuntimeClient, "query" | "dispatch" | "subscribe">

type Outcome =
  | { readonly kind: "copied" | "signed in" | "already there" }
  /** `later` marks a sign-in that waits for a person at a terminal. */
  | { readonly kind: "skipped"; readonly reason: string; readonly later?: true }

const SKIPPED_BY_PERSON = "skipped at the prompt"

function needsPerson(profile: string): Outcome {
  return { kind: "skipped", reason: `it needs a person at a terminal; to sign it in later, run \`flywheel remote profile send ${profile}\` in a terminal`, later: true }
}

/** Makes `profile` the default profile of the runtime's machine, creating it
 *  there when `destination` names none and no profile has its name, then sends each provider's keys or
 *  makes each sign-in again, and then the model settings. Prints one result
 *  line for each provider, and resolves true only when every provider ended
 *  copied, signed in, already there, or skipped because no person is at the
 *  terminal, the model settings were not refused, and at least one provider
 *  ended copied, signed in, or already there or the model settings were
 *  copied: a send that did nothing resolves false. Rejects with the
 *  runtime's reason when the profile cannot be selected. */
export async function sendProfile(runtime: SendRuntime, profile: SentProfile, destination: SendDestination, terminal: SendTerminal): Promise<boolean> {
  const notices = watchLoginNotices(runtime, terminal)
  try {
    const profileId = await selectDefaultProfile(runtime, profile.displayName, destination.profileId)
    terminal.print(`${profile.displayName} is now the default profile on ${destination.machine}.`)
    const { auth } = await runtime.query({ type: "authStatusSnapshot", scope: { kind: "defaults" } })
    if (auth.profile.id !== profileId) {
      // The project's own profile wins over the default, so this project's
      // views and sign-in notices show that profile, not the one sent.
      terminal.print(`${destination.project} on ${destination.machine} still uses the ${auth.profile.displayName} profile, which the project is bound to.`)
      const reason = `${destination.project} uses another profile; send again with --project naming a project that uses the default profile`
      for (const provider of profile.providers) terminal.print(`${provider.displayName}: skipped: ${reason}`)
      return false
    }
    const ended: { readonly provider: ProfileProvider; readonly outcome: Outcome }[] = []
    for (const provider of profile.providers) {
      const outcome = await sendProvider(runtime, notices, terminal, { profileId, profile: profile.displayName, machine: destination.machine }, provider, auth.providers.find((candidate) => candidate.providerId === provider.providerId))
      terminal.print(`${provider.displayName}: ${outcome.kind === "skipped" ? `skipped: ${outcome.reason}` : outcome.kind}`)
      ended.push({ provider, outcome })
    }
    const sent = ended.flatMap(({ provider, outcome }) => outcome.kind === "copied" || outcome.kind === "signed in" ? [provider.providerId] : [])
    const models = await sendModelSettings(runtime, profileId, profile.models, sent)
    if (models !== undefined) terminal.print(models.ok ? "Model settings: copied" : `Model settings: skipped: ${models.reason}`)
    const done = ended.some(({ outcome }) => outcome.kind !== "skipped") || models?.ok === true
    return done && ended.every(({ outcome }) => outcome.kind !== "skipped" || outcome.later === true) && models?.ok !== false
  } finally {
    notices.stop()
  }
}

/** Selects the profile `profileId`, else the one named `displayName`, as the
 *  runtime machine's default, and answers its id. Display names are unique
 *  without regard to case. */
async function selectDefaultProfile(runtime: SendRuntime, displayName: string, profileId: string | undefined): Promise<string> {
  const { auth } = await runtime.query({ type: "authStatusSnapshot", scope: { kind: "defaults" } })
  const existing = auth.profile.availableProfiles.find((candidate) => profileId === undefined ? candidate.displayName.toLowerCase() === displayName.toLowerCase() : candidate.id === profileId)
  const result = existing === undefined
    ? await runtime.dispatch({ type: "auth.profile.create", scope: { kind: "defaults" }, displayName })
    : await runtime.dispatch({ type: "auth.profile.select", scope: { kind: "defaults" }, id: existing.id })
  if ("ok" in result && !result.ok) throw new Error(result.error)
  if (!("id" in result)) throw new Error(`The machine did not select the ${displayName} profile.`)
  return result.id
}

/** Whether the machine's profile already holds the provider: an account that
 *  need not log in again, or a stored API key, which has no account row. */
function connected(status: AuthProviderStatus | undefined): boolean {
  if (status === undefined) return false
  return status.accounts.some((account) => !account.expired) || (status.accounts.length === 0 && status.source === "stored_key")
}

/** The profile a provider is sent into: its id on the machine, its name, and the machine. */
interface SendTarget {
  readonly profileId: string
  readonly profile: string
  readonly machine: string
}

async function sendProvider(runtime: SendRuntime, notices: LoginNotices, terminal: SendTerminal, { profileId, profile, machine }: SendTarget, provider: ProfileProvider, remote: AuthProviderStatus | undefined): Promise<Outcome> {
  if (connected(remote)) return { kind: "already there" }
  const credential = provider.credential
  if (credential.kind === "command") return { kind: "skipped", reason: "its key is a command that runs on this machine" }
  if (credential.kind === "variable") return { kind: "skipped", reason: `its key is the variable $${credential.name} of this machine; to use a variable there, log in on ${machine} and enter its name` }
  if (credential.kind === "keys") {
    for (const apiKey of credential.keys) {
      const result = await runtime.dispatch({ type: "auth.login", providerId: provider.providerId, profileId, apiKey })
      if (result.kind === "unsupported") return { kind: "skipped", reason: result.detail }
      if (result.kind === "failed") return { kind: "skipped", reason: result.message }
      if (result.kind !== "completed") return { kind: "skipped", reason: `${machine} did not take the key` }
    }
    return { kind: "copied" }
  }
  return await signIn(runtime, notices, terminal, { profileId, profile }, { providerId: provider.providerId, displayName: provider.displayName })
}

/** Runs one sign-in on the runtime's machine, as the Authentication sheet of
 *  a relay terminal does: the runtime reports each step, this terminal opens
 *  and prints each page and asks each question, and the account settles on
 *  the `auth` cursor. Leaving a step skips the provider and stops its flow
 *  there, and so does a step that needs an answer when no person is at the
 *  terminal. */
async function signIn(runtime: SendRuntime, notices: LoginNotices, terminal: SendTerminal, { profileId, profile }: Pick<SendTarget, "profileId" | "profile">, target: LoginTarget): Promise<Outcome> {
  let operationId: string | undefined
  const stop = async (): Promise<void> => {
    if (operationId !== undefined) await runtime.dispatch({ type: "auth.login.cancel", operationId }).catch(() => undefined)
  }
  const adopt = (result: RuntimeAuthLoginResult): RuntimeAuthLoginResult => {
    if (result.kind === "prompt" || result.kind === "device_code" || result.kind === "browser") operationId = result.operationId
    return result
  }
  let result = adopt(await runtime.dispatch({ type: "auth.login", providerId: target.providerId, profileId }))
  for (;;) {
    const outcome = loginOutcome(result, target, undefined)
    if (outcome.kind === "ignored") return { kind: "skipped", reason: "the sign-in ended without an account" }
    if (outcome.kind === "failed") return { kind: "skipped", reason: outcome.message }
    if (outcome.kind === "connected") return { kind: "signed in" }
    const step: LoginStep = outcome.step
    if (!terminal.interactive && step.kind === "prompt") {
      await stop()
      return needsPerson(profile)
    }
    if (step.kind === "prompt") {
      const answer = await ask(terminal, step.prompt)
      if (answer === undefined) {
        await stop()
        return { kind: "skipped", reason: SKIPPED_BY_PERSON }
      }
      result = adopt(await runtime.dispatch({ type: "auth.login.answer", providerId: target.providerId, operationId: step.operationId, answer }))
      continue
    }
    if (step.kind !== "device-code" && step.kind !== "browser") return { kind: "skipped", reason: `the machine asked for a ${step.kind} step that this command does not take` }
    let ended = await settledOrLeft(runtime, notices, terminal, step)
    // The sign-in stays open there after a refused token, so the person reads why and answers again.
    while (ended.kind === "input-refused") ended = await settledOrLeft(runtime, notices, terminal, step, ended.message)
    if (ended.kind === "needs-person" || ended.kind === "left") {
      await stop()
      return ended.kind === "needs-person" ? needsPerson(profile) : { kind: "skipped", reason: ended.reason }
    }
    if (ended.kind === "completed") return { kind: "signed in" }
    if (ended.kind === "failed") return { kind: "skipped", reason: ended.message }
    // The account question waits for a person, and none is at this terminal.
    if (!terminal.interactive) {
      await stop()
      return needsPerson(profile)
    }
    if (terminal.keepsFreePlan === true) {
      await stop()
      return { kind: "skipped", reason: `the free-plan account stays; to replace it, run \`flywheel remote profile send ${profile}\` in a terminal` }
    }
    const confirmed = await confirm(terminal.prompt, `${ended.message} Replace it?`).catch(() => false)
    if (!confirmed) {
      await stop()
      return { kind: "skipped", reason: "the free-plan account stays" }
    }
    result = adopt(await runtime.dispatch({ type: "auth.login.answer", providerId: target.providerId, operationId: ended.operationId, answer: "confirm" }))
  }
}

/** Asks a flow's question before it starts, and answers undefined when the
 *  person leaves it: Ctrl+C, or an empty answer to a question with no default. */
async function ask(terminal: SendTerminal, prompt: RuntimeAuthLoginPrompt): Promise<string | undefined> {
  const example = prompt.placeholder === undefined ? "" : `, for example ${prompt.placeholder}`
  const answer = await terminal.prompt(`${prompt.message}${example} (Enter: ${prompt.allowEmpty === true ? "leave blank" : "skip"}) `).catch(() => undefined)
  return answer === "" && prompt.allowEmpty !== true ? undefined : answer
}

/** Listen before showing the page. Only the first of a browser return and
 *  a pasted answer can complete the operation. Enter or Ctrl+C leaves it. With
 *  `refusal`, the page is already open and the sign-in refused the last answer
 *  for that reason. */
async function settledOrLeft(runtime: SendRuntime, notices: LoginNotices, terminal: SendTerminal, step: Extract<LoginStep, { kind: "device-code" | "browser" }>, refusal?: string): Promise<LoginEnding | { readonly kind: "needs-person" } | { readonly kind: "left"; readonly reason: string }> {
  const asking = new AbortController()
  try {
    const listener = step.kind === "browser" ? await listenForBrowserReturn(step.authorizeUri, asking.signal) : undefined
    if (step.kind === "browser" && !listener && !terminal.interactive) return { kind: "needs-person" }
    const page = step.kind === "device-code" ? step.verificationUri : step.authorizeUri
    if (refusal !== undefined) terminal.print(`${step.provider.displayName}: ${refusal}`)
    else {
      terminal.print(step.kind === "device-code" && step.userCode !== undefined
        ? `${step.provider.displayName}: open ${page} and enter the code ${step.userCode}.`
        : `${step.provider.displayName}: sign in at ${page}`)
      if (step.kind === "browser" && step.token !== undefined && terminal.interactive) terminal.print(step.token.hint)
      void terminal.openUrl(page).catch(() => undefined)
    }
    const settled = notices.ended(step.operationId)
    const answers: Promise<Redacted.Redacted<string> | undefined>[] = []
    if (listener) answers.push(listener.address)
    if (terminal.interactive) {
      const question = step.kind === "browser"
        ? terminal.prompt(`${listener ? BROWSER_LOGIN_COPY.waiting : BROWSER_LOGIN_COPY.paste} (Enter: skip) `, { secret: true, keyHint: false, signal: asking.signal, ...(step.token === undefined ? {} : { tokenPrefix: step.token.prefix }) })
        : terminal.prompt("Approve the sign-in in the browser (Enter: skip) ", { signal: asking.signal })
      answers.push(question.then((text) => step.kind === "browser" && text ? Redacted.make(text) : undefined, () => undefined))
    }
    if (answers.length === 0) return await settled
    const answered = Promise.race(answers).then(async (input) => {
      if (asking.signal.aborted) return settled
      if (!input) return { kind: "left", reason: SKIPPED_BY_PERSON } as const
      asking.abort()
      const completion = await runtime.dispatch({ type: "auth.login.complete", operationId: step.operationId, input })
      return completion.ok ? settled : { kind: "left", reason: completion.error } as const
    })
    return await Promise.race([settled, answered])
  } finally {
    asking.abort()
  }
}

/** What ends the wait for one login step: the login's end, the question it asks before it stores the account, or an
 *  input that it refused. */
type LoginEnding = AuthOperationSettlement | AuthOperationConfirmation | NonNullable<RuntimeAuthView["inputRefusal"]>

interface LoginNotices {
  /** Resolves with what ends the wait for the current step of `operationId`. */
  ended(operationId: string): Promise<LoginEnding>
  stop(): void
}

/** Follows the defaults auth view for the end of each login and prints its
 *  progress messages. It subscribes before the first login, so no notice the
 *  runtime publishes is missed. */
function watchLoginNotices(runtime: SendRuntime, terminal: SendTerminal): LoginNotices {
  const cursor = cursorKey(authStatusCursor())
  const endings = new Map<string, LoginEnding>()
  const waiters = new Map<string, (ended: LoginEnding) => void>()
  let progress: string | undefined
  const record = (operationId: string, ended: LoginEnding): void => {
    const waiter = waiters.get(operationId)
    waiters.delete(operationId)
    if (waiter === undefined) endings.set(operationId, ended)
    else waiter(ended)
  }
  const observe = (auth: RuntimeAuthView): void => {
    if (auth.settlement !== undefined) record(auth.settlement.operationId, auth.settlement)
    if (auth.confirmation !== undefined) record(auth.confirmation.operationId, auth.confirmation)
    if (auth.inputRefusal !== undefined) record(auth.inputRefusal.operationId, auth.inputRefusal)
    if (auth.progress !== undefined && auth.progress.message !== progress) {
      progress = auth.progress.message
      terminal.print(progress)
    }
  }
  const stop = runtime.subscribe((event) => {
    if (event.type !== "patch" || cursorKey(event.patch.cursor) !== cursor) return
    const payload = event.patch.payload
    if (payload.kind === "auth.changed") observe(payload.auth)
  })
  return {
    ended(operationId) {
      const known = endings.get(operationId)
      endings.delete(operationId)
      if (known !== undefined) return Promise.resolve(known)
      return new Promise((resolve) => { waiters.set(operationId, resolve) })
    },
    stop,
  }
}

/** Sends the profile's model settings for each provider that this command
 *  connected, after the connection, because a model is chosen only on a
 *  connected account. Answers undefined when there is nothing to send. */
async function sendModelSettings(runtime: SendRuntime, profileId: string, models: ProfileModelSettings, sent: readonly string[]): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string } | undefined> {
  if (models.kind === "unreadable") return { ok: false, reason: models.reason }
  const failed: string[] = []
  try {
    const { auth } = await runtime.query({ type: "authStatusSnapshot", scope: { kind: "defaults" } })
    let changed = false
    for (const providerId of sent) {
      const status = auth.providers.find((candidate) => candidate.providerId === providerId)
      if (!status?.modelCapable) continue
      const target = modelTarget(status)
      if (target === undefined) {
        failed.push(status.displayName)
        continue
      }
      const result = await sendProviderSettings(runtime, profileId, target, !models.manualProviders.has(providerId), models.providers.get(providerId))
      if (result === "failed") failed.push(status.displayName)
      if (result === "copied") changed = true
    }
    if (!changed && failed.length === 0) return undefined
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
  }
  return failed.length === 0 ? { ok: true } : { ok: false, reason: `the machine did not take them for ${failed.join(", ")}` }
}

/** The account that a provider's model settings address: its one account. A
 *  provider with several accounts on the machine has no account that the
 *  settings of this machine's account name. */
function modelTarget(status: AuthProviderStatus): ProviderModelTarget | undefined {
  if (status.kind === "singleton") return { kind: "singleton", providerId: status.providerId }
  const [only, ...others] = status.accounts
  return status.kind === "subscription" && only !== undefined && others.length === 0
    ? { kind: "subscription", providerId: status.providerId, accountCorrelationId: only.accountCorrelationId }
    : undefined
}

// Allow a burst of revisions from a background audit, one per model and
// one at the end. Each query already waits for the profile refresh.
const MODEL_SETTINGS_ATTEMPTS = 16

async function sendProviderSettings(runtime: SendRuntime, profileId: string, target: ProviderModelTarget, enabled: boolean, choices: ProviderModelChoices | undefined): Promise<"copied" | "unchanged" | "failed"> {
  for (let attempt = 1; ; attempt += 1) {
    const view = await runtime.query({ type: "provider_models.query", profileId, target })
    try {
      return await applyProviderSettings(runtime, view, enabled, choices)
    } catch (cause) {
      if (attempt >= MODEL_SETTINGS_ATTEMPTS || !isStaleProviderModelMutation(errorMessage(cause))) throw cause
    }
  }
}

/** Sends the provider default even without account choices. Each change
 *  carries the eligibility revision of the change before it. */
async function applyProviderSettings(runtime: SendRuntime, view: ProviderModelView, enabled: boolean, choices: ProviderModelChoices | undefined): Promise<"copied" | "unchanged" | "failed"> {
  const { profileId, target } = view
  let revision = view.eligibilityRevision
  const changeDefault = view.autoEnableNewModels !== enabled
  if (changeDefault) {
    const result = await runtime.dispatch({ type: "provider_models.set_auto_enable", queriedProfileId: profileId, queriedEligibilityRevision: revision, target, enabled })
    if (!("eligibilityRevision" in result)) return "failed"
    revision = result.eligibilityRevision
  }
  if (choices === undefined) return changeDefault ? "copied" : "unchanged"
  const rows = new Map(view.rows.map((row) => [row.modelId, row.checked]))
  const wanted = [...choices.enabled.map((modelId) => [modelId, true] as const), ...choices.disabled.map((modelId) => [modelId, false] as const)]
  for (const [modelId, checked] of wanted) {
    if (!rows.has(modelId) || rows.get(modelId) === checked) continue
    const result = await runtime.dispatch({ type: "provider_model.set", queriedProfileId: profileId, queriedEligibilityRevision: revision, target, modelId, checked })
    if (!("eligibilityRevision" in result)) return "failed"
    revision = result.eligibilityRevision
  }
  if (view.freeRoutes !== undefined && view.freeRoutes.enabled !== choices.preferFreeRoutes) {
    const result = await runtime.dispatch({ type: "provider_free_routes.set", queriedProfileId: profileId, queriedEligibilityRevision: revision, target, enabled: choices.preferFreeRoutes })
    if ("ok" in result && result.ok === false) return "failed"
  }
  return "copied"
}
