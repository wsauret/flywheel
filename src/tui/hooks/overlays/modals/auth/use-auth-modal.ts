import { Redacted } from "effect"
import { batch, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { apiKeyReference } from "../../../../../infra/providers/auth/store/api-key-reference.js"

import type { RuntimeAuthLoginResult } from "../../../../../protocol/auth/auth-login-protocol-types.js"
import type { AuthOperationConfirmation, AuthOperationSettlement, AuthProviderAccountStatus, RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import { keptFreePlanMessage, loginOutcome } from "../../../../../protocol/client/auth-login.js"
import { currentOf, shownOf, standsIn } from "../../../../../protocol/client/runtime/reading/reading.js"
import type { HeldReading } from "../../../state/domains/create-reading.js"
import type { AuthProfileScopeLabel } from "../profile/auth-profile-selection.js"
import { asksRetry } from "../../../../components/modal/reading-retry.js"
import { createListModalKeys } from "../../../../components/modal/select/modal-list-keys.js"
import type { ModalHandle } from "../../../../components/modal-stack.js"
import { paidModeAwaitsAnswer, type SubscriptionSpendConsentView } from "../../../../../protocol/auth/subscription-spend-consent-protocol-types.js"
import { SUBSCRIPTION_SPEND_CONSENT_COPY } from "../../../../components/modal/modal-copy.js"
import { authRowKey, buildAuthRows, buildProviderOptions, isConfigured, nestedAuthViewProviderId, refreshProviderSettings, soleAccount, type ProviderOption } from "../../../../modals/auth/auth-modal-options.js"
import { createAuthModalDisconnect, resolveDisconnect } from "./dialogs/auth-modal-disconnect.js"
import { createAuthModalServer } from "./dialogs/auth-modal-server.js"
import { createAuthModalDeviceCodeCopy } from "./login/auth-modal-device-code.js"
import { createAuthModalProfileControls } from "./auth-modal-profile-controls.js"
import { createAuthModalModelActions } from "./auth-modal-model-actions.js"
import { actsOnScope, createAuthModalInput } from "./auth-modal-input.js"
import { createAuthModalLoginQuestion } from "./auth-modal-login-question.js"
import { createAuthModalBrowserStep } from "./login/auth-modal-browser-step.js"
import { createAuthModalLoginSettlement } from "./login/auth-modal-login-settlement.js"
import { createAuthModalAccountActions, ownsTarget } from "./auth-modal-account-actions.js"
import { createAuthModalSettingEdits } from "./auth-modal-setting-edits.js"
import { createAuthModalLoginInput } from "./auth-modal-login-input.js"
import { useSubscriptionSpendConsentControl } from "./use-subscription-spend-consent-control.js"
import { createAuthModalProviderSettings } from "./auth-modal-provider-settings.js"
import { createAuthModalProviderModelControls } from "./auth-modal-provider-model-controls.js"
import type { AuthModalDeps, AuthModalHook, AuthModalState, ManualLogin } from "./auth-modal-types.js"
import type { TextEditorPresentation } from "../../../../terminal/keymap/text-entry.js"

export function useAuthModal(deps: AuthModalDeps): AuthModalHook {
  const [state, setState] = createStore<AuthModalState>({
    view: { kind: "list" },
    login: undefined,
    disconnect: undefined,
    cursor: 0,
    providers: [],
    apiKeyDraft: "",
    textDraft: "",
    attemptId: 0,
    attemptKind: undefined,
  })
  const apiKeyDraft = () => state.apiKeyDraft
  const textDraft = () => state.textDraft
  const [defaults, setDefaults] = createSignal<HeldReading<RuntimeAuthView>>()
  const heldAuth = () => (defaults()?.held ?? deps.auth)()
  const refreshAuth = () => { const source = defaults(); if (source) void source.refresh(); else deps.refreshAuth() }
  /** What the modal draws, also while the chat in front changes. Every decision to act takes `activeAuth`. */
  const shownAuth = () => shownOf(heldAuth())
  const activeAuth = () => currentOf(heldAuth())?.value
  const waits = () => standsIn(heldAuth())
  function profileBaseScope() {
    if (defaults()) return { kind: "defaults" as const }
    return deps.authProfileSelection?.scope() ?? { kind: "defaults" as const }
  }
  const profileScopeLabel = () => profileBaseScope().kind === "defaults" ? "New sessions" as const : "This session" as const
  /** The scope that the drawn auth belongs to. */
  const shownScopeLabel = createMemo<AuthProfileScopeLabel>((previous) => waits() ? previous : profileScopeLabel(), untrack(profileScopeLabel))
  const order = new Map<string, number>()
  let orderProfileId: string | undefined
  const rowsFor = (providers: readonly ProviderOption[], auth = shownAuth()) =>
    buildAuthRows(providers, auth?.profile, shownScopeLabel(), state.attemptKind === "profile", auth?.subscriptionSpendConsent, auth?.fileAttention, order)
  let attemptCounter = 0
  // Private lifecycle handle for the current attempt's external work, not a
  // second authority: the store's attemptId decides whether an attempt is
  // current; this handle only stops the runtime's login flow.
  let attemptAbort: AbortController | undefined
  // The modal entry this modal instance owns. A completion closes or reports
  // into that exact entry, never into whatever modal is current later.
  let entry: ModalHandle | undefined
  let providerModelsRequest = 0
  /** Invalidate in the store first, then abort the live scope, so a provider
   *  that resolves despite the abort finds its attempt already superseded. */
  function invalidateAttempt(): void {
    loginQuestion.cancel()
    setState("login", undefined)
    if (state.attemptId !== 0 || state.attemptKind !== undefined) setState({ attemptId: 0, attemptKind: undefined })
    const abort = attemptAbort
    attemptAbort = undefined
    abort?.abort()
  }

  function beginAttempt(kind: "provider" | "profile" = "provider") {
    invalidateAttempt()
    const id = ++attemptCounter
    const controller = new AbortController()
    attemptAbort = controller
    setState({ attemptId: id, attemptKind: kind })
    return { id, signal: controller.signal }
  }

  function attemptCurrent(id: number): boolean {
    return state.attemptId === id
  }

  /** Accept an attempt's completion: true only when the attempt is still the
   *  current one. All success/failure side effects gate on this acceptance. */
  function settleAttempt(id: number): boolean {
    if (!attemptCurrent(id)) return false
    setState({ attemptId: 0, attemptKind: undefined })
    attemptAbort = undefined
    return true
  }
  /** Whether the login's profile and account still stand. The chat in front does not matter: a login writes to its
   *  profile, so a form for the same profile stays when another chat comes to the front. */
  function loginCurrent(login: ManualLogin, published = shownAuth()): boolean {
    return ownsTarget(published, login, login.accountIdsAtLogin)
  }

  function refreshProviders(published = shownAuth()): void {
    // Read the old selection before the new profile starts pinning its inventory.
    const selected = authRows()[state.cursor]
    if (orderProfileId !== published?.profile.id) {
      order.clear()
      orderProfileId = published?.profile.id
    }
    const providers = buildProviderOptions(published?.providers ?? [], published?.subscriptionSpendConsent)
    const rows = rowsFor(providers, published)
    if (resolveDisconnect(providers, state.disconnect, published?.profile.id) === undefined) setState("disconnect", undefined)
    if ((state.login && !loginCurrent(state.login, published)) || (state.view.kind === "rename-input" && !ownsTarget(published, state.view))) {
      invalidateAttempt()
      resetInputEditors()
      setState({ view: { kind: "list" } })
      deps.showToast({ message: "The profile or account changed. Reopen the form to continue.", variant: "warning" })
    }
    const nested = nestedAuthViewProviderId(state.view)
    if (entry?.isOpen() && modelActions.refreshAccounts(published)) {
      setState("providers", providers)
      return
    }
    if (nested !== undefined && !loginQuestion.ownsLogin() && !providers.some((option) => option.id === nested)) {
      if (state.view.kind === "api-key-input") resetInputEditors()
      invalidateAttempt()
      setState({ view: { kind: "list" } })
    }
    const key = selected && authRowKey(selected)
    const sameRow = state.providers.length === 0 && selected?.kind === "add-server" ? -1 : rows.findIndex(row => authRowKey(row) === key)
    const parent = selected?.kind === "account" ? rows.findIndex(row => row.kind === "provider" && !row.add && row.option.id === selected.option.id) : -1
    const fallback = Math.min(state.cursor, rows.length - 1)
    const cursor = sameRow >= 0 ? sameRow : parent >= 0 ? parent
      : rows[fallback]?.kind === "provider" || rows[fallback]?.kind === "account" ? fallback
      : rows.findIndex(row => row.kind === "provider" || row.kind === "account" || row.kind === "add-server")
    if (state.view.kind === "provider-settings") {
      const refreshed = refreshProviderSettings({ ...state.view, originCursor: cursor }, providers)
      setState({ providers, cursor, view: refreshed.view })
    } else setState({ providers, cursor })
  }

  const loginSettlement = createAuthModalLoginSettlement({ ...deps, auth: activeAuth })
  const loginInput = createAuthModalLoginInput({
    state, auth: activeAuth, scope: profileBaseScope, run: runLogin,
    // A plain write merges, and would keep the account ids of the login that asked for this key.
    setLogin: login => setState("login", reconcile(login)),
    view: () => state.view, text: textDraft, reset: resetInputEditors, attemptCurrent,
    show: (view, draft) => setState({ view, ...(draft === undefined ? {} : { textDraft: draft }) }),
    prepare: () => modalInput.prepare(), submitQuestion: (text) => loginQuestion.submit(text),
  })

  const runBrowserStep = createAuthModalBrowserStep({
    signInPage: deps.signInPage, dispatch: deps.appService.dispatch, awaitSettlement: loginSettlement.awaitSettlement, awaitAnswer: loginInput.awaitAnswer,
    show: (view) => setState({ textDraft: "", view }), openSignInPage,
  })

  function resetInputEditors(): void {
    setState({ apiKeyDraft: "", textDraft: "" })
    modalInput.reset()
  }

  /** Refresh keeps the list cursor on the same row by identity, even in nested views. */
  function navigateToList(): void {
    invalidateAttempt()
    resetInputEditors()
    batch(() => {
      setState({ view: { kind: "list" } })
      refreshProviders()
    })
  }

  function navigateToProfile(): void {
    invalidateAttempt()
    resetInputEditors()
    setState({ view: { kind: "list" }, cursor: 0 })
    refreshProviders()
  }
  const accountActions = createAuthModalAccountActions({
    ...deps,
    auth: activeAuth,
    beginAttempt,
    settleAttempt,
  })
  const settingEdits = createAuthModalSettingEdits({
    ...deps, auth: heldAuth, view: () => state.view, draft: textDraft, leave: navigateToList, accountEdit: accountActions.renameEdit,
  })
  const authRows = createMemo(() => settingEdits.rows(rowsFor(state.providers)))
  const profileControls = createAuthModalProfileControls({
    auth: activeAuth, heldAuth,
    appService: deps.appService,
    showToast: deps.showToast,
    rows: authRows,
    cursor: () => state.cursor,
    attemptPending: () => state.attemptKind === "profile",
    baseScope: profileBaseScope,
    view: () => state.view,
    setEditor: (view, draft) => { setState({ view, textDraft: draft }); modalInput.prepare() },
    setDeleteConfirmation: (view) => setState("view", reconcile(view)),
    beginAttempt,
    attemptCurrent,
    settleAttempt,
    restoreList: navigateToProfile,
    invalidateProviderModels: () => { providerModelsRequest++ },
  })
  const modelActions = createAuthModalModelActions({
    appService: deps.appService,
    scope: profileBaseScope,
    auth: shownAuth,
    pop: deps.modal.pop,
    view: () => state.view,
    setView: (view) => setState({ view }),
    restoreList: (cursor = 0) => setState({ view: { kind: "list" }, cursor }),
    nextRequest: () => ++providerModelsRequest,
    currentRequest: () => providerModelsRequest,
    profilePending: () => state.attemptKind === "profile",
    closeAuthModal,
  })
  const subscriptionSpendConsent = useSubscriptionSpendConsentControl({
    dispatch: deps.appService.dispatch,
    refresh: async (profileId) => {
      const snapshot = await deps.appService.query({ type: "authStatusSnapshot", scope: profileBaseScope() })
      if (snapshot.auth.profile.id !== profileId) return undefined
      return { consent: snapshot.auth.subscriptionSpendConsent, snapshotPosition: snapshot.snapshotPosition }
    },
    onAnswered: afterPaidUseQuestion,
    onAnswerFailed: () => { deps.showToast({ message: SUBSCRIPTION_SPEND_CONSENT_COPY.answerFailed, variant: "warning", duration: 8000 }); afterPaidUseQuestion() },
    onDismissedTickFailed: (feedback) => deps.showToast({ message: `Flywheel could not save paid-use settings. ${feedback}`, variant: "warning", duration: 8000 }),
    openBrowser: deps.openBrowser,
  })

  /** One question per account: the next account still waiting is asked from
   *  the committed view; when none is, the question returns where it came
   *  from, the provider list after a login or nothing after a startup ask. */
  function afterPaidUseQuestion(consent?: SubscriptionSpendConsentView, snapshotPosition?: number): void {
    const view = state.view
    if (view.kind !== "paid-use-question") return
    const auth = activeAuth()
    const next = consent?.kind === "available" ? consent.accounts.find((account) => account.modes.some(paidModeAwaitsAnswer)) : undefined
    if (next && auth && consent && snapshotPosition !== undefined && entry?.isOpen() && providerSettings.showPaidUseQuestion({ ...auth, subscriptionSpendConsent: consent }, snapshotPosition, next, entry, view.returnTo)) return
    if (view.returnTo === "list") navigateToList()
    else closeAuthModal()
  }
  const server = createAuthModalServer({ ...deps, profile: () => activeAuth()?.profile, focusServer: focusProvider })
  const deviceCode = createAuthModalDeviceCodeCopy({ ...deps, view: () => state.view })
  const disconnect = createAuthModalDisconnect({
    profileId: () => shownAuth()?.profile.id,
    providers: () => state.providers,
    target: () => state.disconnect,
    setTarget: (target) => setState("disconnect", target),
    disconnect: (target, label) => {
      if (state.view.kind === "provider-settings") subscriptionSpendConsent.close()
      void accountActions.disconnect(target, label)
    },
  })
  const providerModelControls = createAuthModalProviderModelControls({
    view: () => state.view, profileId: () => activeAuth()?.profile.id, dispatch: deps.appService.dispatch, query: deps.appService.query,
    setView: (view) => setState({ view }), closeConsent: subscriptionSpendConsent.close,
    loadModels: modelActions.loadProviderModels,
  })
  const providerSettings = createAuthModalProviderSettings({
    appService: deps.appService,
    consent: subscriptionSpendConsent,
    showToast: deps.showToast,
    openBrowser: deps.openBrowser,
    profileScopeLabel,
    profileId: () => activeAuth()?.profile.id,
    scope: profileBaseScope,
    owner: () => entry,
    currentView: () => state.view,
    attemptCurrent,
    showSettings: (view, providers) => setState({ view, ...(providers === undefined ? {} : { providers }), cursor: view.originCursor }),
    openAuthModal,
    closeAuthModal,
    returnToList: (originCursor) => setState({ view: { kind: "list" }, cursor: originCursor }),
    reconnectAccount: loginInput.start,
    requestDisconnect: disconnect.request,
    renameAccount,
    addAccount: loginInput.start,
    openModels: providerModelControls.openModels,
    toggleFreeRoutes: providerModelControls.toggleFreeRoutes,
    authFilePath: () => {
      const auth = activeAuth()
      if (!auth) throw new Error("Authentication status is unavailable")
      return auth.authFilePath
    },
  })

  /** Escape and the frame's close affordance: cancel any live attempt and
   *  dismiss the whole modal stack, settings root included. On the paid-use
   *  question, closing is the answer "keep paid use off", recorded first. */
  function closeAuthModal(): void {
    if (state.view.kind === "profile-delete-confirmation" && state.view.phase === "ready" && state.attemptKind === "profile") return
    const consent = subscriptionSpendConsent.state()
    if (consent.kind === "detail" && consent.surface === "question") { void subscriptionSpendConsent.decline(); return }
    subscriptionSpendConsent.close()
    deps.modal.clear()
  }

  /** The left arrow at the provider list: pop this entry back to settings. */
  function backToSettings(): void {
    invalidateAttempt()
    resetInputEditors()
    entry?.close()
  }

  function renameAccount(option: ProviderOption, account: AuthProviderAccountStatus): void {
    const profileId = activeAuth()?.profile.id
    if (profileId === undefined) return
    setState({ textDraft: account.label ?? "", view: { kind: "rename-input", profileId, providerId: option.id, instanceId: account.instanceId, accountCorrelationId: account.accountCorrelationId, label: account.displayLabel } })
    modalInput.prepare()
  }

  /** Runs one login in the runtime that serves this session, which owns every
   *  credential write. The request names the profile the modal shows and who
   *  opens the sign-in page. Leaving the attempt (Escape, the left arrow, a
   *  closed modal, a newer attempt) stops the runtime's flow. */
  async function runLogin(target: ManualLogin, apiKey?: string): Promise<void> {
    if (!loginCurrent(target)) { navigateToList(); return }
    const attempt = beginAttempt()
    const { profileId, providerId, instanceId: reconnectInstanceId } = target
    const accountIdsAtLogin = activeAuth()?.providers.find((provider) => provider.providerId === providerId)?.accounts.map((account) => account.instanceId) ?? []
    const login: ManualLogin = { ...target, accountIdsAtLogin }
    setState("login", login)
    const owner = entry
    const loginTarget = { providerId, displayName: login.label }
    let operationId: string | undefined
    const cancelOperation = (): void => { if (operationId !== undefined) void deps.appService.dispatch({ type: "auth.login.cancel", operationId }).catch(() => {}) }
    attempt.signal.addEventListener("abort", cancelOperation, { once: true })
    /** Records the operation an answer names; one that arrives after the attempt ended is stopped at once. */
    const adopt = (result: RuntimeAuthLoginResult): RuntimeAuthLoginResult => {
      if (result.kind === "prompt" || result.kind === "device_code" || result.kind === "browser") operationId = result.operationId
      if (attempt.signal.aborted) cancelOperation()
      return result
    }
    try {
      let result = adopt(await deps.appService.dispatch({
        type: "auth.login", providerId, profileId, ...deps.signInPage.request,
        ...(reconnectInstanceId === undefined ? {} : { instanceId: reconnectInstanceId }),
        ...(apiKey === undefined ? {} : { apiKey: Redacted.make(apiKey) }),
      }))
      let settlement: AuthOperationSettlement | undefined
      /** Asks the runtime's question before a new account replaces free-plan accounts, and returns the runtime's answer,
       *  or undefined when the person keeps the free-plan account, which ends the login as their choice. */
      const confirmReplace = async (question: AuthOperationConfirmation): Promise<RuntimeAuthLoginResult | undefined> => {
        const replace = await loginInput.confirm(attempt.id, attempt.signal, login, question.message)
        if (!attemptCurrent(attempt.id) || !loginCurrent(login)) return
        if (replace) return adopt(await deps.appService.dispatch({ type: "auth.login.answer", providerId, operationId: question.operationId, answer: "confirm" }))
        cancelOperation()
        if (settleAttempt(attempt.id)) {
          deps.showToast({ message: keptFreePlanMessage(login.label), variant: "info" })
          if (owner?.isOpen()) navigateToList()
        }
        return undefined
      }
      for (;;) {
        if (!attemptCurrent(attempt.id)) return
        const outcome = loginOutcome(result, loginTarget, reconnectInstanceId)
        if (outcome.kind === "ignored") {
          if (settleAttempt(attempt.id) && owner?.isOpen()) navigateToList()
          return
        }
        if (outcome.kind === "failed") throw new Error(outcome.message)
        if (outcome.kind === "connected") break
        const step = outcome.step
        if (step.kind === "prompt") {
          const answer = await loginInput.ask(attempt.id, attempt.signal, login, step.prompt)
          if (!attemptCurrent(attempt.id) || !loginCurrent(login)) return
          result = adopt(await deps.appService.dispatch({ type: "auth.login.answer", providerId, operationId: step.operationId, answer }))
          continue
        }
        if (step.kind === "needs-key") {
          // The runtime says this provider takes a key: ask for it, as selecting the provider does.
          if (settleAttempt(attempt.id)) loginInput.apiKeyInput(target)
          return
        }
        if (step.kind !== "device-code" && step.kind !== "browser") throw new Error(`${login.label} answered with an unexpected login step: ${step.kind}`)
        let ended: AuthOperationSettlement | AuthOperationConfirmation
        if (step.kind === "device-code") {
          showDeviceCode(attempt.id, login, step.userCode, step.verificationUri)
          openSignInPage(step.verificationUri)
          ended = await loginSettlement.awaitSettlement(step.operationId, attempt.signal)
        } else {
          // This step can end in an account question while the login attempt stays open.
          const ending = await runBrowserStep(step, login, { signal: attempt.signal, current: () => attemptCurrent(attempt.id) && loginCurrent(login) })
          if (ending === undefined) return
          ended = ending
        }
        if (ended.kind !== "confirmation") { settlement = ended; break }
        const answered = await confirmReplace(ended)
        if (answered === undefined) return
        result = answered
      }
      if (settlement?.kind === "failed") throw new Error(settlement.message)
      if (!attemptCurrent(attempt.id)) return
      const review = apiKey === undefined ? await providerSettings.reviewNewSubscriptionSpend(attempt.id, login, new Set(accountIdsAtLogin)) : "none"
      if (!attemptCurrent(attempt.id)) return
      if (!settleAttempt(attempt.id)) return
      if (review === "opened") { setState("login", undefined); return }
      deps.showToast(apiKey === undefined ? { message: `Connected to ${login.label}.`, variant: "success" } : { message: `${login.label} API key saved${apiKeyReference(apiKey)?.kind === "variable" ? ` as ${apiKey}` : ""}`, variant: "success" })
      if (owner?.isOpen()) navigateToList()
    } catch (err) {
      if (!settleAttempt(attempt.id)) return
      if (apiKey !== undefined) {
        deps.showToast({ message: `API key save failed: ${errorMessage(err)}`, variant: "error" })
        return
      }
      deps.showToast({ message: `${login.label} login failed: ${errorMessage(err)}`, variant: "error", duration: 8000 })
      if (owner?.isOpen()) navigateToList()
    }
  }


  function selectProvider(index: number): void {
    if (state.attemptKind === "profile" || waits()) return
    const row = authRows()[index]
    if (row?.kind === "profile") {
      if (!profileControls.profileControlsAvailable()) return
      setState("cursor", index)
      deps.openProfileSwitcher?.()
      return
    }
    if (row?.kind === "account") {
      setState("cursor", index)
      void providerSettings.openAccountSettings(row.option, row.account, row.capabilityAccount, index)
      return
    }
    if (row?.kind === "add-server") { setState("cursor", index); server.open(); return }
    if (row?.kind !== "provider") return
    const option = row.option
    setState("cursor", index)

    if (row.add) { loginInput.start(option); return }

    // A misconfigured [custom_providers] or [local_providers] entry cannot serve;
    // selecting it surfaces the loader's rejection reason so the user can fix the TOML.
    if (option.source === "misconfigured") {
      deps.showToast({ message: `${option.label}: ${option.detail ?? "invalid provider entry in flywheel.toml"}`, variant: "error", duration: 8000 })
      return
    }

    const account = soleAccount(option)
    if (option.attention !== undefined || isConfigured(option)) {
      if (account !== undefined) void providerSettings.openAccountSettings(option, account, row.capabilityAccount, index)
      else providerSettings.openProviderSettings(option, { kind: "provider", modelTarget: { kind: "singleton", providerId: option.id } }, index)
      return
    }

    loginInput.start(option)
  }

  function appendSelectedSubscription(): boolean {
    if (state.attemptKind === "profile") return false
    const row = authRows()[state.cursor]
    if ((row?.kind !== "provider" && row?.kind !== "account" && row?.kind !== "provider-group") || row.option.kind !== "subscription") return false
    loginInput.start(row.option)
    return true
  }

  /** A page the runtime reported without opening it opens here, where the
   *  person sits; its address stays on screen either way. */
  function openSignInPage(url: string): void {
    if (deps.signInPage.opensLocally) void deps.openBrowser(url).catch(() => false)
  }

  function showDeviceCode(attemptId: number, option: ManualLogin, userCode: string | undefined, url: string): void {
    if (!attemptCurrent(attemptId)) return
    resetInputEditors()
    setState("view", { kind: "device-code", providerId: option.providerId, label: option.label, ownerLabel: option.ownerLabel, url, ...(userCode === undefined ? {} : { userCode }) })
    if (userCode !== undefined) deviceCode.copyShown(userCode)
  }


  const handleListKey = createListModalKeys({
    rows: authRows,
    cursor: () => state.cursor,
    setCursor: (index) => setState("cursor", index),
    onSelect: selectProvider,
    onClose: closeAuthModal,
    selectable: (row) => row.kind !== "heading" && row.kind !== "provider-group" && row.kind !== "file-attention",
    extra: (evt) => {
      if (evt.name.toLowerCase() === "left") {
        evt.preventDefault?.()
        backToSettings()
        return true
      }
      const key = evt.name.toLowerCase()
      const row = authRows()[state.cursor]
      if (key === "right" && row?.kind === "profile") {
        evt.preventDefault?.()
        selectProvider(state.cursor)
        return true
      }
      if (profileControls.handleListKey(key)) {
        evt.preventDefault?.()
        return true
      }
      if (state.attemptKind === "profile") {
        evt.preventDefault?.()
        return true
      }
      if (key === "a" && appendSelectedSubscription()) { evt.preventDefault?.(); return true }
      if (key === "r" && row?.kind === "provider" && !row.add && row.option.kind !== "subscription" && row.option.source === "stored_key") {
        evt.preventDefault?.()
        loginInput.start(row.option)
        return true
      }
      if (key === "r" && row?.kind === "account" && row.option.loginProgram === undefined) {
        evt.preventDefault?.()
        renameAccount(row.option, row.account)
        return true
      }
      if (key !== "d" || (row?.kind === "provider" && row.add) || !(server.requestRemove(row) || disconnect.requestRow(row))) return false
      evt.preventDefault?.()
      return true
    },
  })

  const modalInput = createAuthModalInput({
    view: () => state.view,
    draft: () => ({ apiKey: state.apiKeyDraft, text: state.textDraft }),
    setApiKeyDraft: (value) => setState("apiKeyDraft", value),
    setTextDraft: (value) => {
      setState("textDraft", value)
      settingEdits.clearError()
    },
    submitApiKey: loginInput.submitApiKey,
    submitTextAnswer: loginInput.submit,
    handleSettingKey: settingEdits.handleKey,
    beginSettingEdit: settingEdits.begin,
    submitProfileDelete: () => { void profileControls.submitProfileDelete() },
    setLoginChoice: (view) => setState("view", view),
    answerLoginQuestion: (yes) => loginQuestion.answer(yes),
    setConfirmationChoice: (view) => setState("view", view),
    answerLoginConfirmation: (replace) => loginInput.answerConfirmation(replace),
    navigateToList,
    setDeleteConfirmation: (view) => setState("view", reconcile(view)),
    navigateToProfile,
    closeAuthModal,
    returnToProviderList: modelActions.back,
    handleAccountKey: modelActions.handleAccountKey,
    copyDeviceCode: deviceCode.copyRequested,
    handleListKey,
    handleProviderModelsKey: modelActions.handleKey,
  })

  const handleKey = (event: Parameters<typeof modalInput.handleKey>[0]): void => {
    if (asksRetry(event, heldAuth())) { event.preventDefault?.(); refreshAuth(); return }
    if (waits() && actsOnScope(state.view, event, server.dialog() !== undefined)) { event.preventDefault?.(); return }
    if (server.handleKey(event) || disconnect.handleKey(event)) return
    if (state.view.kind === "profile-delete-confirmation" && state.view.phase === "ready" && state.attemptKind === "profile") { event.preventDefault?.(); return }
    // The paid-use controls take keys only on the views that show them. A
    // flow that leaves those views without closing them, such as a rename,
    // must not lose the arrows of the view it opens.
    if ((state.view.kind === "provider-settings" || state.view.kind === "paid-use-question") && subscriptionSpendConsent.handleKey(event)) return
    if (state.view.kind === "provider-settings") providerSettings.handleKey(event)
    else modalInput.handleKey(event)
  }
  const handlePaste = (text: string): void => {
    if (settingEdits.pending() || server.handlePaste(text)) return
    if (state.view.kind === "provider-models") modelActions.handlePaste(text)
    else modalInput.handlePaste(text)
  }
  function finishRename(): void {
    if (state.view.kind !== "profile-create-input") settingEdits.finish(true)
  }
  const authInputPresentation = (): TextEditorPresentation =>
    server.presentation() ?? (state.view.kind === "provider-models" ? modelActions.presentation() : modalInput.presentation())

  function openAuthModal(nested = false, source?: HeldReading<RuntimeAuthView>): void {
    entry?.close()
    invalidateAttempt()
    resetInputEditors()
    batch(() => {
      order.clear()
      setDefaults(() => source)
      setState({ view: { kind: "list" }, disconnect: undefined, apiKeyDraft: "", textDraft: "", cursor: -1, providers: [] })
      refreshProviders()
    })
    // The entry's lifecycle cancels the live attempt: a backdrop click or a
    // settings-tree sibling swap detaches this entry without going through
    // closeAuthModal, and a login must not settle into a dismissed modal.
    const open = nested ? deps.modal.push : deps.modal.replace
    entry = open(deps.renderModal, {
      onKey: handleKey,
      onPaste: handlePaste,
      onClose: () => {
        finishRename()
        server.close()
        modelActions.stopObserving()
        setDefaults(undefined)
        resetInputEditors()
        invalidateAttempt()
      },
    })
  }

  function focusProvider(providerId: string): boolean {
    const index = authRows().findIndex((row) =>
      (row.kind === "provider" || row.kind === "account") && row.option.id === providerId)
    if (index < 0) return false
    setState("cursor", index)
    return true
  }

  const { openAuthAccountDetail, openPaidUseQuestion } = providerSettings
  const loginQuestion = createAuthModalLoginQuestion({
    auth: activeAuth, dispatch: deps.appService.dispatch, showToast: deps.showToast,
    signInPage: deps.signInPage, openSignInPage,
    setView: (view) => setState({ view }),
    prepareInput: () => { setState("textDraft", ""); modalInput.prepare() },
    close: () => { batch(() => { entry?.close() }) },
  })
  function openLoginQuestion(questionId: string, onUndelivered?: () => void): boolean {
    const question = activeAuth()?.loginQuestions?.find((candidate) => candidate.questionId === questionId)
    if (question === undefined) return false
    openAuthModal()
    loginQuestion.open(question, onUndelivered)
    return true
  }
  onCleanup(() => { loginQuestion.cancel(); invalidateAttempt(); modelActions.stopObserving() })

  createEffect(() => {
    // An auth that stands in is already on screen, and it says nothing new about a login.
    if (waits()) return
    const published = shownAuth()
    profileBaseScope()
    untrack(() => { refreshProviders(published); loginQuestion.observe(published); loginSettlement.observe(published) })
  })

  const whenCurrent = <Args extends readonly unknown[]>(act: (...args: Args) => void) => (...args: Args): void => { if (!waits()) act(...args) }

  return {
    profile: () => shownAuth()?.profile,
    auth: heldAuth, retryAuth: refreshAuth,
    authView: settingEdits.view,
    disconnectConfirmation: disconnect.confirmation, confirmDisconnect: whenCurrent(disconnect.confirm), cancelDisconnect: disconnect.cancel,
    serverDialog: server.dialog, confirmServerRemove: whenCurrent(server.confirmRemove), leaveServerDialog: server.leave,
    profileAttemptPending: () => state.attemptKind === "profile",
    authRows,
    authModalCursor: () => state.cursor,
    apiKeyDraft, authInputPresentation,
    openAuthModal, closeAuthModal, finishRename,
    openAvailableModels: (nested, source) => batch(() => {
      openAuthModal(nested, source)
      modelActions.openAvailableModels()
    }),
    openLoginQuestion, answerLoginQuestion: loginQuestion.answer, answerLoginConfirmation: loginInput.answerConfirmation,
    selectProvider, focusProvider,
    selectProviderModel: whenCurrent(modelActions.selectProviderModel),
    toggleAutoEnable: whenCurrent(modelActions.toggleAutoEnable),
    recheckProviderModels: whenCurrent(modelActions.recheckProviderModels),
    openAccountModels: whenCurrent(providerModelControls.openModels),
    toggleFreeRoutes: whenCurrent(() => { void providerModelControls.toggleFreeRoutes() }),
    openAuthAccountDetail, openPaidUseQuestion,
    subscriptionSpendConsent,
  }
}
