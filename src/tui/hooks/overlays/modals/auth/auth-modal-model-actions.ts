import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import { createEffect, createSignal, onCleanup, untrack } from "solid-js"
import { currentOf, hold, IDLE, keepEqual, READING, shownOf, type Reading } from "../../../../../protocol/runtime/reading.js"
import { createReadRetry } from "../../../../../protocol/client/runtime/background-reads.js"
import { failedReading } from "../../../../../protocol/client/runtime/connection-failures.js"
import type { AttachedRuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import { isStaleProviderModelMutation, providerModelTargetId, sameProviderModelTarget, type ProviderModelRow, type ProviderModelTarget, type ProviderModelView } from "../../../../../protocol/auth/provider-model-preference-protocol-types.js"
import { providerModelChoices } from "../../../../../protocol/client/auth/provider-account-copy.js"
import type { RuntimeAuthStatusScope, RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import { observeModelCatalog } from "../model/observe-model-catalog.js"
import { asksRetry } from "../../../../components/modal/reading-retry.js"
import { createKeyedListSelection } from "../../../../components/modal/select/create-keyed-list-selection.js"
import { createListModalKeys } from "../../../../components/modal/select/modal-list-keys.js"
import { createControlledTextEditor, SINGLE_LINE_TEXT_ENTRY_POLICY } from "../../../../terminal/keymap/text-entry.js"
import { filterProviderModelRows, providerModelsCanDeselect, type AuthView } from "../../../../modals/auth/auth-modal-options.js"

type ProviderModelsView = Extract<AuthView, { kind: "provider-models" }>

interface AuthModalModelActionDeps {
  appService: Pick<AttachedRuntimeClient, "dispatch" | "query" | "subscribe" | "onLane">
  scope: () => RuntimeAuthStatusScope
  auth: () => RuntimeAuthView | undefined
  pop: () => void
  view: () => AuthView
  setView: (view: Extract<AuthView, { kind: "provider-models" | "model-accounts" }>) => void
  /** Returns to the provider list, on the row that opened the models. */
  returnToList: () => void
  /** Shows the provider list on its first row, because the account of the models left it. */
  restoreList: () => void
  nextRequest: () => number
  currentRequest: () => number
  closeAuthModal: () => void
}

type AccountAction = { type: "provider_models.set_auto_enable"; enabled: boolean } | { type: "provider_models.deselect_all" } | { type: "provider_models.recheck" }

interface ProviderModelToggleIntent extends ProviderModelAccountIntent {
  readonly modelId: string
  readonly checked: boolean
  readonly previous?: ProviderModelToggleIntent
  appliedChecked?: boolean
}

interface ProviderModelAccountIntent {
  readonly profileId: string
  readonly target: ProviderModelTarget
  readonly lifetime: number
}

export function createAuthModalModelActions(deps: AuthModalModelActionDeps) {
  let pendingMutation: Promise<void> | undefined
  let activeRead: Promise<void> | undefined
  const pendingToggles = new Set<ProviderModelToggleIntent>()
  let lifetime = 0
  let stopCatalog: (() => void) | undefined
  let retry: ReturnType<typeof createReadRetry> | undefined
  let backgroundRead = 0
  const [catalogRevision, setCatalogRevision] = createSignal(0)
  let loadedRevision = 0
  const [writes, setWrites] = createSignal(0)
  function stopObserving(): void {
    lifetime++
    stopCatalog?.()
    stopCatalog = undefined
    retry = undefined
    deps.nextRequest()
  }
  onCleanup(stopObserving)
  createEffect(() => {
    const revision = catalogRevision()
    const view = deps.view()
    const loading = view.kind === "provider-models" && view.models.kind === "reading"
    untrack(() => {
      if (view.kind !== "provider-models") { stopObserving(); return }
      if (loading || revision === loadedRevision) return
      loadedRevision = revision
      void refreshProviderModels()
    })
  })
  const searchEditor = createControlledTextEditor({
    value: () => {
      const view = deps.view()
      return view.kind === "provider-models" ? view.query : ""
    },
    setValue: (query) => {
      const view = deps.view()
      if (view.kind !== "provider-models") return
      const highlighted = modelSelection.key()
      deps.setView({ ...view, query })
      const rows = visibleRows()
      modelSelection.choose(rows.some((row) => row.modelId === highlighted) ? highlighted : rows.find((row) => row.optInAvailable)?.modelId)
    },
    policy: SINGLE_LINE_TEXT_ENTRY_POLICY,
  })
  const visibleRows = (): readonly ProviderModelRow[] => {
    const view = deps.view()
    return view.kind === "provider-models" ? filterProviderModelRows(shownOf(view.models)?.rows ?? [], view.query) : []
  }
  const modelSelection = createKeyedListSelection(() => visibleRows().map((row) => row.modelId))
  const accountSelection = createKeyedListSelection(() => {
    const view = deps.view()
    return view.kind === "model-accounts" ? view.choices.map(({ target }) => providerModelTargetId(target)) : []
  })
  /** Applies what a read or a write answered for the models on screen. */
  function answered(view: ProviderModelsView, reading: Reading<ProviderModelView>, rest: Partial<ProviderModelsView> = {}): void {
    const next = reading.kind === "ready" ? { ...reading, value: keepEqual(shownOf(view.models), reading.value) } : reading
    deps.setView({ ...view, ...rest, models: hold(view.models, modelsScope(view), next) })
  }
  function unanswered(view: ProviderModelsView, cause: unknown, rest?: Partial<ProviderModelsView>): void {
    const reading = failedReading(cause)
    if (reading.kind === "delayed") retry?.failed(cause)
    answered(view, reading, rest)
  }
  function showAccounts(auth: RuntimeAuthView | undefined, selected?: ProviderModelTarget, skipSingle = false): void {
    const choices = providerModelChoices(auth?.providers ?? [])
    deps.setView({ kind: "model-accounts", profileId: auth?.profile.id, profileName: auth?.profile.displayName, choices })
    if (selected !== undefined) accountSelection.choose(providerModelTargetId(selected))
    if (skipSingle && choices.length === 1) selectAccount(0)
  }

  function selectAccount(index: number): void {
    const view = deps.view()
    if (view.kind !== "model-accounts" || view.profileId === undefined || view.profileId !== deps.auth()?.profile.id) return
    if (view.choices.length === 0) { deps.restoreList(); return }
    const choice = view.choices[index]
    if (choice && accountSelection.claim(index)) void loadProviderModels(choice.target, choice.label)
  }

  function restoreAccounts(): void {
    const view = deps.view()
    if (view.kind === "provider-models" && view.returnTo !== undefined) showAccounts(deps.auth(), view.target)
    else deps.restoreList()
  }

  function back(): void {
    const view = deps.view()
    if (view.kind !== "provider-models") return
    if (view.returnTo === "pop") deps.pop()
    else if (view.returnTo === "chooser") showAccounts(deps.auth(), view.target)
    else deps.returnToList()
  }

  /** A publication may rename, remove or reorder accounts. Never silently switch the editor to a surviving sibling. */
  function refreshAccounts(auth: RuntimeAuthView | undefined): boolean {
    const view = deps.view()
    if (view.kind === "model-accounts") {
      if (auth) showAccounts(auth, undefined, view.profileId === undefined)
      return true
    }
    if (view.kind !== "provider-models") return false
    if (!auth) return true
    const choice = providerModelChoices(auth.providers).find(({ target }) => sameProviderModelTarget(target, view.target))
    if (view.profileId !== auth.profile.id || (!choice && view.returnTo !== undefined)) {
      restoreAccounts()
      return true
    }
    // Authentication can also open an account that needs repair, outside the connected-account picker.
    if (!choice) return false
    if (view.profileName !== auth.profile.displayName || view.accountDetail !== choice.detail || view.providerTitle !== choice.label) {
      deps.setView({ ...view, profileName: auth.profile.displayName, accountDetail: choice.detail, providerTitle: choice.label })
    }
    return true
  }

  const handleAccountKey = createListModalKeys({
    rows: () => { const view = deps.view(); return view.kind === "model-accounts" ? view.choices : [] },
    cursor: accountSelection.cursor,
    setCursor: accountSelection.select,
    onSelect: selectAccount,
    selectable: () => true,
    onClose: deps.closeAuthModal,
    extra: (event) => {
      if (event.name !== "left") return false
      event.preventDefault?.()
      deps.pop()
      return true
    },
  })

  async function loadProviderModels(target: ProviderModelTarget, providerTitle: string): Promise<void> {
    lifetime++
    const request = deps.nextRequest()
    const auth = deps.auth()
    if (!auth) return
    const profileId = auth.profile.id
    const previous = deps.view()
    searchEditor.resetEphemeralState({ cursor: 0 })
    const choice = providerModelChoices(auth.providers).find((candidate) => sameProviderModelTarget(candidate.target, target))
    const returnTo = previous.kind === "model-accounts" ? (previous.choices.length === 1 ? "pop" : "chooser") : undefined
    const opened: ProviderModelsView = { kind: "provider-models", profileId, profileName: auth.profile.displayName, accountDetail: choice?.detail, returnTo, target, providerTitle, models: IDLE, query: "" }
    answered(opened, READING)
    modelSelection.reset()
    try {
      stopCatalog?.()
      const readAgain = (): void => { setCatalogRevision((revision) => revision + 1) }
      const observer = observeModelCatalog(deps.appService, deps.scope(), (published) => { if (published.profile.id === profileId) readAgain() })
      // A read that the connection lost is read again on the next lane, or with backoff while the lane lives on.
      const offLane = deps.appService.onLane(readAgain)
      const reads = createReadRetry(deps.appService, "account models", readAgain)
      retry = reads
      stopCatalog = () => { observer.dispose(); offLane(); reads.dispose() }
      void deps.appService.dispatch({ type: "auth.catalog.refresh", scope: { kind: "profile", profileId } }).catch(() => {})
      await observer.ready
    } catch (cause) {
      const current = deps.view()
      if (request === deps.currentRequest() && current.kind === "provider-models") unanswered(current, cause)
      return
    }
    if (request === deps.currentRequest()) await readProviderModels()
  }

  async function refreshProviderModels(): Promise<void> {
    await pendingMutation
    // Only the boundary read is a mutation dependency, never this queue wait.
    const operation = readProviderModels()
    activeRead = operation
    await operation
    if (activeRead === operation) activeRead = undefined
  }

  /** Reads the models on screen again behind what they show. `says` is what the view states once the read was answered,
   *  or could not be. */
  async function readProviderModels(says?: { readonly read: Partial<ProviderModelsView>; readonly unread: Partial<ProviderModelsView> }): Promise<void> {
    const view = deps.view()
    if (view.kind !== "provider-models") return
    const request = deps.currentRequest()
    const read = ++backgroundRead
    loadedRevision = catalogRevision()
    answered(view, READING)
    /** The view that the answer is for, or undefined when a newer read or another view took its place. */
    const awaiting = (): ProviderModelsView | undefined => {
      const current = deps.view()
      if (request !== deps.currentRequest() || read !== backgroundRead || current.kind !== "provider-models" || modelsScope(current) !== modelsScope(view)) return undefined
      if (deps.auth()?.profile.id === view.profileId) return current
      restoreAccounts()
      return undefined
    }
    try {
      const value = await deps.appService.query({ type: "provider_models.query", profileId: view.profileId, target: view.target })
      const current = awaiting()
      if (!current) return
      retry?.succeeded()
      answered(current, { kind: "ready", value }, says?.read)
    } catch (cause) {
      const current = awaiting()
      if (current) unanswered(current, cause, says?.unread)
    }
  }

  /** The models that a queued write acts on, or undefined when the person went to other models before its turn. */
  function owned(intent: ProviderModelAccountIntent) {
    if (deps.auth()?.profile.id !== intent.profileId || intent.lifetime !== lifetime) return undefined
    const view = deps.view()
    if (view.kind !== "provider-models" || view.profileId !== intent.profileId || !sameProviderModelTarget(view.target, intent.target)) return undefined
    const models = currentOf(view.models)?.value
    return models && { view, models }
  }

  async function applyProviderModelToggle(intent: ProviderModelToggleIntent): Promise<void> {
    const asked = owned(intent)
    const row = asked?.models.rows.find((candidate) => candidate.modelId === intent.modelId)
    if (!asked || !row?.optInAvailable) return
    const { models } = asked
    deps.nextRequest()
    deps.setView({ ...asked.view, notice: undefined, error: undefined })
    try {
      // A successful earlier keypress changes toggle parity; a catalog publication does not.
      const checked = intent.previous?.appliedChecked === undefined ? intent.checked : !intent.previous.appliedChecked
      const result = await deps.appService.dispatch({ type: "provider_model.set", queriedProfileId: intent.profileId, queriedEligibilityRevision: models.eligibilityRevision, target: intent.target, modelId: row.modelId, checked })
      const current = owned(intent)
      if (current?.models.eligibilityRevision !== models.eligibilityRevision) return
      if ("hidden" in result) { restoreAccounts(); return }
      intent.appliedChecked = result.row.checked
      if (!current.models.rows.some((candidate) => candidate.modelId === result.row.modelId)) return
      answered(current.view, { kind: "ready", value: { ...current.models, eligibilityRevision: result.eligibilityRevision, rows: current.models.rows.map((candidate) => candidate.modelId === result.row.modelId ? result.row : candidate) } })
    } catch (cause) {
      const current = owned(intent)
      if (current?.models.eligibilityRevision !== models.eligibilityRevision) return
      await refused(current.view, errorMessage(cause))
    }
  }

  /** Says why a write was refused. A write on a stale list reads the list again and asks for a review. */
  async function refused(view: ProviderModelsView, message: string): Promise<void> {
    if (isStaleProviderModelMutation(message)) await readProviderModels({ read: { notice: STALE_PREFERENCE_NOTICE }, unread: { error: STALE_PREFERENCE_UNREAD } })
    else deps.setView({ ...view, error: message })
  }

  function toggleProviderModel(index: number): Promise<void> {
    const view = deps.view()
    if (view.kind !== "provider-models" || currentOf(view.models) === undefined) return Promise.resolve()
    const row = visibleRows()[index]
    if (!row || !modelSelection.claim(index) || !row.optInAvailable) return Promise.resolve()
    const previous = [...pendingToggles].findLast((intent) => intent.lifetime === lifetime && intent.profileId === view.profileId && sameProviderModelTarget(intent.target, view.target) && intent.modelId === row.modelId)
    const intent: ProviderModelToggleIntent = { profileId: view.profileId, target: view.target, modelId: row.modelId, checked: !row.checked, lifetime, previous }
    pendingToggles.add(intent)
    // eslint-disable-next-line solid/reactivity -- the queued command reads the latest view once, not as a reactive subscription
    return enqueueMutation(() => applyProviderModelToggle(intent)).finally(() => { pendingToggles.delete(intent) })
  }

  function enqueueMutation(run: () => Promise<void>): Promise<void> {
    const apply = async () => {
      for (let read = activeRead; read !== undefined; read = activeRead) await read
      await run()
    }
    setWrites((count) => count + 1)
    const operation = (pendingMutation === undefined ? apply() : pendingMutation.then(apply)).finally(() => { setWrites((count) => count - 1) })
    const settled = operation.then(() => {}, () => {})
    pendingMutation = settled
    void settled.then(() => { if (pendingMutation === settled) pendingMutation = undefined })
    return operation
  }

  async function applyAccountAction(intent: ProviderModelAccountIntent, action: AccountAction): Promise<void> {
    const asked = owned(intent)
    if (!asked) return
    const { view, models } = asked
    if (action.type === "provider_models.deselect_all" && !providerModelsCanDeselect(view)) return
    if (action.type === "provider_models.recheck" && !models.recheckAvailable) return
    const request = deps.nextRequest()
    deps.setView({ ...view, rechecking: action.type === "provider_models.recheck", notice: undefined, error: undefined })
    try {
      const result = await deps.appService.dispatch({ ...action, queriedProfileId: view.profileId, queriedEligibilityRevision: models.eligibilityRevision, target: view.target })
      const current = deps.view()
      if (request !== deps.currentRequest() || current.kind !== "provider-models") return
      if ("hidden" in result) { restoreAccounts(); return }
      if ("rows" in result) answered(current, { kind: "ready", value: result }, { rechecking: false })
      else answered(current, { kind: "ready", value: { ...shownOf(current.models) ?? models, autoEnableNewModels: result.autoEnableNewModels, eligibilityRevision: result.eligibilityRevision } }, { savingAutoEnable: false })
    } catch (err) {
      const current = deps.view()
      if (request !== deps.currentRequest() || current.kind !== "provider-models") return
      const settled = { ...current, rechecking: false, savingAutoEnable: action.type === "provider_models.set_auto_enable" ? false : current.savingAutoEnable }
      deps.setView(settled)
      await refused(settled, errorMessage(err))
    }
  }

  function requestAccountAction(action: AccountAction): void {
    const view = deps.view()
    const models = view.kind === "provider-models" ? currentOf(view.models)?.value : undefined
    if (view.kind !== "provider-models" || models === undefined) return
    if (action.type === "provider_models.recheck" && (!models.recheckAvailable || view.rechecking)) return
    if (action.type === "provider_models.set_auto_enable" && view.savingAutoEnable) return
    const intent: ProviderModelAccountIntent = { profileId: view.profileId, target: view.target, lifetime }
    if (action.type === "provider_models.set_auto_enable") deps.setView({ ...view, savingAutoEnable: true })
    // eslint-disable-next-line solid/reactivity -- the queued command reads the latest view once, not as a reactive subscription
    void enqueueMutation(() => applyAccountAction(intent, action))
  }

  function toggleAutoEnable(): void {
    const view = deps.view()
    const models = view.kind === "provider-models" ? currentOf(view.models)?.value : undefined
    if (models) requestAccountAction({ type: "provider_models.set_auto_enable", enabled: !models.autoEnableNewModels })
  }

  function requestRecheck(): void {
    requestAccountAction({ type: "provider_models.recheck" })
  }

  const handleKey = createListModalKeys<ProviderModelRow>({
    rows: visibleRows,
    cursor: modelSelection.cursor,
    setCursor: modelSelection.select,
    onSelect: (index) => { void toggleProviderModel(index) },
    onClose: deps.closeAuthModal,
    selectable: () => true,
    extra: (event) => {
      const shown = deps.view()
      if (shown.kind === "provider-models" && asksRetry(event, shown.models)) {
        event.preventDefault?.()
        void refreshProviderModels()
        return true
      }
      if (event.ctrl && event.name.toLowerCase() === "d" && providerModelsCanDeselect(deps.view())) {
        event.preventDefault?.()
        requestAccountAction({ type: "provider_models.deselect_all" })
        return true
      }
      if (event.ctrl && event.name.toLowerCase() === "t") {
        event.preventDefault?.()
        toggleAutoEnable()
        return true
      }
      if (event.ctrl && event.name.toLowerCase() === "r") {
        event.preventDefault?.()
        requestRecheck()
        return true
      }
      if (event.name !== "space" && event.sequence !== " ") return false
      event.preventDefault?.()
      void toggleProviderModel(modelSelection.cursor())
      return true
    },
    textInput: (event) => { searchEditor.handleKey(event) },
  })

  return {
    stopObserving,
    openAvailableModels: () => { accountSelection.reset(); showAccounts(deps.auth(), undefined, true) },
    cursor: () => (deps.view().kind === "model-accounts" ? accountSelection : modelSelection).cursor(),
    navigationRevision: () => (deps.view().kind === "model-accounts" ? accountSelection : modelSelection).revision(),
    /** What the border says while a write runs. */
    busy: (): string | undefined => {
      const view = deps.view()
      return writes() === 0 || view.kind !== "provider-models" ? undefined : view.rechecking ? "Rechecking access..." : "Saving..."
    },
    retry: () => { void refreshProviderModels() },
    refreshAccounts, back, handleAccountKey,
    loadProviderModels,
    selectProviderModel: (index: number) => {
      if (deps.view().kind === "model-accounts") selectAccount(index)
      else void toggleProviderModel(index)
    },
    toggleAutoEnable,
    recheckProviderModels: requestRecheck,
    handleKey,
    handlePaste: (text: string) => searchEditor.handlePaste(text),
    presentation: () => searchEditor.presentation(),
  }
}

const STALE_PREFERENCE_NOTICE = "Model access changed. The list was refreshed; review it and try again."
const STALE_PREFERENCE_UNREAD = "Model access changed, so nothing was saved."

/** The profile and the account that the models on screen belong to. */
function modelsScope(view: ProviderModelsView): string {
  return JSON.stringify([view.profileId, providerModelTargetId(view.target)])
}
