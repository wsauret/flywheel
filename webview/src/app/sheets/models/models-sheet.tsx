import { createEffect, createMemo, createSignal, on, onCleanup, Show, type Accessor } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { RuntimeAuthProfileView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { EffortOptionRow, ModelOptionRow, ModelSelectionSlot, RuntimeSaveModelEffortMutation } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import { chatScopeChoices, modelProfileMark, modelScopeNote, modelScopeRestriction } from "../../../../../src/protocol/client/format.js"
import { currentOf, hold, IDLE, READING, readingOf, shownOf, standsIn, type Current, type Held } from "../../../../../src/protocol/runtime/reading.js"
import { summaryOf } from "../../../client/session/view-state.js"
import { actionKey } from "../../../client/action-key.js"
import { createReading } from "../../../client/reading/create-reading.js"
import { isProfileModelRole } from "../../../../../src/protocol/auth/brief-role-id.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { roleGroups, type ModelScope, type SeatGroup, type SeatRow } from "./model-roles.js"
import { useClient } from "../../client-context.js"
import { createModelCatalog } from "./model-catalog.js"
import { EffortOptionList, ModelOptionList, effortWithoutPage, offersEffortPage } from "./options/model-option-list.js"
import { SettingRow, SheetSegment } from "../controls.js"
import { ReadingView, Sheet, SheetRow } from "../sheet.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"

type Choice = ReturnType<typeof chatScopeChoices>[number]

/** What a role table belongs to: the scope that it reads and writes, and the profile whose entries it holds. */
interface TableOwner {
  /** Both scopes at once read the chat, whose profile entries they share. */
  readonly read: ModelScope
  readonly write: Choice["scope"]
  readonly label: string
  readonly profile: RuntimeAuthProfileView
  readonly workflowAgent: boolean
}
interface RoleTable {
  readonly roleIds: readonly string[]
  readonly groups: readonly SeatGroup[]
}
type OwnedTable = RoleTable & { readonly owner: TableOwner }

/** The models of one role, with what they apply to. */
interface RoleModels {
  readonly note: string
  readonly options: readonly ModelOptionRow[]
}

/** The role whose models are open, and the model whose efforts are. Both stay open over a change of the scope. */
type Page =
  | { readonly kind: "roles" }
  | { readonly kind: "options"; readonly seat: Pick<SeatRow, "roleId" | "label"> }
  | { readonly kind: "effort"; readonly seat: Pick<SeatRow, "roleId" | "label">; readonly option: ModelOptionRow }

const slotOf = (roleId: string): ModelSelectionSlot => ({ kind: "role", roleId })
const seatOf = (table: RoleTable, roleId: string) => table.groups.flatMap((group) => group.rows).find((row) => row.roleId === roleId)
const profileRole = (owner: TableOwner, roleId: string) => isProfileModelRole(roleId) && !(owner.read.kind === "session" && owner.workflowAgent)
/** What a write of the role changes, in the words of the scope row. */
const targetName = (owner: TableOwner, roleId: string) => profileRole(owner, roleId) ? "This profile" : owner.label

/** What a tap already read for the page that it opens, which the first read of that page takes. */
function createTapped<Row>() {
  let left: { readonly key: string; readonly rows: readonly Row[] } | undefined
  return {
    leave(key: string, rows: readonly Row[]) { left = { key, rows } },
    take(key: string): readonly Row[] | undefined {
      const rows = left?.key === key ? left.rows : undefined
      left = undefined
      return rows
    },
  }
}

/** The models of every role. A new scope, chat or profile keeps the rows of the last one, under its name, until its own
 *  arrive, and no row acts meanwhile (PI-INTERACTION-298). */
export function ModelsSheet() {
  const client = useClient()
  const sessionId = createMemo(() => client.state().sessionId)
  const sessionKind = createMemo(() => summaryOf(client.state(), sessionId())?.kind)
  const chatProfileId = () => currentOf(client.state().authStatus)?.value.auth.profile.id
  const defaultProfileId = () => { const { defaultAuthStatus } = client.state(); return defaultAuthStatus.kind === "ready" ? defaultAuthStatus.value.auth.profile.id : undefined }
  // Until both profiles are known, the last answer keeps the choices in place. Both has no owner then, so it writes nothing.
  const bothRestriction = createMemo<string | undefined>((last) => {
    const workflowAgent = sessionKind() === "workflow-agent"
    const [chat, defaults] = [chatProfileId(), defaultProfileId()]
    return workflowAgent || (chat !== undefined && defaults !== undefined) ? modelScopeRestriction(workflowAgent, chat, defaults) : last
  })
  const choices = createMemo(() => chatScopeChoices(sessionId()).filter(({ scope }) => scope.kind !== "defaults-and-session" || !bothRestriction()))
  const [scopeKind, setScopeKind] = createSignal<Choice["scope"]["kind"]>("session")
  const selected = createMemo(() => choices().find(({ scope }) => scope.kind === scopeKind()) ?? choices()[0]!)
  const readScope = createMemo<ModelScope>(() => {
    const write = selected().scope
    return write.kind === "defaults-and-session" ? { kind: "session", sessionId: write.sessionId } : write
  })
  const { profile, revision } = createModelCatalog(readScope)
  /** Names what the choice applies to, also while its profile is unread. */
  const appliesTo = createMemo(() => { const { scope } = selected(); return [scope.kind, scope.kind === "defaults" ? "" : scope.sessionId].join("/") })
  /** Names the scope whose roles are wanted. */
  const wanted = createMemo(() => [appliesTo(), profile()?.id ?? ""].join("/"))
  /** Both writes the defaults too, so it has an owner only when their profile is known. */
  const owner = createMemo<TableOwner | undefined>(() => {
    const [current, { scope, label }] = [profile(), selected()]
    if (scope.kind === "defaults-and-session" && defaultProfileId() === undefined) return undefined
    return current && { read: readScope(), write: scope, label, profile: current, workflowAgent: sessionKind() === "workflow-agent" }
  })
  /** An auth view that names a profile of the choice cannot be read, so the roles cannot be either. */
  const authFailure = () => {
    const { authStatus, defaultAuthStatus } = client.state()
    const { kind } = selected().scope
    if (kind !== "defaults" && authStatus.kind === "failed") return authStatus
    return kind !== "session" && defaultAuthStatus.kind === "failed" ? defaultAuthStatus : undefined
  }
  const readTable = async (scope: ModelScope): Promise<RoleTable> => {
    const { roles } = await client.connection.query({ type: "modelRoles" })
    const assignments = await client.connection.query({ type: "modelAssignments", scope, slots: roles.map(({ id }) => slotOf(id)) })
    return { roleIds: roles.map(({ id }) => id), groups: roleGroups(roles, assignments) }
  }
  const roleTable = createReading<RoleTable>(client.connection, () => {
    const failure = authFailure()
    if (failure) return { key: wanted(), revision: "failed", read: () => Promise.reject(failure.cause) }
    const scope = readScope()
    return { key: wanted(), revision: revision(), read: owner() && (() => readTable(scope)) }
  })
  const table = createMemo<Held<OwnedTable>>((previous) => {
    const answer = readingOf(roleTable.held())
    const current = owner()
    if (answer.kind !== "ready") return hold(previous, wanted(), answer)
    return hold(previous, wanted(), current ? { ...answer, value: { ...answer.value, owner: current } } : READING)
  }, IDLE)
  const reread = () => authFailure() ? client.actions.rereadShown() : roleTable.refresh()
  const waiting = () => standsIn(table())

  const openAvailable = () => {
    const current = owner()
    if (current) client.openSheet("provider-models", { kind: "provider-models", scope: current.read, profileId: current.profile.id })
  }

  const [page, setPage] = createSignal<Page>({ kind: "roles" })
  const pageRole = createMemo(() => { const current = page(); return current.kind === "roles" ? undefined : current.seat.roleId })
  const tappedOptions = createTapped<ModelOptionRow>()
  const tappedEfforts = createTapped<EffortOptionRow>()
  const optionsKey = (roleId: string) => [wanted(), roleId].join("/")
  const effortsKey = (roleId: string, model: string | null) => [optionsKey(roleId), model ?? ""].join("/")
  const readOptions = (scope: ModelScope, roleId: string) => client.connection.query({ type: "modelOptions", scope, slot: slotOf(roleId) })
  const roleModels = createReading<RoleModels>(client.connection, () => {
    const roleId = pageRole()
    if (roleId === undefined) return undefined
    const key = optionsKey(roleId)
    const failed = table()
    if (failed.kind === "failed") return { key, revision: "failed", read: () => Promise.reject(failed.cause) }
    const target = currentOf(table())?.value.owner
    return { key, revision: revision(), read: target && (async () => ({
      note: modelScopeNote(profileRole(target, roleId) ? "profile" : target.write.kind, target.profile),
      options: tappedOptions.take(key) ?? await readOptions(target.read, roleId),
    })) }
  })
  const rereadModels = () => { void (table().kind === "failed" ? reread() : roleModels.refresh()) }
  // A session snapshot cannot store a concrete model with inherited effort.
  const readEfforts = async (target: TableOwner, roleId: string, model: string | null) =>
    (await client.connection.query({ type: "effortOptions", scope: target.read, slot: slotOf(roleId), model }))
      .filter((entry) => entry.selectable && (entry.effort !== null || target.write.kind === "defaults"))
  const efforts = createReading<readonly EffortOptionRow[]>(client.connection, () => {
    const current = page()
    if (current.kind !== "effort") return undefined
    const { seat: { roleId }, option: { model } } = current
    const key = effortsKey(roleId, model)
    const target = currentOf(roleModels.held()) && currentOf(table())?.value.owner
    return { key, read: target && (async () => tappedEfforts.take(key) ?? await readEfforts(target, roleId, model)) }
  })

  // A page whose role or model a new scope does not have gives its place to the page before it. A reread of the same scope
  // closes no page, because the person is choosing there.
  const answered = createMemo(() => `${currentOf(table())?.scope} ${currentOf(roleModels.held())?.scope}`)
  createEffect(on(answered, () => {
    const current = page()
    if (current.kind === "roles") return
    const roles = currentOf(table())?.value
    if (roles && !seatOf(roles, current.seat.roleId)) setPage({ kind: "roles" })
    else if (current.kind === "effort" && currentOf(roleModels.held())?.value.options.some(({ model, selectable }) => model === current.option.model && selectable) === false) setPage({ kind: "options", seat: current.seat })
  }))

  // A read or save that the person navigated away from, or whose scope changed, opens and closes no page.
  let navigation = 0
  createEffect(on(wanted, () => { navigation += 1 }, { defer: true }))
  onCleanup(() => { navigation += 1 })
  const show = (next: Page) => { navigation += 1; setPage(next) }

  const failed = (verb: string) => (cause: unknown) => client.report("warning", `Flywheel could not ${verb}: ${describeFailure(cause)}`)
  const failedAt = (read: number, verb: string) => (cause: unknown) => { if (read === navigation) failed(verb)(cause) }

  // Every row works from its tap until the runtime answers it, and a second
  // tap joins the running read or write. Each read takes its navigation
  // number when it starts, inside the action, so a joining tap does not make
  // the running read stale.
  const scopedKey = (action: "model-role" | "model-reset", ...parts: string[]) => actionKey(action, wanted(), ...parts)
  const seatKey = (roleId: string) => scopedKey("model-role", roleId)
  const optionKey = (roleId: string, option: ModelOptionRow) => scopedKey("model-role", roleId, option.model ?? "")
  const effortKey = (roleId: string, option: ModelOptionRow, effort: EffortOptionRow["effort"]) => scopedKey("model-role", roleId, option.model ?? "", String(effort))

  /** Reads a role's options and opens them. A catalog change during the read
   *  reads again inside the same action. */
  const readSeat = async (target: TableOwner, seat: SeatRow): Promise<void> => {
    const read = ++navigation
    const asked = revision()
    try {
      const options = await readOptions(target.read, seat.roleId)
      if (read !== navigation) return
      if (asked !== revision()) return await readSeat(target, seat)
      if (options.length === 0) {
        client.report("info", `No models are available for ${seat.label}.`)
        return
      }
      tappedOptions.leave(optionsKey(seat.roleId), options)
      show({ kind: "options", seat })
    } catch (cause) {
      failedAt(read, "list the models")(cause)
    }
  }
  const openSeat = (seat: SeatRow) => {
    const current = currentOf(table())?.value.owner
    if (current) void client.actions.run(seatKey(seat.roleId), () => readSeat(current, seat))
  }

  // Saves to one seat run in order, from this sheet or the chat model sheet.
  // Each expects the profile entry its seat row showed, so the runtime
  // refuses a later save as stale if an earlier one changed that entry; a
  // second tap queued behind a save to the same seat is refused that way.
  // Either answer returns to the roles and reads them again, so a retry
  // starts from a row that shows the entry the file holds.
  const save = ({ value: roles }: Current<OwnedTable>, seat: SeatRow, option: ModelOptionRow, effort: EffortOptionRow["effort"], speed?: RuntimeSaveModelEffortMutation["speed"]): Promise<boolean> => {
    const target = wanted()
    return client.actions.runInOrder(actionKey("model-seat", seat.roleId), effortKey(seat.roleId, option, effort), () => {
      if (target !== wanted()) {
        client.report("warning", `The model target changed. Choose the model for ${seat.label} again.`)
        return Promise.resolve()
      }
      const read = ++navigation
      const settled = () => {
        if (read === navigation) show({ kind: "roles" })
        void reread()
      }
      return client.connection.dispatch({ type: "model.save_effort", scope: roles.owner.write, slot: slotOf(seat.roleId), model: option.model, effort, ...(speed === undefined ? {} : { speed }), expected: seat.configured ?? { kind: "absent" } })
        .then((result) => {
          if (result.warning) client.report("warning", result.warning)
          else client.report("info", `${targetName(roles.owner, seat.roleId)} · ${seat.label}: ${result.label}`)
          settled()
        }, (cause: unknown) => {
          failed("change the model")(cause)
          settled()
        })
    })
  }

  /** The table and the seat that a tap on the open page writes, or undefined while either stands in. */
  const writeTarget = () => {
    const current = page()
    const roles = currentOf(table())
    const seat = roles && currentOf(roleModels.held()) && current.kind !== "roles" ? seatOf(roles.value, current.seat.roleId) : undefined
    return roles && seat && { roles, seat }
  }
  const choose = (option: ModelOptionRow) => {
    const target = writeTarget()
    if (!option.selectable || target === undefined) return
    const { roles, seat } = target
    if (option.model === null) {
      void save(roles, seat, option, null)
      return
    }
    void client.actions.run(optionKey(seat.roleId, option), async () => {
      const read = ++navigation
      try {
        const selectable = await readEfforts(roles.value.owner, seat.roleId, option.model)
        if (read !== navigation) return
        if (offersEffortPage(option, selectable)) {
          tappedEfforts.leave(effortsKey(seat.roleId, option.model), selectable)
          show({ kind: "effort", seat, option })
        } else await save(roles, seat, option, effortWithoutPage(option, selectable))
      } catch (cause) {
        failedAt(read, "list the efforts")(cause)
      }
    })
  }
  const chooseEffort = (option: ModelOptionRow, effort: EffortOptionRow, speed: RuntimeSaveModelEffortMutation["speed"]) => {
    const target = writeTarget()
    if (target && currentOf(efforts.held())) void save(target.roles, target.seat, option, effort.effort, speed)
  }

  const resetAll = () => {
    const current = currentOf(table())?.value
    if (!current) return
    const target = wanted()
    const { owner: { write, label } } = current
    const detail = {
      session: "Remove this session's overrides so its roles inherit the defaults again.",
      defaults: "Reset the role defaults for new sessions. This does not reset open sessions.",
      "defaults-and-session": "Reset the role defaults for new sessions and remove this session's overrides.",
    }[write.kind]
    const failedReset = (cause: unknown) => { if (target === wanted()) failed("reset the roles")(cause) }
    const run = async () => {
      const confirmed = await client.confirm({
        title: `Reset every role? ${label}`,
        detail,
        confirmLabel: "Reset all",
        destructive: true,
      })
      if (!confirmed || target !== wanted()) return
      await client.actions.run(scopedKey("model-reset"), async () => {
        const expected = Object.fromEntries(current.groups.flatMap((group) => group.rows).flatMap((seat) => seat.configured === undefined ? [] : [[seat.roleId, seat.configured]]))
        const result = await client.connection.dispatch({ type: "model.reset_assignments", scope: write, slots: current.roleIds.map(slotOf), expected })
        if (target !== wanted()) return
        if (result.warning) client.report("warning", result.warning)
        else client.report("info", `Roles reset: ${label}`)
        void reread()
      }, (cause) => {
        failedReset(cause)
        // A refused reset read rows that are out of date; a retry needs the entries the file holds now.
        void reread()
      })
    }
    void run().catch(failedReset)
  }

  // Solid's Show narrows on what `when` returns, so the efforts page gets an accessor that returns it or nothing.
  const effortPage = () => { const current = page(); return current.kind === "effort" ? current : undefined }

  const title = () => {
    const current = page()
    switch (current.kind) {
      // The Models command's own name; the scope row under it says whose models these are.
      case "roles": return KERNEL_COMMAND_NAMES.model
      case "options": return `Model for ${current.seat.label}`
      case "effort": return `Effort for ${current.seat.label} on ${current.option.label}`
    }
  }
  /** The page the sheet body shows, so each keeps its own scroll position. */
  const place = () => {
    const current = page()
    return current.kind === "roles" ? current.kind : `${current.kind}:${current.seat.roleId}`
  }
  const back = () => {
    const current = page()
    if (current.kind !== "effort") { show({ kind: "roles" }); return }
    show({ kind: "options", seat: current.seat })
    // A save may have moved the current mark since the list was read.
    void roleModels.refresh()
  }

  /** The models on screen, or the seats that a choice writes, are of another scope. */
  const modelsWait = () => waiting() || standsIn(roleModels.held())
  const modelsScope = () => { const held = roleModels.held(); return held.kind === "ready" ? held.scope : undefined }
  const savedModel = () => { const roles = shownOf(table()); return roles && seatOf(roles, pageRole() ?? "")?.savedModel }

  const seatGroups = (groups: Accessor<readonly SeatGroup[]>) => (
    <Key each={groups()} by={(group) => group.title}>
      {(group) => (
        <>
          <Show when={group().title !== "Core"}><div class="sheet-section">{group().title}</div></Show>
          <Key each={group().rows} by={(row) => row.roleId}>
            {(row, index) => {
              const firstInFamily = () => row().family !== group().rows[index() - 1]?.family && row().family
              return (
                <div classList={{ "model-family": !!row().family }}>
                  <Show when={firstInFamily()}>{(family) => <div class="sheet-section">{family()}</div>}</Show>
                  <SheetRow
                    label={row().label}
                    mark={row().mark}
                    detail={row().detail}
                    value={row().value}
                    disabled={waiting()}
                    working={client.actions.working(seatKey(row().roleId))}
                    onClick={() => openSeat(row())}
                  />
                </div>
              )
            }}
          </Key>
        </>
      )}
    </Key>
  )

  return (
    <Sheet title={title()} mark={page().kind === "roles" ? modelProfileMark(shownOf(table())?.owner.profile) : undefined} fill place={place()} onClose={client.closeSheet} onBack={page().kind === "roles" ? undefined : back}>
      <Show when={page().kind === "roles"} fallback={
        <ReadingView of={roleModels.held()} what="the models" choice={[appliesTo(), pageRole()].join("/")} onRetry={rereadModels}>{(models) => {
          const [filter, setFilter] = createSignal("")
          return (
            <Show when={effortPage()} fallback={
              <>
                <Show when={savedModel()}>{(saved) => <div class="sheet-section">Saved: {saved()}</div>}</Show>
                <ModelOptionList options={models().options} scope={models().note} filter={filter()} onFilter={setFilter} waiting={modelsWait()}
                  working={(option) => client.actions.working(optionKey(pageRole() ?? "", option))} onChoose={choose} />
              </>
            }>
              {(current) => {
                const option = () => models().options.find(({ model }) => model === current().option.model) ?? current().option
                return <>
                  <div class="sheet-section">{models().note}</div>
                  <ReadingView of={efforts.held()} what="the efforts" onRetry={() => { void efforts.refresh() }}>{(rows) => (
                    <EffortOptionList option={option()} efforts={rows()} fast={option().speed === "fast"} target={modelsScope()} waiting={modelsWait() || standsIn(efforts.held())}
                      working={(effort) => client.actions.working(effortKey(current().seat.roleId, option(), effort.effort))}
                      onChoose={(effort, speed) => chooseEffort(option(), effort, speed)} />
                  )}</ReadingView>
                </>
              }}
            </Show>
          )
        }}</ReadingView>
      }>
        <SheetRow label={KERNEL_COMMAND_NAMES.available} disabled={!owner()} onClick={openAvailable} />
        <Show when={sessionId() !== undefined} fallback={<div class="sheet-section">{selected().label}</div>}>
          <SettingRow label="Apply to" detail={bothRestriction()}>
            <SheetSegment
              label="Apply to"
              options={choices().map(({ scope, label }) => ({ value: scope.kind, label }))}
              value={selected().scope.kind}
              onChange={setScopeKind}
            />
          </SettingRow>
        </Show>
        <ReadingView of={table()} what="the roles" choice={appliesTo()} onRetry={() => { void reread() }}>
          {(current) => (
            <>
              <div class="model-roles">{seatGroups(() => current().groups)}</div>
              <div class="sheet-section">Reset</div>
              <SheetRow label="Reset every role to its default…" mark={current().owner.label} tone="warn" disabled={waiting()} working={client.actions.working(scopedKey("model-reset"))} onClick={resetAll} />
            </>
          )}
        </ReadingView>
      </Show>
    </Sheet>
  )
}
