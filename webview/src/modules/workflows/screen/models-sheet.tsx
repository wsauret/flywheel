import { createMemo, createSignal, onCleanup, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { EffortOptionRow, ModelAssignmentRow, ModelOptionRow, RuntimeSaveModelEffortMutation } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import { modelAssignmentMark } from "../../../../../src/protocol/client/format.js"
import { modelSeatLabel } from "../../../../../src/protocol/auth/role-protocol-types.js"
import { catalogRevision, readWorkflowModelSettings, WORKFLOW_MODEL_CONTEXT, workflowModelPhaseHeading, workflowModelRowLabel, type WorkflowModelSettings, workflowModelSettingsEmptyText } from "../../../../../src/protocol/client/work/workflow/workflow-model-settings.js"
import { workflowRunConfigurable, workflowRunState } from "../../../../../src/protocol/client/work/workflow/workflow-card.js"
import type { WorkflowDetail } from "../../../../../src/protocol/modules/workflows.js"
import type { WorkflowSurface } from "../../../../../src/protocol/client/work/workflow/workflow-surface.js"
import { currentOf, shownOf, standsIn } from "../../../../../src/protocol/runtime/reading.js"
import { actionKey } from "../../../client/action-key.js"
import { createReading } from "../../../client/reading/create-reading.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { EffortOptionList, effortWithoutPage, ModelOptionList, offersEffortPage } from "../../../app/sheets/models/options/model-option-list.js"
import { SettingRow, SheetSegment } from "../../../app/sheets/controls.js"
import { ReadingView, Sheet, SheetEmpty, SheetRow } from "../../../app/sheets/sheet.js"
import type { WebModuleClientHost } from "../../../web-module-client.js"
import type { WorkflowReading } from "../inspection.js"

type Page =
  | { readonly kind: "records" }
  | { readonly kind: "options"; readonly row: ModelAssignmentRow; readonly options: readonly ModelOptionRow[] }
  | { readonly kind: "effort"; readonly row: ModelAssignmentRow; readonly options: readonly ModelOptionRow[]; readonly option: ModelOptionRow; readonly efforts: readonly EffortOptionRow[] }

/** The model settings of one workflow run (PI-MODEL-042): each agent record
 *  that the run declares, under its phase, with the model it starts with and
 *  whether the person or the workflow set it. Picking a record lists the
 *  models that its seat can use as every picker lists them, with Inherit,
 *  which clears the person's choice; picking a model asks for an effort when
 *  the model offers a choice or Fast. The row of `definitionId` takes the focus when
 *  the sheet opens. The run's auth profile leads the records while the run can
 *  still start agents and the account has another profile to choose. */
export function WorkflowModelsSheet(props: {
  readonly host: Pick<WebModuleClientHost, "connection" | "actions" | "report" | "confirm">
  readonly workflowId: string
  readonly definitionId?: string | undefined
  /** Follows the run's held detail until the returned release. */
  readonly inspect: (workflowId: string, listener: (reading: WorkflowReading) => void, surface: WorkflowSurface) => () => void
  readonly onClose: () => void
}) {
  const scope = () => ({ kind: "workflow", workflowId: props.workflowId }) as const
  const [page, setPage] = createSignal<Page>({ kind: "records" })
  const [filter, setFilter] = createSignal("")
  let navigation = 0
  const controller = new AbortController()
  onCleanup(() => { navigation += 1; controller.abort() })
  const [run, setRun] = createSignal<WorkflowDetail>()
  const profile = createMemo(() => {
    const detail = run()
    if (!detail?.auth || detail.auth.profile.availableProfiles.length < 2) return undefined
    return workflowRunConfigurable(workflowRunState(detail.workflowState, detail, []).status) ? detail.auth.profile : undefined
  })
  /** The run's last known auth. A detail that is unread or that holds none names no other profile. */
  const auth = createMemo<WorkflowDetail["auth"] | undefined>((last) => run()?.auth ?? last)
  let discovered: string | undefined
  // The subscription comes before the reading, so a detail that is already
  // held names the profile of the first read.
  onCleanup(props.inspect(props.workflowId, ({ detail }) => {
    setRun(detail)
    const profileId = detail?.auth?.profile.id
    if (profileId === undefined || profileId === discovered) return
    // An open page of models or efforts, or one on its way, is of the profile that the run left.
    if (discovered !== undefined) {
      navigation += 1
      setPage({ kind: "records" })
    }
    discovered = profileId
    void props.host.connection.dispatch({ type: "auth.catalog.refresh", scope: { kind: "profile", profileId } }).catch(() => {})
  }, { kind: "settings" }))
  // Each profile of the run is a scope of its own, whose rows follow its
  // catalog (PI-MODEL-046). Until a detail names the profile, the runtime
  // resolves it, so a detail that cannot be read does not block the rows.
  const settings = createReading<WorkflowModelSettings>(props.host.connection, () => {
    const workflowId = props.workflowId
    const known = auth()
    return {
      key: JSON.stringify([workflowId, known?.profile.id]), revision: known ? catalogRevision(known) : undefined,
      read: () => readWorkflowModelSettings(props.host.connection, workflowId),
    }
  })
  const waiting = () => standsIn(settings.held())
  const failed = (verb: string) => (cause: unknown) => props.host.report("warning", `Flywheel could not ${verb}: ${describeFailure(cause)}`)
  const profileQueue = () => actionKey("workflows.profile", props.workflowId)
  const profileKey = (profileId: string) => actionKey("workflows.profile", props.workflowId, profileId)
  const chooseProfile = (profileId: string) => {
    const workflowId = props.workflowId
    void props.host.actions.runInOrder(profileQueue(), profileKey(profileId), async () => {
      const result = await props.host.connection.dispatch({ type: "workflow.profile.select", workflowId, profileId })
      if (!result.ok) throw new Error(result.error)
    }, failed("change this workflow's profile"))
  }
  const recordKey = (row: ModelAssignmentRow) => actionKey("workflows.model", `${props.workflowId}:${row.slot.roleId}`)
  const optionKey = (row: ModelAssignmentRow, option: ModelOptionRow) => actionKey("workflows.model", `${props.workflowId}:${row.slot.roleId}:${option.model ?? ""}`)
  const effortKey = (row: ModelAssignmentRow, option: ModelOptionRow, effort: EffortOptionRow["effort"]) => actionKey("workflows.model-effort", `${props.workflowId}:${row.slot.roleId}:${option.model ?? ""}:${String(effort)}`)

  const openRecord = (row: ModelAssignmentRow) => {
    if (currentOf(settings.held()) === undefined) return
    void props.host.actions.run(recordKey(row), async () => {
      const read = ++navigation
      const options = await props.host.connection.query({ type: "modelOptions", scope: scope(), slot: row.slot })
      if (read !== navigation) return
      setFilter("")
      setPage({ kind: "options", row, options })
    }).catch(failed("list the models"))
  }
  // Saves to one record run in order. A save returns to the records, which
  // read the run's settings again.
  const save = (row: ModelAssignmentRow, option: ModelOptionRow, effort: EffortOptionRow["effort"], speed?: RuntimeSaveModelEffortMutation["speed"]): Promise<boolean> =>
    props.host.actions.runInOrder(actionKey("workflows.model-seat", `${props.workflowId}:${row.slot.roleId}`), effortKey(row, option, effort), async () => {
      const read = ++navigation
      try {
        const result = await props.host.connection.dispatch({ type: "model.save_effort", scope: scope(), slot: row.slot, model: option.model, effort, ...(speed === undefined ? {} : { speed }), expected: row.configured })
        props.host.report(result.warning ? "warning" : "info", result.warning ?? `${row.label}: ${option.model === null ? "inherits the workflow's choice" : result.label}`)
      } catch (cause) {
        failed("change the model")(cause)
      }
      await settings.refresh()
      if (read === navigation) setPage({ kind: "records" })
    })
  const choose = (row: ModelAssignmentRow, options: readonly ModelOptionRow[], option: ModelOptionRow) => {
    if (!option.selectable) return
    if (option.model === null) { void save(row, option, null); return }
    void props.host.actions.run(optionKey(row, option), async () => {
      const read = ++navigation
      // A concrete model takes a concrete effort in a run's settings.
      const efforts = (await props.host.connection.query({ type: "effortOptions", scope: scope(), slot: row.slot, model: option.model }))
        .filter((entry) => entry.selectable && entry.effort !== null)
      if (read !== navigation) return
      if (offersEffortPage(option, efforts)) { setPage({ kind: "effort", row, options, option, efforts }); return }
      await save(row, option, effortWithoutPage(option, efforts))
    }).catch(failed("list the efforts"))
  }
  /** Back goes one page up: from the efforts to the models, from the models to the records. */
  const back = () => {
    navigation += 1
    const current = page()
    setPage(current.kind === "effort" ? { kind: "options", row: current.row, options: current.options } : { kind: "records" })
  }
  let focused = false
  const focusRow = (row: ModelAssignmentRow, element: HTMLElement) => {
    if (focused || row.label !== props.definitionId) return
    focused = true
    queueMicrotask(() => element.focus())
  }

  const title = () => {
    const current = page()
    return current.kind === "records" ? "Models of this workflow" : current.kind === "options" ? `Model for ${current.row.label}` : `Effort for ${current.option.label}`
  }
  const optionsPage = () => { const current = page(); return current.kind === "options" ? current : undefined }
  const effortPage = () => { const current = page(); return current.kind === "effort" ? current : undefined }
  type Phase = WorkflowModelSettings["phases"][number]
  type Entry = { key: string; phase: Phase; heading?: never } | { key: string; heading: string; phase?: never }
  const entries = createMemo(() => shownOf(settings.held())?.phases.flatMap<Entry>(phase => {
    const row = { key: phase.phaseId, phase }
    return phase.sectionStart && phase.section ? [{ key: `section:${phase.section}`, heading: phase.section }, row] : [row]
  }) ?? [])
  const records = createMemo(() => Array.from(shownOf(settings.held())?.records.values() ?? []))
  const resetKey = () => actionKey("workflows.model-reset", props.workflowId)
  const reset = () => {
    const current = currentOf(settings.held())
    if (current === undefined) return
    const rows = [...current.value.records.values()]
    const target = scope()
    void props.host.actions.run(resetKey(), async () => {
      navigation += 1
      const confirmed = await props.host.confirm({
        title: "Reset all model choices for this workflow?",
        detail: "Agents will inherit this run's models and efforts again. Choices made for individual agents stay in place.",
        confirmLabel: "Reset all", destructive: true,
      }, controller.signal)
      if (!confirmed || controller.signal.aborted) return
      try {
        const result = await props.host.connection.dispatch({
          type: "model.reset_assignments", scope: target, slots: rows.map(row => row.slot),
          expected: Object.fromEntries(rows.map(row => [row.slot.roleId, row.configured])),
        })
        props.host.report(result.warning ? "warning" : "info", result.warning ?? "Cleared your choices for this workflow")
      } finally {
        if (!controller.signal.aborted) await settings.refresh()
      }
    }, failed("reset this workflow's models"))
  }
  return (
    <Sheet title={title()} fill place={page().kind} onClose={props.onClose}
      tools={<Show when={page().kind !== "records"}><button class="ghost-text" onClick={back}>Back</button></Show>}>
      <Show when={page().kind === "records"}>
        <Show when={profile()}>{current => {
          const enforced = () => current().source === "environment"
          return <SettingRow label="Profile" detail={enforced() ? `The environment enforces ${current().displayName}.` : "This workflow's agents use this profile's accounts."}>
            <SheetSegment picker label="Profile" value={current().id} options={current().availableProfiles.map(({ id, displayName }) => ({ value: id, label: displayName }))}
              disabled={enforced()} working={props.host.actions.working(profileQueue())} writing={profileId => props.host.actions.working(profileKey(profileId))} onChange={chooseProfile} />
          </SettingRow>
        }}</Show>
        <ReadingView of={settings.held()} what="this workflow's models" onRetry={() => { void settings.refresh() }}>{(shown) =>
            <Show when={shown().phases.length > 0} fallback={<SheetEmpty>{workflowModelSettingsEmptyText(shown())}</SheetEmpty>}>
              <div class="sheet-row-detail">{WORKFLOW_MODEL_CONTEXT}</div>
              <Key each={entries()} by="key">
                {entry => <Show when={entry().phase} fallback={<div class="sheet-section">{entry().heading}</div>}>
                  {phase => <div class="workflow-model-phase" data-section={phase().section}>
                    <Show when={workflowModelPhaseHeading(phase())}><div class="sheet-section">{phase().phaseId}</div></Show>
                    <Key each={phase().rows} by={(row) => row.slot.roleId}>
                      {(row) => <SheetRow label={workflowModelRowLabel(phase(), row())} value={modelSeatLabel(row())} mark={modelAssignmentMark(row(), true)}
                        rowRef={element => focusRow(row(), element)} disabled={waiting() || props.host.actions.working(resetKey())} working={props.host.actions.working(recordKey(row()))} onClick={() => openRecord(row())} />}
                    </Key>
                  </div>}
                </Show>}
              </Key>
              <Show when={records().some(row => row.modelSource === "explicit")}>
                <SheetRow label="Reset all model choices…" tone="warn" disabled={waiting()} working={props.host.actions.working(resetKey())} onClick={reset} />
              </Show>
            </Show>
        }</ReadingView>
      </Show>
      <Show when={optionsPage()}>
        {(current) => <ModelOptionList options={current().options} filter={filter()} onFilter={setFilter} fast={current().row.speed === "fast"} working={(option) => props.host.actions.working(optionKey(current().row, option))} onChoose={(option) => choose(current().row, current().options, option)} />}
      </Show>
      <Show when={effortPage()}>
        {(current) => <EffortOptionList option={current().option} efforts={current().efforts} fast={current().row.speed === "fast"} working={(effort) => props.host.actions.working(effortKey(current().row, current().option, effort.effort))} onChoose={(effort, speed) => { void save(current().row, current().option, effort.effort, speed) }} />}
      </Show>
    </Sheet>
  )
}
