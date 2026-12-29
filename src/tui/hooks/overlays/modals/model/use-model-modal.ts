import { DEFAULT_ROLES } from "../../../../../orchestration/config/roles.js"
import { createEffect, createMemo, on, untrack, type Accessor, type JSX } from "solid-js"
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
import { createModelCatalog } from "./observe-model-catalog.js"
import { defaultRoleSlots, sameSlot, roleSlot } from "../../../../../orchestration/config/models/role-selection.js"
import { isProfileModelRole } from "../../../../../protocol/auth/brief-role-id.js"
import { buildModelModalItems, buildWorkflowModelItems, canResetAssignments, isSelectableItem } from "../../../../modals/model/model-modal-helpers.js"
import type { ModelAssignmentItem, ModelModalState, ModelModalStore } from "../../../../modals/model/model-modal-types.js"
import { fastSwitchOn, shownPrice } from "../../../../modals/model/model-modal-cost.js"
import { createModalDisclosureState, modalDisclosureAction } from "../../../../modals/model/modal-disclosure.js"
import { createListModalKeys } from "../../../../components/modal/select/modal-list-keys.js"
import type { ModalContext, ModalHandle } from "../../../../components/modal-stack.js"
import type { ShellServices } from "../../../state/shell-state.js"
import { scopeBreadcrumbRoot, scopeSaveToast, type ModelModalScope } from "../../../../modals/model/model-modal-scope.js"
import { readWorkflowModelSettings, workflowModelSettingsEmptyText } from "../../../../../protocol/client/work/workflow/workflow-model-settings.js"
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
  openAvailableModels?: (defaults?: Accessor<RuntimeAuthView | undefined>) => void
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

/** The run whose model settings open, and the agent record whose row the
 *  list selects. */
export interface WorkflowModelsTarget {
  readonly workflowId: string
  readonly definitionId?: string
  /** Holds the auth of the run's profile, which the run's detail publishes,
   *  and calls `published` with each new catalog revision of it. */
  readonly observeCatalog: (published: (auth: RuntimeAuthView) => void) => { readonly ready: Promise<void>; dispose(): void }
}

interface ModelModalOpening {
  handle: ModalHandle
  assignmentsLoaded: Promise<void>
}

export interface ModelModalHook {
  modelModalState: Accessor<ModelModalState>
  openModelsModal: () => Promise<void>
  openActiveModelPicker: (target?: ModelPickerTarget) => Promise<void>
  openWorkflowModels: (target: WorkflowModelsTarget) => Promise<void>
  closeModelModal: () => void
  selectModelItem: (index: number) => void
  /** Flips the Fast switch of the highlighted model. A confirm saves it with the model and the effort. */
  toggleFast: () => void
}

/** The picker's edits before a confirm saves them. */
const noEdits = () => ({ pendingEfforts: new Map<string, ModelSelectionEffort>(), pendingSpeed: undefined })

