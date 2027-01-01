import { batch, createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import type {
  ModelOptionRow,
  ModelSelectionEffort,
  ModelSelectionSlot,
  RuntimeModelAssignmentScope,
  RuntimeModelAssignmentWriteScope,
} from "../../../../../protocol/auth/model-assignment-protocol-types.js"
import type { AttachedRuntimeClient } from "../../../../../protocol/runtime/app-service-types.js"
import type { RuntimeAuthView } from "../../../../../protocol/auth/auth-status-protocol-types.js"
import { currentOf, shownOf } from "../../../../../protocol/runtime/reading.js"
import { createModelReadings, type WorkflowModelsTarget } from "./model-readings.js"
import { createKeyedListSelection } from "../../../../components/modal/select/create-keyed-list-selection.js"
import { defaultRoleSlots, roleSlot } from "../../../../../orchestration/config/models/role-selection.js"
import { isProfileModelRole } from "../../../../../protocol/auth/brief-role-id.js"
import { buildModelModalItems, buildWorkflowModelItems, canResetAssignments, isSelectableItem, modelOptionKey } from "../../../../modals/model/model-modal-helpers.js"
import type { ModelAssignmentItem, ModelModalState, ModelModalStore } from "../../../../modals/model/model-modal-types.js"
import { fastSwitchOn, shownPrice } from "../../../../modals/model/model-modal-cost.js"
import { createModalDisclosureState, modalDisclosureAction } from "../../../../modals/model/modal-disclosure.js"
import { createListModalKeys } from "../../../../components/modal/select/modal-list-keys.js"
import { asksRetry } from "../../../../components/modal/reading-retry.js"
import type { ModalContext, ModalHandle } from "../../../../components/modal-stack.js"
import type { ShellServices } from "../../../state/shell-state.js"
import type { HeldReading } from "../../../state/domains/create-reading.js"
import { scopeBreadcrumbRoot, scopeSaveToast, type ModelModalScope } from "../../../../modals/model/model-modal-scope.js"
import { chatScopeChoices } from "../../../../../protocol/client/format.js"
import { workflowModelSettingsEmptyText } from "../../../../../protocol/client/work/workflow/workflow-model-settings.js"
import { createControlledTextEditor, SINGLE_LINE_TEXT_ENTRY_POLICY } from "../../../../terminal/keymap/text-entry.js"

interface ModelModalDeps {
  /** The settings-tree child context: every entry point seats the settings
   *  root underneath, so the left arrow at the root returns to settings.
   *  clear() dismisses the whole stack, settings root included. */
  modal: ModalContext
  renderModal: () => JSX.Element
  showToast: ShellServices["showToast"]
  appService: Pick<AttachedRuntimeClient, "query" | "dispatch" | "subscribe" | "onLane">
  foregroundSessionId?: Accessor<string | undefined>
  workflowAgent?: Accessor<boolean>
  /** Changes when the configuration or the enabled modules change, on which the roles and their saved models depend. */
  settingsRevision: Accessor<string>
  openAvailableModels?: (defaults?: HeldReading<RuntimeAuthView>) => void
  /** The title of the foreground chat, which Effort names when
   *  the chat is the transcript in view (PI-INTERACTION-019). */
  foregroundTitle?: Accessor<string | undefined>
  /** Fires after any successful model/effort save. The shell uses it to
   *  resolve an action-needed provider notice whose offered option was
   *  /model: taking the offered action clears the notice. */
  onModelSaved?: () => void
}

/** Everything the cursor can traverse across the modal's three views. The
 *  assignment items discriminate on `kind`; the model option rows
 *  have no `kind`, which is how cursorRowSelectable tells them apart. */
type CursorRow = ModelAssignmentItem | ModelOptionRow

interface ModelPickerTarget {
  sessionId: string
  /** The runtime's session-local serving edit target. */
  slot: ModelSelectionSlot
  /** The agent's name, which the picker and its save toast show: the seat
   *  of an agent's session belongs to that agent, never to its parent chat. */
  label: string
}

/** What the open modal is for. Each opening is a new object, whose lists start on their own first row. */
interface Opening {
  readonly sessionId: string | undefined
  readonly workflow: WorkflowModelsTarget | undefined
}

export interface ModelModalHook {
  modelModalState: Accessor<ModelModalState>
  openModelsModal: () => void
  openActiveModelPicker: (target?: ModelPickerTarget) => void
  openWorkflowModels: (target: WorkflowModelsTarget) => void
  closeModelModal: () => void
  selectModelItem: (index: number) => void
  /** Flips the Fast switch of the highlighted model. A confirm saves it with the model and the effort. */
  toggleFast: () => void
  /** Reads the open view again after a failure. */
  retryRead: () => void
}

/** The picker's edits before a confirm saves them. */
const noEdits = () => ({ pendingEfforts: new Map<string, ModelSelectionEffort>(), pendingSpeed: undefined })

/** The picker closed, with nothing typed or edited in it. */
const noPicker = () => ({ slot: undefined, query: "", ...noEdits() })

export function useModelModal(deps: ModelModalDeps): ModelModalHook {
  const [state, setState] = createStore<ModelModalStore>({
    nested: false,
    listed: false,
    scope: "defaults",
    view: { kind: "assignments" },
    ...noPicker(),
    operation: undefined,
    confirmReset: false,
    expandedGroups: [],
  })
  const [open, setOpen] = createSignal(false)
  const [opening, setOpening] = createSignal<Opening>({ sessionId: undefined, workflow: undefined })
  let entry: ModalHandle | undefined

  // One chat keeps its readings while the modal opens again. Another chat, or a run, starts with its own.
  const subject = createMemo(opening, undefined, { equals: (before, after) => before?.sessionId === after.sessionId && before.workflow === after.workflow })
  const readings = createMemo(() => createModelReadings(deps.appService, {
    ...subject(), open,
    comparesDefaults: () => !state.nested,
    scope: () => state.scope,
    listed: () => state.listed,
    slot: () => state.slot,
    workflowAgent: () => deps.workflowAgent?.() === true,
    settingsRevision: deps.settingsRevision,
  }))
  const list = () => readings().list.held()
  const choices = () => readings().choices.held()

  const disclosures = createModalDisclosureState({
    expandedIds: () => state.expandedGroups,
    setExpandedIds: (ids) => setState("expandedGroups", ids),
  })
  const searchEditor = createControlledTextEditor({
    value: () => state.query,
    setValue: (query) => {
      setState({ query })
      optionSelection().choose(undefined)
    },
    policy: SINGLE_LINE_TEXT_ENTRY_POLICY,
  })

  /** Starts a write, or returns undefined while one runs. Only the write that is still current may navigate, show
   *  feedback, or end the busy state: leaving the view ends its claim. */
  function beginOperation(kind: "saving" | "resetting"): { readonly settle: () => boolean } | undefined {
    if (state.operation) return undefined
    const operation = { kind }
    setState("operation", operation)
    const token = ++operationCounter
    return { settle: () => {
      if (token !== operationCounter) return false
      invalidateOperation()
      return true
    } }
  }
  let operationCounter = 0
  function invalidateOperation(): void {
    operationCounter++
    setState("operation", undefined)
  }

  const profileOwned = () => state.view.kind === "models" && readings().profileOwned()
  const scopeToggleAvailable = createMemo(() => !state.nested && opening().sessionId !== undefined && !profileOwned())
  const restriction = createMemo(() => state.nested ? undefined : readings().restriction())
  const offeredScopes = createMemo(() => scopeToggleAvailable()
    ? chatScopeChoices(opening().sessionId).filter(({ scope }) => scope.kind !== "defaults-and-session" || !restriction())
      .map(({ scope, label }) => ({ kind: scope.kind, label, waiting: scope.kind === "defaults-and-session" && readings().bothWaits() })) : undefined)
  const scopeChoices = createMemo(() => offeredScopes()?.map(({ kind, label, waiting }) => ({ label, waiting, selected: state.scope === kind, select: () => selectScope(kind) })))

  const hasAvailableModels = () => !state.nested && deps.openAvailableModels !== undefined
  const assignmentItems = createMemo<readonly ModelAssignmentItem[]>(() => {
    const shown = shownOf(list())
    const rows = shown?.rows ?? []
    if (shown?.workflow) return buildWorkflowModelItems(shown.workflow.phases, rows)
    const roles = buildModelModalItems(rows, new Set(state.expandedGroups))
    return hasAvailableModels() ? [{ kind: "available", depth: 0 }, ...roles] : roles
  })
  const allOptions = createMemo(() => shownOf(choices())?.options ?? [])
  const shownOptions = createMemo<readonly ModelOptionRow[]>(() => {
    const needle = state.query.trim().toLowerCase()
    return needle ? allOptions().filter((option) => option.label.toLowerCase().includes(needle) || option.model?.toLowerCase().includes(needle)) : allOptions()
  })
  const highestInputPrice = createMemo(() => Math.max(0, ...allOptions().map((option) => shownPrice(option, state.pendingSpeed)?.input ?? 0)))
  /** The edited efforts that the models still offer. */
  const pendingEfforts = createMemo<ReadonlyMap<string, ModelSelectionEffort>>(() =>
    new Map([...state.pendingEfforts].filter(([model, effort]) => allOptions().some((option) => option.model === model && option.efforts.includes(effort)))))

  /** The row a fresh option list highlights, or -1 when the list lacks it:
   *  the row in force. In Effort an inherited choice highlights the
   *  model it inherits, so the arrows adjust its effort at once. */
  function homeOptionIndex(options: readonly ModelOptionRow[]): number {
    const current = options.findIndex((option) => option.current)
    const row = options[current]
    if (state.view.kind !== "models" || !state.view.direct || !row?.selectable || !row.inherit) return current
    const inherited = options.findIndex((option) => option.selectable && !option.inherit && option.model === row.inheritModel)
    return inherited >= 0 ? inherited : current
  }

  /** The list highlights nothing before its first answer, so the first row never takes the highlight from the seat. */
  const listSelection = createMemo(() => {
    const target = opening().workflow?.definitionId
    return createKeyedListSelection(
      () => list().kind === "reading" || list().kind === "delayed" ? [] : assignmentItems().map((item) => isSelectableItem(item) ? itemKey(item) : undefined),
      { initial: () => {
        const named = target === undefined ? undefined : shownOf(list())?.rows.find((row) => row.label === target)
        if (named) return seatKey(named.slot)
        const first = assignmentItems().find((item) => item.kind === "assignment")
        return first && itemKey(first)
      } },
    )
  })
  const optionSelection = createMemo(() => {
    // Each seat's picker starts on its own model.
    void state.slot
    return createKeyedListSelection(() => shownOptions().map(modelOptionKey), { initial: () => {
      const home = shownOptions()[homeOptionIndex(shownOptions())]
      return home && modelOptionKey(home)
    } })
  })
  const selection = () => state.view.kind === "models" ? optionSelection() : listSelection()

  const viewed = () => state.view.kind === "models" ? readings().choices : readings().list
  const reading = () => viewed().held()

  const modelModalState = createMemo<ModelModalState>(() => {
    const workflow = shownOf(list())?.workflow
    const owner = viewed().owner()
    return {
      view: state.view,
      scope: state.scope,
      contentScope: owner?.scope ?? state.scope,
      profileOwned: profileOwned(),
      savedModel: state.view.kind === "models" ? shownOf(choices())?.seat?.savedModel : undefined,
      subagent: state.nested && opening().workflow === undefined,
      ...(workflow === undefined ? {} : { workflowEmpty: workflowModelSettingsEmptyText(workflow) }),
      scopeToggleAvailable: scopeToggleAvailable(),
      scopeChoices: scopeChoices(),
      assignmentItems: assignmentItems(),
      modelOptions: shownOptions(),
      highestInputPrice: highestInputPrice(),
      query: state.query,
      pendingEfforts: pendingEfforts(),
      pendingSpeed: state.pendingSpeed,
      cursor: selection().key() === undefined ? -1 : selection().cursor(),
      navigationRevision: selection().revision(),
      reading: reading(),
      ...(state.operation ? { busy: state.operation.kind === "saving" ? "Saving..." as const : "Resetting..." as const } : {}),
      confirmReset: state.confirmReset,
      auth: owner?.auth,
      scopeRestriction: scopeToggleAvailable() ? restriction() : undefined,
    }
  })

  // Unconfirmed edits and an armed Reset end with the scope or the profile that they were made for.
  createEffect(on([() => state.scope, () => readings().scopeKey()], () => { setState({ ...noEdits(), confirmReset: false }) }, { defer: true }))

  // If another client changes either profile, leave Both before a save can affect a different owner.
  createEffect(on(restriction, reason => {
    if (reason && open() && state.scope === "defaults-and-session") applyScope("session")
  }))

  /** Opens the modal for one chat, agent or run, on its list or on the picker of one seat. */
  function openFor(next: Opening, options: { readonly nested: boolean; readonly scope: ModelModalScope; readonly picker?: { readonly slot: ModelSelectionSlot; readonly label: string | undefined } }): void {
    entry?.close()
    disclosures.reset()
    searchEditor.resetEphemeralState()
    const { nested, scope, picker } = options
    batch(() => {
      setState({
        nested, scope, listed: picker === undefined, confirmReset: false, ...noPicker(), slot: picker?.slot,
        view: picker ? { kind: "models", ...(picker.label === undefined ? {} : { displayLabel: picker.label }), direct: true } : { kind: "assignments" },
      })
      setOpening(next)
      setOpen(true)
    })
    const handle: ModalHandle = (nested ? deps.modal.push : deps.modal.replace)(deps.renderModal, {
      onKey: handleKey,
      onPaste: (text) => { if (state.view.kind === "models") searchEditor.handlePaste(text) },
      onClose: () => {
        if (entry !== handle) return
        entry = undefined
        invalidateOperation()
        batch(() => { setOpen(false); setState(noPicker()) })
      },
    })
    entry = handle
    refreshCatalog()
  }
  onCleanup(() => { setOpen(false) })

  /** Asks the runtime to discover the models of the chosen scope again. A run's detail does that for its own profile. */
  function refreshCatalog(): void {
    const { sessionId, workflow } = untrack(opening)
    if (workflow) return
    const scope = state.scope === "defaults" || sessionId === undefined ? { kind: "defaults" as const } : { kind: "session" as const, sessionId }
    void deps.appService.dispatch({ type: "auth.catalog.refresh", scope }).catch(() => {})
  }

  function openModelsModal(): void {
    const sessionId = deps.foregroundSessionId?.()
    openFor({ sessionId, workflow: undefined }, { nested: false, scope: sessionId ? "session" : "defaults" })
  }

  /** Opens the model settings of one workflow run over its card: each agent
   *  record that the run declares, by phase, with the row of
   *  `target.definitionId` selected. */
  function openWorkflowModels(target: WorkflowModelsTarget): void {
    openFor({ sessionId: undefined, workflow: target }, { nested: true, scope: "workflow" })
  }

  /** Opens Effort of one session: an agent's serving seat when a target
   *  names it, pushed over its viewer, or the foreground chat's own seat
   *  under the chat's title. With no chat in front it edits the defaults of
   *  the chat role, under its name. */
  function openActiveModelPicker(target?: ModelPickerTarget): void {
    const sessionId = target?.sessionId ?? deps.foregroundSessionId?.()
    const picker = target ?? { slot: roleSlot("chat"), label: sessionId === undefined ? undefined : deps.foregroundTitle?.() }
    openFor({ sessionId, workflow: undefined }, { nested: target !== undefined, scope: sessionId ? "session" : "defaults", picker })
  }

  /** Detach only this entry: with the settings root underneath, the left
   *  arrow at the root lands back on settings. */
  function close(): void {
    entry?.close()
  }

  function closeModelModal(): void {
    if (state.nested) close()
    else deps.modal.clear()
  }

  /** Mouse clicks select the row; disclosure-only and navigational rows also
   *  activate because they have no separate primary action. */
  function selectModelItem(index: number): void {
    if (!cursorIndexIsSelectable(index)) return
    const confirmed = selection().claim(index)
    setState({ confirmReset: false })
    if (state.view.kind !== "assignments" || !confirmed) return
    const item = assignmentItems()[index]
    if (item?.kind === "available" || (item?.disclosure !== undefined && modalDisclosureAction(item.disclosure, "pointer") === "toggle")) activateItem(item)
  }

  function adjustEffort(delta: -1 | 1): void {
    const option = editedOption()
    if (!option?.selectable || option.inherit || option.model === null || option.efforts.length === 0) return
    const model = option.model
    const current = pendingEfforts().get(model) ?? option.effort
    const index = option.efforts.indexOf(current)
    const nextIndex = Math.max(0, Math.min(option.efforts.length - 1, index + delta))
    const effort = option.efforts[nextIndex]
    if (!effort || effort === current) return
    setState("pendingEfforts", new Map(state.pendingEfforts).set(model, effort))
  }

  function toggleFast(): void {
    const option = editedOption()
    if (option?.fast === undefined) return
    setState("pendingSpeed", fastSwitchOn(option, state.pendingSpeed) ? "standard" : "fast")
  }

  /** The model that an edit key acts on. Edits wait for the models of the chosen scope, and for a write that runs, and
   *  the first key after the highlighted model left only confirms the next one. */
  function editedOption(): ModelOptionRow | undefined {
    if (state.operation || !currentOf(choices()) || !optionSelection().claim()) return undefined
    return shownOptions()[optionSelection().cursor()]
  }

  async function saveModel(): Promise<void> {
    const current = currentOf(choices())
    const option = shownOptions()[optionSelection().cursor()]
    if (!current || !option || state.operation || !optionSelection().claim() || !option.selectable) return
    const { scope, slot, seat } = current.value
    const model = option.inherit ? null : option.model
    const effort = option.inherit || model === null ? null : pendingEfforts().get(model) ?? option.effort
    const speed = option.inherit || state.pendingSpeed === undefined ? {} : { speed: state.pendingSpeed }
    const target = writeScope(scope, slot)
    const { view, nested } = state
    const operation = beginOperation("saving")
    try {
      const result = await deps.appService.dispatch({ type: "model.save_effort", scope: target, slot, model, effort, ...speed, expected: seat?.configured ?? { kind: "absent" } })
      deps.onModelSaved?.()
      void readings().list.refresh()
      if (!operation?.settle()) return
      const label = (view.kind === "models" ? view.displayLabel : undefined) ?? result.label
      deps.showToast({
        message: result.warning ?? (isProfileModelRole(slot.roleId)
          ? `Updated ${label} for this profile`
          : nested && scope.kind !== "workflow" ? `Updated ${label} for this subagent` : scopeSaveToast(target.kind, label, result.mirrored ?? false)),
        variant: result.warning ? "warning" : "success",
        duration: result.warning ? 8000 : undefined,
      })
      // Effort ends here: saving dismisses the surface instead of
      // landing on the Models list the person did not open.
      if (view.kind === "models" && view.direct) closeModelModal()
      else goBack()
    } catch (err) {
      if (!operation?.settle()) return
      deps.showToast({ message: `Model selection failed: ${errorMessage(err)}`, variant: "error" })
      // A retry expects the entry that the file holds now.
      void readings().choices.refresh()
    }
  }

  async function resetAssignments(): Promise<void> {
    const current = currentOf(list())
    if (!current) return
    const { scope, rows } = current.value
    const target = writeScope(scope)
    const operation = beginOperation("resetting")
    if (!operation) return
    setState({ confirmReset: false })
    try {
      const expected = Object.fromEntries(rows.map((row) => [row.slot.roleId, row.configured]))
      const slots = scope.kind === "workflow" ? rows.map((row) => row.slot) : defaultRoleSlots()
      const result = await deps.appService.dispatch({ type: "model.reset_assignments", scope: target, slots, expected })
      void readings().list.refresh()
      if (!operation.settle()) return
      deps.showToast({
        message: result.warning ?? (target.kind === "workflow" ? "Cleared your choices for this workflow" : `Reset model assignments: ${scopeBreadcrumbRoot(target.kind)}`),
        variant: result.warning ? "warning" : "success",
        duration: result.warning ? 8000 : undefined,
      })
    } catch (err) {
      if (!operation.settle()) return
      deps.showToast({ message: `Reset failed: ${errorMessage(err)}`, variant: "error" })
      void readings().list.refresh()
    }
  }

  /** The target of a write on rows that were read from `read`. Both uses the chat's profile for admission, and a
   *  profile-owned role has only one target even when the list shows Both. */
  function writeScope(read: RuntimeModelAssignmentScope, slot?: ModelSelectionSlot): RuntimeModelAssignmentWriteScope {
    return state.scope === "defaults-and-session" && read.kind === "session" && !(slot && isProfileModelRole(slot.roleId))
      ? { kind: "defaults-and-session", sessionId: read.sessionId } : read
  }

  function activateItem(item: ModelAssignmentItem | undefined): void {
    if (!isSelectableItem(item) || state.operation) return
    if (item.kind === "available") {
      deps.openAvailableModels?.(state.scope === "defaults" ? readings().defaults : undefined)
      return
    }
    if (item.disclosure !== undefined && modalDisclosureAction(item.disclosure, "enter") === "toggle") {
      disclosures.toggle(item.disclosure.id)
      return
    }
    if (!currentOf(list())) return
    searchEditor.resetEphemeralState()
    setState({ ...noPicker(), slot: item.row.slot, view: { kind: "models", displayLabel: item.row.label }, confirmReset: false })
  }

  function activateCurrent(): void {
    if (state.view.kind === "models") void saveModel()
    else if (listSelection().claim()) activateItem(assignmentItems()[listSelection().cursor()])
  }

  function goBack(): void {
    if (state.view.kind === "assignments") { close(); return }
    invalidateOperation()
    setState({ ...noPicker(), listed: true, view: { kind: "assignments" } })
  }

  function selectScope(scope: ModelModalScope): void {
    if (scope === state.scope || state.operation || !offeredScopes()?.some(({ kind, waiting }) => kind === scope && !waiting)) return
    applyScope(scope)
  }

  function applyScope(scope: ModelModalScope): void {
    setState({ scope })
    refreshCatalog()
  }

  function retryRead(): void {
    setState({ confirmReset: false })
    void viewed().refresh()
  }

  const handleKey = createListModalKeys<CursorRow>({
    rows: cursorRows,
    cursor: () => selection().cursor(),
    setCursor: (index) => { selection().select(index); setState({ confirmReset: false }) },
    selectable: cursorRowSelectable,
    onSelect: activateCurrent,
    onClose: closeModelModal,
    extra: (evt) => {
      if (asksRetry(evt, reading())) { evt.preventDefault?.(); retryRead(); return true }
      if (evt.name === "space") {
        const row = cursorRows()[selection().cursor()]
        if (row && "kind" in row && row.disclosure !== undefined && modalDisclosureAction(row.disclosure, "space") === "toggle") {
          evt.preventDefault?.()
          disclosures.toggle(row.disclosure.id)
          return true
        }
      }
      if (evt.ctrl && evt.name === "r" && canResetAssignments(modelModalState())) {
        evt.preventDefault?.()
        if (state.operation || !currentOf(list())) return true
        if (state.confirmReset) void resetAssignments()
        else setState("confirmReset", true)
        return true
      }
      if (evt.name === "g" && (evt.ctrl || state.view.kind !== "models")) {
        evt.preventDefault?.()
        const scopes = scopeChoices()
        if (scopes) {
          const index = scopes.findIndex((choice) => choice.selected)
          // The keys pass over a scope that waits.
          const next = [...scopes.slice(index + 1), ...scopes.slice(0, index)].find((choice) => !choice.waiting)
          next?.select()
        }
        return true
      }
      if (state.view.kind === "models") {
        if (evt.name === "tab") { evt.preventDefault?.(); toggleFast(); return true }
        if (evt.name === "left") { evt.preventDefault?.(); adjustEffort(-1); return true }
        if (evt.name === "right") { evt.preventDefault?.(); adjustEffort(1); return true }
        if (["home", "end", "pageup", "pagedown"].includes(evt.name)) {
          evt.preventDefault?.()
          const last = Math.max(0, shownOptions().length - 1)
          const cursor = evt.name === "home" ? 0 : evt.name === "end" ? last : optionSelection().cursor() + (evt.name === "pageup" ? -10 : 10)
          optionSelection().select(Math.max(0, Math.min(last, cursor)))
          return true
        }
        if (evt.name === "backspace" && !state.query) { evt.preventDefault?.(); goBack(); return true }
        const result = searchEditor.handleKey(evt)
        if (result === "submit") activateCurrent()
        return result === "handled" || result === "submit"
      } else if (evt.name === "left" || evt.name === "h") {
        evt.preventDefault?.()
        goBack()
        return true
      }
      return false
    },
  })

  /** The rows under the cursor for the current view. Assignment lists carry
   *  non-selectable spacers; the model picker keeps every row reachable
   *  so an unselectable option can still show its reason. */
  function cursorRows(): readonly CursorRow[] {
    return state.view.kind === "assignments" ? assignmentItems() : shownOptions()
  }

  function cursorRowSelectable(row: CursorRow): boolean {
    return "kind" in row ? isSelectableItem(row) : true
  }

  function cursorIndexIsSelectable(index: number): boolean {
    const row = cursorRows()[index]
    return row !== undefined && cursorRowSelectable(row)
  }

  return {
    modelModalState,
    openModelsModal,
    openActiveModelPicker,
    openWorkflowModels,
    closeModelModal,
    selectModelItem,
    toggleFast,
    retryRead,
  }
}

function seatKey(slot: ModelSelectionSlot): string {
  return `role:${slot.roleId}`
}

function itemKey(item: Extract<ModelAssignmentItem, { kind: "assignment" | "available" }>): string {
  return item.kind === "assignment" ? seatKey(item.row.slot) : item.kind
}
