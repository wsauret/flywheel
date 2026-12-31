import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js"
import { isProfileModelRole } from "../../../../../src/protocol/auth/brief-role-id.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"
import { modelScopeNote } from "../../../../../src/protocol/client/format.js"
import { currentOf, hold, IDLE, READING, readingOf, shownOf, standsIn, type Current, type Held } from "../../../../../src/protocol/runtime/reading.js"
import type { EffortOptionRow, ModelAssignmentRow, ModelOptionRow, ModelSelectionSlot, RuntimeModelAssignmentScope, RuntimeSaveModelEffortMutation } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import { actionKey } from "../../../client/action-key.js"
import { createReading } from "../../../client/reading/create-reading.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { settingsTargetOf, type PanelEffortOption, type PanelSeat } from "../../../client/session-settings.js"
import { summaryOf } from "../../../client/session/view-state.js"
import { settingKeys, type InlineSettingAction } from "../../../client/settings-actions.js"
import { useClient } from "../../client-context.js"
import { SettingRow, SheetSegment } from "../controls.js"
import { ReadingView, Sheet, SheetEmpty } from "../sheet.js"
import { createModelCatalog } from "./model-catalog.js"
import { EffortOptionList, effortWithoutPage, FastRow, ModelOptionList, offersEffortPage } from "./options/model-option-list.js"

/** What the runtime answers for one seat. It carries its own target and name, so a save and the heading never take
 *  them from a chat that opened since. */
interface SeatModels {
  readonly scope: RuntimeModelAssignmentScope
  readonly slot: ModelSelectionSlot
  /** The transcript that the seat answers, absent for the defaults. */
  readonly title: string | undefined
  readonly note: string | undefined
  readonly assignment: ModelAssignmentRow | undefined
  readonly options: readonly ModelOptionRow[]
}

/** All that the sheet draws, which changes to another seat's in one step. */
interface SeatContent extends SeatModels {
  readonly seat: PanelSeat
  /** The stops of the model in force, which arrive after the seat. */
  readonly efforts: Held<readonly PanelEffortOption[]>
}

/** Effort: which model answers the transcript in view, a chat,
 *  a subagent, or a workflow agent, how hard it tries (PI-INTERACTION-019),
 *  and whether it asks for Fast (PI-MODEL-106).
 *
 *  Flywheel assigns models per role, and the full seat list lives behind a
 *  registry this client cannot load. This manages the one seat the protocol
 *  names on its own terms: scoped to the selected session when there is one,
 *  because the inline picker steers this conversation, and only the Models
 *  browser edits the defaults every new session inherits.
 *
 *  Effort travels with the model: the same seat at a different model may not
 *  offer the effort it currently holds, so the runtime is asked what is valid
 *  rather than the old value being carried over.
 *
 *  When the seat in view changes, the last seat's rows stay under its own name
 *  until the next seat's arrive, and every choice waits (PI-INTERACTION-298). */