export function useModelModal(deps: ModelModalDeps): ModelModalHook {
  const [state, setState] = createStore<ModelModalStore>({
    nested: false,
    sessionId: undefined,
    workflow: undefined,
    scope: "defaults",
    view: { kind: "assignments" },
    cursor: 0,
    assignments: [],
    assignmentsScope: "defaults",
    modelOptions: [],
    query: "",
    ...noEdits(),
    activeSlot: undefined,
    operation: { kind: "idle" },
    confirmReset: false,
    expandedGroups: [],
  })
  const disclosures = createModalDisclosureState({
    expandedIds: () => state.expandedGroups,
    setExpandedIds: (ids) => setState("expandedGroups", ids),
  })
  const searchEditor = createControlledTextEditor({
    value: () => state.query,
    setValue: (query) => setState({ query, cursor: Math.max(0, homeOptionIndex(filterModelOptions(state.modelOptions, query))) }),
    policy: SINGLE_LINE_TEXT_ENTRY_POLICY,
  })
  let operationCounter = 0
  let entry: ModalHandle | undefined
  const catalog = createModelCatalog(deps.appService, state, () => deps.workflowAgent?.() === true)
  let loadedRevision = 0
  let backgroundRead = 0

  function beginOperation(kind: Exclude<ModelModalStore["operation"]["kind"], "idle">): number {
    const operationId = ++operationCounter
    setState("operation", { kind, operationId })
    return operationId
  }

  function operationCurrent(operationId: number): boolean {
    const op = state.operation
    return op.kind !== "idle" && op.operationId === operationId
  }

  /** Accept an operation's completion: true only while it is still current.
   *  Every post-await store mutation, toast, and navigation gates on this. */
  function settleOperation(operationId: number): boolean {
    if (!operationCurrent(operationId)) return false
    setState("operation", { kind: "idle" })
    return true
  }

  function invalidateOperation(): void {
    operationCounter++
    if (state.operation.kind !== "idle") setState("operation", { kind: "idle" })
  }
  const profileOwned = createMemo(() => state.view.kind === "models" && state.activeSlot !== undefined && isProfileModelRole(state.activeSlot.roleId))
  const choices = catalog.choices
  const scopeToggleAvailable = createMemo(() => !state.nested && choices().length > 1 && !profileOwned())
  const scopeChoices = createMemo(() => scopeToggleAvailable() ? choices().map(({ scope, label }) => ({
    label, selected: state.scope === scope.kind, select: () => selectScope(scope.kind),
  })) : undefined)

  const hasAvailableModels = () => !state.nested && deps.openAvailableModels !== undefined
  const assignmentItems = createMemo<readonly ModelAssignmentItem[]>(() => {
    if (state.workflow) return buildWorkflowModelItems(state.workflow.phases, state.assignments)
    const roles = buildModelModalItems(state.assignments, new Set(state.expandedGroups))
    if (!hasAvailableModels()) return roles
    return [{ kind: "available", depth: 0 }, ...roles]
  })
  const filteredModelOptions = createMemo(() => filterModelOptions(state.modelOptions))
  const highestInputPrice = createMemo(() => Math.max(0, ...state.modelOptions.map((option) => shownPrice(option, state.pendingSpeed)?.input ?? 0)))

  function filterModelOptions(options: readonly ModelOptionRow[], query = state.query): readonly ModelOptionRow[] {
    const needle = query.trim().toLowerCase()
    return needle ? options.filter((option) => option.label.toLowerCase().includes(needle) || option.model?.toLowerCase().includes(needle)) : options
  }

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

  const modelModalState = createMemo<ModelModalState>(() => ({
    view: state.view,
    scope: state.scope,
    profileOwned: profileOwned(),
    savedModel: state.view.kind === "models" ? state.assignments.find((row) => row.slot.roleId === state.activeSlot?.roleId)?.savedModel : undefined,
    subagent: state.nested && state.workflow === undefined,
    ...(state.workflow === undefined ? {} : { workflowEmpty: workflowModelSettingsEmptyText(state.workflow) }),
    scopeToggleAvailable: scopeToggleAvailable(),
    scopeChoices: scopeChoices(),
    assignmentItems: assignmentItems(),
    modelOptions: filteredModelOptions(),
    highestInputPrice: highestInputPrice(),
    query: state.query,
    pendingEfforts: state.pendingEfforts,
    pendingSpeed: state.pendingSpeed,
    cursor: state.cursor,
    loading: state.operation.kind !== "idle"
      && !(state.operation.kind === "loading_assignments" && state.assignments.length > 0)
      && !(state.operation.kind === "loading_models" && state.modelOptions.length > 0),
    confirmReset: state.confirmReset,
    auth: catalog.auth(),
    scopeRestriction: scopeToggleAvailable() ? catalog.restriction() : undefined,
  }))

  const selectionSlots = defaultRoleSlots()

  // If another client changes either profile, leave Both before a save can affect a different owner.
  createEffect(on(catalog.restriction, restriction => {
    if (restriction && entry?.isOpen() && state.scope === "defaults-and-session") selectScope("session")
  }))

  /** The rows of the open scope: a workflow run's records with its phases,
   *  or the role seats of the defaults or a session. */
  async function readAssignments(): Promise<Pick<ModelModalStore, "workflow" | "assignments" | "assignmentsScope">> {
    const workflowId = state.workflow?.workflowId
    if (workflowId === undefined) {
      const scope = currentScope()
      return { workflow: undefined, assignmentsScope: scope.kind, assignments: await deps.appService.query({ type: "modelAssignments", scope, slots: selectionSlots }) }
    }
    const settings = await readWorkflowModelSettings(deps.appService, workflowId)
    return { workflow: { workflowId, phases: settings.phases, declares: settings.declares }, assignmentsScope: "workflow", assignments: settings.phases.flatMap(({ rows }) => rows) }
  }

  /** True while the rows on screen are still those of the previous scope. They stay so that the new ones replace them
   *  in place (PI-INTERACTION-062), but their profile entries are not the ones an edit in this scope expects. */
  const rowsHeld = () => state.assignments.length > 0 && state.assignmentsScope !== currentScope().kind

  async function reloadAssignments(): Promise<void> {
    const op = beginOperation("loading_assignments")
    try {
      await catalog.ready()
      if (!operationCurrent(op)) return
      loadedRevision = catalog.revision()
      const read = await readAssignments()
      if (!settleOperation(op)) return
      setState(read)
      normalizeCursor()
    } catch (err) {
      if (!settleOperation(op)) return
      if (rowsHeld()) setState("assignments", [])
      deps.showToast({ message: `Could not list models: ${errorMessage(err)}`, variant: "error" })
    }
  }

  async function reloadCatalogRows(): Promise<void> {
    const generation = operationCounter
    const read = ++backgroundRead
    const handle = entry
    const viewKind = state.view.kind
    const slot = state.view.kind === "models" ? state.activeSlot : undefined
    const current = () => entry === handle && handle?.isOpen() && generation === operationCounter && read === backgroundRead && state.operation.kind === "idle" && state.view.kind === viewKind
    try {
      if (slot === undefined) {
        const rows = await readAssignments()
        if (!current()) return
        setState(rows)
        normalizeCursor()
      } else {
        const options = await deps.appService.query({ type: "modelOptions", scope: currentScope(), slot })
        if (!current()) return
        const selected = filteredModelOptions()[state.cursor]
        const filtered = filterModelOptions(options)
        const cursor = filtered.findIndex((option) => option.model === selected?.model)
        const pendingEfforts = new Map([...state.pendingEfforts].filter(([model, effort]) => options.some((option) => option.model === model && option.efforts.includes(effort))))
        setState({ modelOptions: options, pendingEfforts, cursor: cursor < 0 ? Math.min(state.cursor, Math.max(0, filtered.length - 1)) : cursor })
      }
    } catch {
      // A failed background read does not replace the saved rows or interrupt input.
    }
  }

  createEffect(() => {
    const revision = catalog.revision()
    const idle = state.operation.kind === "idle"
    untrack(() => {
      if (!idle || revision === loadedRevision || !entry?.isOpen()) return
      loadedRevision = revision
      void reloadCatalogRows()
    })
  })

  /** Headings and spacers are not selectable; when a fresh item list leaves
   *  the cursor on one, move it to the first selectable row. */
  function normalizeCursor(): void {
    if (cursorIndexIsSelectable(state.cursor)) return
    const index = cursorRows().findIndex(cursorRowSelectable)
    if (index >= 0) setState("cursor", index)
  }

  function beginModelsModal(target?: ModelPickerTarget): ModelModalOpening {
    disclosures.reset()
    const sessionId = target?.sessionId ?? deps.foregroundSessionId?.()
    const scope = sessionId ? "session" : "defaults"
    const sameScope = state.scope === scope && state.sessionId === sessionId
    setState({
      nested: target !== undefined,
      sessionId,
      workflow: undefined,
      scope,
      ...(sameScope ? {} : { assignments: [], modelOptions: [] }),
      view: { kind: "assignments" },
      query: "",
      ...noEdits(),
      cursor: !target && deps.openAvailableModels ? 1 : 0,
      confirmReset: false,
    })
    const handle = (target ? deps.modal.push : deps.modal.replace)(deps.renderModal, {
      onKey: handleKey,
      onPaste: (text) => { if (state.view.kind === "models") searchEditor.handlePaste(text) },
      onClose: () => {
        invalidateOperation()
        catalog.dispose()
        setState({ query: "", ...noEdits() })
      },
    })
    entry = handle
    catalog.open(sameScope)
    catalog.refresh()
    const assignmentsLoaded = reloadAssignments()
    return { handle, assignmentsLoaded }
  }

  function openModelsModal(): Promise<void> {
    return beginModelsModal().assignmentsLoaded
  }

  /** Opens the model settings of one workflow run over its card: each agent
   *  record that the run declares, by phase, with the row of
   *  `target.definitionId` selected. */
  async function openWorkflowModels(target: WorkflowModelsTarget): Promise<void> {
    disclosures.reset()
    setState({
      nested: true,
      sessionId: undefined,
      workflow: { workflowId: target.workflowId, phases: [], declares: true },
      scope: "workflow",
      assignments: [],
      modelOptions: [],
      view: { kind: "assignments" },
      query: "",
      ...noEdits(),
      cursor: 0,
      confirmReset: false,
    })
    const handle = deps.modal.push(deps.renderModal, {
      onKey: handleKey,
      onPaste: (text) => { if (state.view.kind === "models") searchEditor.handlePaste(text) },
      onClose: () => {
        invalidateOperation()
        catalog.dispose()
        setState({ query: "", ...noEdits() })
      },
    })
    entry = handle
    catalog.open(false, target.observeCatalog)
    await reloadAssignments()
    const definitionId = target.definitionId
    if (!handle.isOpen() || definitionId === undefined) return
    const row = state.assignments.find((candidate) => candidate.label === definitionId)
    if (row) setState("cursor", indexOfSlot(row.slot))
  }

  /** The seat a picker opens: an agent's serving seat under the agent's
   *  name, or the foreground chat's own seat under the chat's title. With no
   *  chat in front it edits the defaults of the chat role, under its name. */
  function displayedSeat(target?: ModelPickerTarget): Pick<ModelPickerTarget, "slot" | "label"> {
    if (target !== undefined) return target
    const slot = roleSlot("chat")
    const title = deps.foregroundSessionId?.() === undefined ? undefined : deps.foregroundTitle?.()
    return { slot, label: title ?? state.assignments.find((row) => sameSlot(row.slot, slot))?.label ?? DEFAULT_ROLES.chat.label }
  }

  /** Opens Effort of one session: an agent's serving seat when a
   *  target names it, pushed over its viewer, or the foreground chat's own
   *  seat. The runtime target is captured before any request. The picker
   *  opens on its home row (homeOptionIndex). The continuation after the
   *  await re-checks that this modal is still open, so an escape or another
   *  modal opening abandons stale work. */
  async function openActiveModelPicker(target?: ModelPickerTarget): Promise<void> {
    const opening = beginModelsModal(target)
    await opening.assignmentsLoaded
    if (!opening.handle.isOpen()) return
    const seat = displayedSeat(target)
    await openModelPicker(seat.slot, seat.label, true)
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
    setState({ cursor: index, confirmReset: false })
    const current = state.view
    if (current.kind !== "assignments") return
    const items = assignmentItems()
    const item = items[index]
    if (item?.kind === "available" || (item?.disclosure !== undefined && modalDisclosureAction(item.disclosure, "pointer") === "toggle")) activateFromList(items)
  }

  async function openModelPicker(slot: ModelSelectionSlot, displayLabel: string, direct = false): Promise<void> {
    setState({
      activeSlot: slot,
      ...(rowsHeld() ? { assignments: [] } : {}),
      modelOptions: [],
      query: "",
      ...noEdits(),
      cursor: 0,
      view: { kind: "models", displayLabel, ...(direct ? { direct: true } : {}) },
      confirmReset: false,
    })
    searchEditor.resetEphemeralState()
    const op = beginOperation("loading_models")
    try {
      loadedRevision = catalog.revision()
      const assigned = state.assignments.find((row) => sameSlot(row.slot, slot))
      const [options, assignment] = await Promise.all([
        deps.appService.query({ type: "modelOptions", scope: currentScope(), slot }),
        assigned ? Promise.resolve(assigned) : deps.appService.query({ type: "modelAssignments", scope: currentScope(), slots: [slot] }).then((rows) => rows[0]),
      ])
      if (!settleOperation(op)) return
      const currentIndex = homeOptionIndex(filterModelOptions(options))
      setState({
        modelOptions: options,
        ...(assignment && !assigned ? { assignments: [...state.assignments, assignment], assignmentsScope: currentScope().kind } : {}),
        ...(currentIndex >= 0 ? { cursor: currentIndex } : {}),
      })
    } catch (err) {
      if (!settleOperation(op)) return
      deps.showToast({ message: `Could not list models: ${errorMessage(err)}`, variant: "error" })
      setState("view", { kind: "assignments" })
    }
  }

  function adjustEffort(delta: -1 | 1): void {
    const option = filteredModelOptions()[state.cursor]
    if (!option?.selectable || option.inherit || option.model === null || option.efforts.length === 0) return
    const model = option.model
    const current = state.pendingEfforts.get(model) ?? option.effort
    const index = option.efforts.indexOf(current)
    const nextIndex = Math.max(0, Math.min(option.efforts.length - 1, index + delta))
    const effort = option.efforts[nextIndex]
    if (!effort || effort === current) return
    const pendingEfforts = new Map(state.pendingEfforts)
    pendingEfforts.set(model, effort)
    setState("pendingEfforts", pendingEfforts)
  }

  function toggleFast(): void {
    const option = filteredModelOptions()[state.cursor]
    if (option?.fast === undefined) return
    setState("pendingSpeed", fastSwitchOn(option, state.pendingSpeed) ? "standard" : "fast")
  }

  async function saveModel(option: ModelOptionRow): Promise<void> {
    if (!option.selectable) return
    const slot = state.activeSlot
    if (!slot) return
    const model = option.inherit ? null : option.model
    const effort = option.inherit || model === null ? null : state.pendingEfforts.get(model) ?? option.effort
    // eslint-disable-next-line solid/reactivity -- snapshot the scope and speed for the save that starts below; later store changes must not alter this operation
    const { scope, pendingSpeed } = state
    const speed = option.inherit || pendingSpeed === undefined ? {} : { speed: pendingSpeed }
    const view = state.view.kind === "models" ? state.view : undefined
    const displayLabel = view?.displayLabel
    const op = beginOperation("saving")
    try {
      // The save expects the profile entry of the row this modal shows; a row it never read expects none.
      const expected = state.assignments.find((row) => sameSlot(row.slot, slot))?.configured ?? { kind: "absent" } as const
      const result = await deps.appService.dispatch({ type: "model.save_effort", scope: writeScope(), slot, model, effort, ...speed, expected })
      const mirrored = result.mirrored ?? false
      deps.onModelSaved?.()
      if (!settleOperation(op)) return
      deps.showToast({
        message: result.warning ?? (isProfileModelRole(slot.roleId)
          ? `Updated ${displayLabel ?? result.label} for this profile`
          : state.nested && scope !== "workflow" ? `Updated ${displayLabel ?? result.label} for this subagent` : scopeSaveToast(scope, displayLabel ?? result.label, mirrored)),
        variant: result.warning ? "warning" : "success",
        duration: result.warning ? 8000 : undefined,
      })
      if (view?.direct) {
        // Effort ends here: saving dismisses the surface instead of
        // landing on the Models list the person did not open.
        closeModelModal()
        return
      }
      setState({ view: { kind: "assignments" }, cursor: indexOfSlot(slot), query: "", ...noEdits() })
      await reloadAssignments()
    } catch (err) {
      if (!settleOperation(op)) return
      deps.showToast({ message: `Model selection failed: ${errorMessage(err)}`, variant: "error" })
      void rereadAssignments([slot])
    }
  }

  /** Reads the rows of `slots` again after a failed write, so a retry expects
   *  the entries that the file holds now. The view and the cursor stay. */
  async function rereadAssignments(slots: readonly ModelSelectionSlot[]): Promise<void> {
    const generation = operationCounter
    const handle = entry
    try {
      const rows = await deps.appService.query({ type: "modelAssignments", scope: currentScope(), slots })
      if (entry !== handle || !handle?.isOpen() || generation !== operationCounter) return
      setState("assignments", (current) => current.map((row) => rows.find((fresh) => sameSlot(fresh.slot, row.slot)) ?? row))
    } catch {
      // The failed write already reported; a failed read keeps the rows shown.
    }
  }

  async function resetAssignments(): Promise<void> {
    const scope = writeScope()
    const op = beginOperation("resetting")
    try {
      const expected = Object.fromEntries(state.assignments.map((row) => [row.slot.roleId, row.configured]))
      const slots = state.workflow === undefined ? selectionSlots : state.assignments.map((row) => row.slot)
      const result = await deps.appService.dispatch({ type: "model.reset_assignments", scope, slots, expected })
      if (!settleOperation(op)) return
      setState({ view: { kind: "assignments" }, cursor: hasAvailableModels() ? 1 : 0, confirmReset: false })
      deps.showToast({
        message: result.warning ?? (scope.kind === "workflow" ? "Cleared your choices for this workflow" : `Reset model assignments: ${scopeBreadcrumbRoot(scope.kind)}`),
        variant: result.warning ? "warning" : "success",
        duration: result.warning ? 8000 : undefined,
      })
      // A compound reset returns the defaults, but Both displays the chat's rows.
      if (scope.kind === "defaults-and-session") await reloadAssignments()
      else {
        setState("assignments", result.rows)
        normalizeCursor()
      }
    } catch (err) {
      if (!settleOperation(op)) return
      deps.showToast({ message: `Reset failed: ${errorMessage(err)}`, variant: "error" })
      void rereadAssignments(state.workflow === undefined ? selectionSlots : state.assignments.map((row) => row.slot))
    }
  }

  function indexOfSlot(slot: ModelSelectionSlot): number {
    const currentItems = assignmentItems()
    const index = currentItems.findIndex((item) => item.kind === "assignment" && sameSlot(item.row.slot, slot))
    return index >= 0 ? index : 0
  }

  function currentScope(): RuntimeModelAssignmentScope {
    if (state.workflow !== undefined) return { kind: "workflow", workflowId: state.workflow.workflowId }
    const sessionId = state.sessionId
    return state.scope !== "defaults" && sessionId ? { kind: "session", sessionId } : { kind: "defaults" }
  }

  /** Both uses the chat's profile for admission. Profile-owned roles have
   *  only one target even when the list is showing Both. */
  function writeScope(): RuntimeModelAssignmentWriteScope {
    if (state.scope === "defaults-and-session" && state.sessionId && !profileOwned()) {
      return { kind: state.scope, sessionId: state.sessionId }
    }
    return currentScope()
  }

  function activateFromList(items: readonly ModelAssignmentItem[]): void {
    const item = items[state.cursor]
    if (!isSelectableItem(item)) return
    if (item.kind === "available") {
      deps.openAvailableModels?.(state.scope === "defaults" ? catalog.defaults : undefined)
      return
    }
    if (item.disclosure !== undefined) {
      const action = modalDisclosureAction(item.disclosure, "enter")
      if (action === "toggle") {
        disclosures.toggle(item.disclosure.id)
        return
      }
    }
    if (rowsHeld()) return
    void openModelPicker(item.row.slot, item.row.label)
  }

  function activateCurrent(): void {
    const current = state.view
    if (current.kind === "assignments") { activateFromList(assignmentItems()); return }
    if (current.kind === "models") {
      const option = filteredModelOptions()[state.cursor]
      if (!option) return
      void saveModel(option)
      return
    }
  }

  function goBack(): void {
    const current = state.view
    if (current.kind === "assignments") { close(); return }
    invalidateOperation()
    const slot = state.activeSlot
    setState({
      view: { kind: "assignments" },
      cursor: slot ? indexOfSlot(slot) : 0,
      query: "",
      ...noEdits(),
    })
  }

  function selectScope(scope: ModelModalScope): void {
    if (scope === state.scope || !choices().some(choice => choice.scope.kind === scope)) return
    setState({
      scope,
      modelOptions: [],
      query: "",
      ...noEdits(),
      view: { kind: "assignments" },
      ...(state.view.kind === "models" && state.activeSlot ? { cursor: indexOfSlot(state.activeSlot) } : {}),
      confirmReset: false,
    })
    catalog.refresh()
    void reloadAssignments()
  }

  const handleKey = createListModalKeys<CursorRow>({
    rows: cursorRows,
    cursor: () => state.cursor,
    setCursor: (index) => setState({ cursor: index, confirmReset: false }),
    selectable: cursorRowSelectable,
    onSelect: activateCurrent,
    onClose: closeModelModal,
    extra: (evt) => {
      if (evt.name === "space") {
        const row = cursorRows()[state.cursor]
        if (row && "kind" in row && row.disclosure !== undefined && modalDisclosureAction(row.disclosure, "space") === "toggle") {
          evt.preventDefault?.()
          disclosures.toggle(row.disclosure.id)
          return true
        }
      }
      if (evt.ctrl && evt.name === "r" && canResetAssignments(modelModalState())) {
        evt.preventDefault?.()
        if (rowsHeld()) return true
        if (state.confirmReset) void resetAssignments()
        else setState("confirmReset", true)
        return true
      }
      if (evt.name === "g" && (evt.ctrl || state.view.kind !== "models")) {
        evt.preventDefault?.()
        const scopes = scopeChoices()
        if (scopes) {
          const index = scopes.findIndex((choice) => choice.selected)
          scopes[(index + 1) % scopes.length]?.select()
        }
        return true
      }
      if (state.view.kind === "models") {
        if (evt.name === "tab") { evt.preventDefault?.(); toggleFast(); return true }
        if (evt.name === "left") { evt.preventDefault?.(); adjustEffort(-1); return true }
        if (evt.name === "right") { evt.preventDefault?.(); adjustEffort(1); return true }
        if (["home", "end", "pageup", "pagedown"].includes(evt.name)) {
          evt.preventDefault?.()
          const last = Math.max(0, filteredModelOptions().length - 1)
          const cursor = evt.name === "home" ? 0 : evt.name === "end" ? last : state.cursor + (evt.name === "pageup" ? -10 : 10)
          setState("cursor", Math.max(0, Math.min(last, cursor)))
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
    const current = state.view
    if (current.kind === "assignments") return assignmentItems()
    return filteredModelOptions()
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
  }
}