export function ModelSheet() {
  const client = useClient()
  const scope = () => {
    const sessionId = client.state().sessionId
    return sessionId === undefined ? { kind: "defaults" } as const : { kind: "session", sessionId } as const
  }
  // Memos, because each publication of the page replaces its state, and the rows read these.
  const seatHeld = createMemo(() => client.state().seat)
  const stopsHeld = createMemo(() => client.state().seatEfforts)
  const inView = () => summaryOf(client.state(), client.state().sessionId)
  const { profile, revision } = createModelCatalog(scope)

  /** What the sheet applies to when that is not the transcript that its heading names. */
  const scopeNote = (slot: ModelSelectionSlot) => {
    if (isProfileModelRole(slot.roleId) && inView()?.kind !== "workflow-agent") return modelScopeNote("profile", profile())
    return scope().kind === "defaults" ? modelScopeNote("defaults", profile()) : undefined
  }

  /** The seat whose content is wanted. Its slot and profile belong to it, and are known once its readings answer. */
  const wanted = createMemo(() => {
    const seat = currentOf(seatHeld())?.value
    return [client.state().sessionId ?? "defaults", seat?.seatSlot.roleId, profile()?.id].join("/")
  })
  /** Why the seat itself cannot be read, which its models then cannot be either. */
  const seatFailure = () => [client.state().authStatus, seatHeld()].find((held) => held.kind === "failed")
  const readModels = async (target: Pick<SeatModels, "scope" | "slot" | "title" | "note">): Promise<SeatModels> => {
    const [assignments, options] = await Promise.all([
      client.connection.query({ type: "modelAssignments", scope: target.scope, slots: [target.slot] }),
      client.connection.query({ type: "modelOptions", scope: target.scope, slot: target.slot }),
    ])
    return { ...target, assignment: assignments[0], options }
  }
  const models = createReading<SeatModels>(client.connection, () => {
    const failure = seatFailure()
    if (failure) return { key: wanted(), revision: "failed", read: () => Promise.reject(failure.cause) }
    const slot = currentOf(seatHeld())?.value.seatSlot
    const owner = profile()
    if (slot === undefined || owner === undefined) return { key: wanted(), read: undefined }
    const target = { scope: scope(), slot, title: inView()?.title, note: scopeNote(slot) }
    return { key: wanted(), revision: revision(), read: () => readModels(target) }
  })
  const content = createMemo<Held<SeatContent>>((previous) => {
    const answer = readingOf(models.held())
    const seat = currentOf(seatHeld())?.value
    if (answer.kind !== "ready") return hold(previous, wanted(), answer)
    return hold(previous, wanted(), seat ? { ...answer, value: { ...answer.value, seat, efforts: stopsHeld() } } : READING)
  }, IDLE)
  const retry = () => { void (seatFailure() ? client.actions.rereadShown() : models.refresh()) }

  // An inline change moves the profile entry that a later save of this sheet expects.
  // Inline writes refresh the seat before settling. Until then, show the most recent tap for this seat.
  const [pendingFast, setPendingFast] = createSignal<{ target: string; on: boolean }>()
  const changeSeat = (action: InlineSettingAction) => {
    if (!currentOf(content())) return
    const preview = action.kind === "set-fast" ? { target: wanted(), on: action.on } : undefined
    if (preview) setPendingFast(preview)
    void client.actions.applySetting(action).then(() => {
      if (preview && pendingFast() === preview) setPendingFast(undefined)
      return models.refresh()
    })
  }
  const seatKey = (slot: ModelSelectionSlot) => actionKey("model-seat", slot.roleId)

  /** The model picked, while its effort is chosen. It stays picked over a change of the seat. */
  const [picked, setPicked] = createSignal<ModelOptionRow>()
  /** What the tap on a model already read, which the page of its efforts shows first. */
  let tapped: readonly EffortOptionRow[] | undefined
  const pick = (option: ModelOptionRow, efforts: readonly EffortOptionRow[]) => { tapped = efforts; setPicked(option) }
  const readEfforts = async (target: Pick<SeatModels, "scope" | "slot">, model: ModelOptionRow["model"]) =>
    (await client.connection.query({ type: "effortOptions", scope: target.scope, slot: target.slot, model })).filter((entry) => entry.selectable)
  const efforts = createReading<readonly EffortOptionRow[]>(client.connection, () => {
    const option = picked()
    if (option === undefined) return undefined
    const key = `${wanted()}/${option.model ?? ""}`
    const target = currentOf(content())?.value
    return { key, read: target && (() => {
      const known = tapped
      tapped = undefined
      return known === undefined ? readEfforts(target, option.model) : Promise.resolve(known)
    }) }
  })
  let generation = 0
  createEffect(on(wanted, () => { generation += 1 }))
  onCleanup(() => { generation += 1 })
  // A seat that does not offer the picked model has no efforts for it, so its models take the page's place.
  createEffect(on(content, (held) => {
    const option = picked()
    if (option !== undefined && currentOf(held)?.value.options.some(({ model, selectable }) => model === option.model && selectable) === false) setPicked(undefined)
  }))
  const leavePicked = () => { generation += 1; setPicked(undefined) }

  const heading = () => {
    const shown = shownOf(content())
    const option = shown && picked()
    const name = option === undefined ? KERNEL_COMMAND_NAMES.effort : `Effort for ${option.label}`
    const title = shown === undefined ? inView()?.title
      : (shown.scope.kind === "session" ? summaryOf(client.state(), shown.scope.sessionId)?.title : undefined) ?? shown.title
    return title === undefined ? name : `${name}: ${title}`
  }

  const failed = (cause: unknown) => client.report("warning", `Flywheel did not change the model: ${describeFailure(cause)}`)

  // A row works from its tap until the runtime answers it: the model row
  // through the effort read and any save it starts, an effort row through
  // its save.
  const modelKey = (option: ModelOptionRow) => actionKey("model", option.model ?? "")
  const effortKey = (option: ModelOptionRow, effort: EffortOptionRow["effort"]) => actionKey("model-effort", `${option.model ?? ""}:${String(effort)}`)

  // Each read takes its generation when it starts, inside the action, so a
  // tap that joins a running read does not make that read stale. Saves to
  // one seat run in order, from this sheet or the Models sheet. A save writes
  // the seat shown at its tap and expects the profile entry shown then: a
  // queued save that runs after the workflow moved on still writes that seat,
  // and the runtime refuses it as stale if an earlier save changed the entry.
  // A failed save reads the seat again, so a retry expects the entry the file
  // holds now.
  const save = ({ value: { scope: target, slot, title, assignment } }: Current<SeatModels>, option: ModelOptionRow, effort: EffortOptionRow["effort"], speed?: RuntimeSaveModelEffortMutation["speed"]): Promise<boolean> => {
    const expected = assignment?.configured ?? { kind: "absent" } as const
    return client.actions.runInOrder(seatKey(slot), effortKey(option, effort), () => {
      const read = ++generation
      return client.connection.dispatch({ type: "model.save_effort", scope: target, slot, expected, model: option.model, effort, ...(speed === undefined ? {} : { speed }) })
        .then((result) => {
          if (read !== generation) return
          if (result.warning) client.report("warning", result.warning)
          else client.report("info", `${title ?? "Defaults"}: ${result.label}`)
          client.closeSheet()
        }, (cause: unknown) => {
          failed(cause)
          void models.refresh()
        })
    })
  }

  const choose = (option: ModelOptionRow) => {
    const target = currentOf(content())
    if (!option.selectable || target === undefined) return
    void client.actions.run(modelKey(option), () => {
      const read = ++generation
      return readEfforts(target.value, option.model)
        .then(async (selectable) => {
          if (read !== generation) return
          if (offersEffortPage(option, selectable)) pick(option, selectable)
          else await save(target, option, effortWithoutPage(option, selectable))
        })
        .catch(failed)
    })
  }
  const chooseEffort = (option: ModelOptionRow, effort: EffortOptionRow, speed: RuntimeSaveModelEffortMutation["speed"]) => {
    const target = currentOf(content())
    if (target !== undefined && currentOf(efforts.held())) void save(target, option, effort.effort, speed)
  }

  /** The page the sheet body shows, so Back returns to the place in the models. */
  const place = () => { const option = picked(); return option === undefined ? "models" : `effort:${option.model ?? ""}` }

  return (
    <Sheet title={heading()} fill place={place()} onClose={client.closeSheet} onBack={picked() ? leavePicked : undefined}>
      <ReadingView of={content()} what="the models" choice={client.state().sessionId ?? "defaults"} onRetry={retry}>{(shown) => {
        const [filter, setFilter] = createSignal("")
        const fast = () => {
          const preview = pendingFast()
          return preview?.target === wanted() ? preview.on : shown().seat.seatSpeed === "fast"
        }
        const waiting = () => standsIn(content())
        const working = () => client.actions.working(seatKey(shown().slot))
        /** The scope that the content answers, which names one seat of one chat under one profile. */
        const target = () => { const held = content(); return held.kind === "ready" ? held.scope : undefined }
        const optionOf = (model: ModelOptionRow["model"] | undefined) => shown().options.find((option) => option.model === model)
        /** The option row of the model in force, which says whether its route offers Fast. */
        const inForce = () => optionOf(shown().seat.seatModel ?? shown().assignment?.model)
        return <>
          <Show when={shown().note}>{(note) => <div class="sheet-section">{note()}</div>}</Show>
          <Show
            when={picked()}
            fallback={
              <Show when={shown().assignment !== undefined} fallback={<SheetEmpty>No model is set. Connect a provider first.</SheetEmpty>}>
                <ReadingView of={shown().efforts} what="the efforts" onRetry={() => { void client.actions.rereadShown() }}>{(stops) => {
                  const options = () => stops().flatMap((entry) => entry.selectable && entry.effort !== null ? [{ value: entry.effort, label: entry.label, current: entry.current }] : [])
                  return (
                    <Show when={options().length > 1}>
                      <SettingRow label="Effort">
                        <SheetSegment label="Effort" value={options().find((entry) => entry.current)?.value ?? ""} options={options()}
                          waiting={waiting() || standsIn(shown().efforts)} working={working()}
                          writing={(effort) => {
                            const { settings, seat } = settingsTargetOf(client.state())
                            return client.actions.working(settingKeys({ kind: "set-effort", effort }, settings?.value, seat?.value).write)
                          }}
                          onChange={(effort) => { if (currentOf(shown().efforts)) changeSeat({ kind: "set-effort", effort }) }} />
                      </SettingRow>
                    </Show>
                  )
                }}</ReadingView>
                <Show when={fast() || shown().options.some((option) => option.fast !== undefined)}>
                  <FastRow option={inForce()} on={fast()} waiting={waiting()} working={working()} onChange={(next) => changeSeat({ kind: "set-fast", on: next })} />
                </Show>
                <Show when={shown().assignment?.savedModel}>{(saved) => <div class="sheet-section">Saved: {saved()}</div>}</Show>
                <ModelOptionList options={shown().options} fast={fast()} filter={filter()} onFilter={setFilter} waiting={waiting()} working={(option) => client.actions.working(modelKey(option))} onChoose={choose} />
              </Show>
            }
          >
            {(chosen) => {
              const option = () => optionOf(chosen().model) ?? chosen()
              return (
                <ReadingView of={efforts.held()} what="the efforts" onRetry={() => { void efforts.refresh() }}>{(rows) => (
                  <EffortOptionList option={option()} efforts={rows()} fast={fast()} target={target()} waiting={waiting() || standsIn(efforts.held())}
                    working={(effort) => client.actions.working(effortKey(option(), effort.effort))} onChoose={(effort, speed) => chooseEffort(option(), effort, speed)} />
                )}</ReadingView>
              )
            }}
          </Show>
        </>
      }}</ReadingView>
    </Sheet>
  )
}