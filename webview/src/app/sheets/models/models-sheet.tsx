import { currentOf } from "../../../../../src/protocol/client/runtime/reading/reading.js"
import { createEffect, createMemo, createResource, createSignal, on, onCleanup, Show, type Accessor } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { EffortOptionRow, ModelOptionRow, RuntimeSaveModelEffortMutation } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import { chatScopeChoices, modelProfileMark, modelScopeNote, modelScopeRestriction } from "../../../../../src/protocol/client/format.js"
import { summaryOf } from "../../../client/session/view-state.js"
import { actionKey } from "../../../client/action-key.js"
import { isProfileModelRole } from "../../../../../src/protocol/auth/brief-role-id.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { roleGroups, type ModelScope, type SeatGroup, type SeatRow } from "./model-roles.js"
import { useClient } from "../../client-context.js"
import { createModelCatalog } from "./model-catalog.js"
import { EffortOptionList, ModelOptionList, effortWithoutPage, offersEffortPage } from "./model-option-list.js"
import { SettingRow, SheetSegment } from "../controls.js"
import { Sheet, SheetEmpty, SheetLoading, SheetRow } from "../sheet.js"
import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"

type Choice = ReturnType<typeof chatScopeChoices>[number]
interface ScopeOwner {
  readonly scope: ModelScope
  readonly write: Choice["scope"]
  readonly profileId: string | undefined
}
type ScopedPage = {
  readonly owner: ScopeOwner
}
type Page =
  | { readonly kind: "roles" }
  | ({ readonly kind: "options"; readonly seat: SeatRow; readonly options: readonly ModelOptionRow[] } & ScopedPage)
  | ({ readonly kind: "effort"; readonly seat: SeatRow; readonly option: ModelOptionRow; readonly efforts: readonly EffortOptionRow[] } & ScopedPage)

export function ModelsSheet() {
  const client = useClient()
  const sessionId = createMemo(() => client.state().sessionId)
  const sessionKind = createMemo(() => summaryOf(client.state(), sessionId())?.kind)
  const chatProfile = () => currentOf(client.state().authStatus)?.value.auth.profile
  const defaultProfile = () => client.state().defaultAuthStatus?.auth.profile
  const bothRestriction = createMemo(() => modelScopeRestriction(sessionKind() === "workflow-agent", chatProfile()?.id, defaultProfile()?.id))
  const choices = createMemo(() => chatScopeChoices(sessionId()).filter(({ scope }) => scope.kind !== "defaults-and-session" || !bothRestriction()))
  const [scopeKind, setScopeKind] = createSignal<Choice["scope"]["kind"]>("session")
  const selected = createMemo(() => choices().find(({ scope }) => scope.kind === scopeKind()) ?? choices()[0]!)
  // Both reads the chat's profile and its expected profile entries.
  const readScope = createMemo<ModelScope>(() => {
    const write = selected().scope
    return write.kind === "defaults-and-session" ? { kind: "session", sessionId: write.sessionId } : write
  })
  const { profile, revision: catalogRevision } = createModelCatalog(readScope)
  const scopeOwner = createMemo<ScopeOwner, undefined>(() => ({ scope: readScope(), write: selected().scope, profileId: profile()?.id }), undefined, {
    equals: (a, b) => a?.profileId === b.profileId && a?.write.kind === b.write.kind &&
      (a.write.kind === "defaults" || (b.write.kind !== "defaults" && a.write.sessionId === b.write.sessionId)),
  })
  const openAvailable = () => {
    const { scope, profileId } = scopeOwner()
    if (profileId) client.openSheet("provider-models", { kind: "provider-models", scope, profileId })
  }
  const profileRole = (seat: SeatRow) => isProfileModelRole(seat.roleId) && !(scopeOwner().scope.kind === "session" && sessionKind() === "workflow-agent")
  const target = (seat?: SeatRow) => seat && profileRole(seat) ? "This profile" : selected().label
  const appliesTo = (seat: SeatRow) => modelScopeNote(profileRole(seat) ? "profile" : selected().scope.kind, profile())
  const [page, setPage] = createSignal<Page>({ kind: "roles" })
  const seeded = () => scopeOwner().profileId !== undefined
  const [generation, setGeneration] = createSignal(0)
  let navigation = 0
  let disposed = false
  onCleanup(() => { disposed = true; navigation += 1 })
  const reread = () => setGeneration((count) => count + 1)
  createEffect(on(scopeOwner, () => { navigation += 1; setPage({ kind: "roles" }) }, { defer: true }))

  const [table] = createResource(() => seeded() && ({ owner: scopeOwner(), generation: generation() }), async ({ owner }, previous): Promise<{
    owner: ScopeOwner; roleIds: readonly string[]; groups: readonly SeatGroup[]
  }> => {
    const current = owner.scope
    try {
      const roles = await client.connection.query({ type: "modelRoles" })
      const assignments = await client.connection.query({ type: "modelAssignments", scope: current, slots: roles.roles.map((role) => ({ kind: "role" as const, roleId: role.id })) })
      return {
        owner,
        roleIds: roles.roles.map((role) => role.id),
        groups: roleGroups(roles.roles, assignments),
      }
    } catch (cause) {
      if (previous.value?.owner === owner) return previous.value
      throw cause
    }
  })
  // The rows of the previous target stay on screen until those of the new one replace their values in place.
  // Their profile entries belong to the previous target, so no row opens or resets while they show.
  const visibleTable = () => table.error === undefined ? table.latest : undefined
  const held = () => { const shown = visibleTable(); return shown !== undefined && shown.owner !== scopeOwner() }

  const failed = (verb: string) => (cause: unknown) => client.report("warning", `Flywheel could not ${verb}: ${describeFailure(cause)}`)
  const isCurrent = (owner: ScopeOwner) => !disposed && scopeOwner() === owner
  const failedFor = (owner: ScopeOwner, verb: string) => (cause: unknown) => {
    if (isCurrent(owner)) failed(verb)(cause)
  }
  createEffect(on([scopeOwner, catalogRevision], ([owner], previous) => {
    // A new target starts its own table read. Only revisions within that target need a refresh.
    if (owner !== previous?.[0]) return
    const source = page()
    if (source.kind === "roles") { reread(); return }
    if (source.kind !== "options") return
    let active = true
    onCleanup(() => { active = false })
    void client.connection.query({ type: "modelOptions", scope: source.owner.scope, slot: { kind: "role", roleId: source.seat.roleId } })
      .then((options) => {
        if (active && page() === source && isCurrent(source.owner)) setPage({ ...source, options })
      })
      .catch(failedFor(source.owner, "refresh the models"))
  }))

  // Every row works from its tap until the runtime answers it, and a second
  // tap joins the running read or write. Each read takes its navigation
  // number when it starts, inside the action, so a joining tap does not make
  // the running read stale.
  const scopedKey = (action: "model-role" | "model-reset", ...parts: string[]) => {
    const { write, profileId } = scopeOwner()
    return actionKey(action, write.kind, write.kind === "defaults" ? undefined : write.sessionId, profileId, ...parts)
  }
  const seatKey = (seat: SeatRow) => scopedKey("model-role", seat.roleId)
  const optionKey = (seat: SeatRow, option: ModelOptionRow) => scopedKey("model-role", seat.roleId, option.model ?? "")
  const effortKey = (seat: SeatRow, option: ModelOptionRow, effort: EffortOptionRow["effort"]) => scopedKey("model-role", seat.roleId, option.model ?? "", String(effort))

  /** Reads a role's options and opens them. A catalog change during the read
   *  reads again inside the same action. */
  const readSeat = async (seat: SeatRow): Promise<void> => {
    const read = ++navigation
    const owner = scopeOwner()
    const revision = catalogRevision()
    try {
      const options = await client.connection.query({ type: "modelOptions", scope: owner.scope, slot: { kind: "role", roleId: seat.roleId } })
      if (!isCurrent(owner) || read !== navigation) return
      if (revision !== catalogRevision()) {
        await readSeat(seat)
        return
      }
      if (options.length === 0) {
        client.report("info", `No models are available for ${seat.label}.`)
        return
      }
      setPage({ kind: "options", seat, options, owner })
    } catch (cause) {
      failedFor(owner, "list the models")(cause)
    }
  }
  const openSeat = (seat: SeatRow) => { if (!held()) void client.actions.run(seatKey(seat), () => readSeat(seat)) }

  // Saves to one seat run in order, from this sheet or the chat model sheet.
  // Each expects the profile entry its seat row showed, so the runtime
  // refuses a later save as stale if an earlier one changed that entry; a
  // second tap queued behind a save to the same seat is refused that way.
  // Either answer returns to the roles and reads them again, so a retry
  // starts from a row that shows the entry the file holds.
  const save = (source: ScopedPage, seat: SeatRow, option: ModelOptionRow, effort: EffortOptionRow["effort"], speed?: RuntimeSaveModelEffortMutation["speed"]): Promise<boolean> => {
    const destination = target(seat)
    return client.actions.runInOrder(actionKey("model-seat", seat.roleId), effortKey(seat, option, effort), () => {
      if (!isCurrent(source.owner)) {
        client.report("warning", `The model target changed. Reopen ${seat.label} to try again.`)
        return Promise.resolve()
      }
      const read = ++navigation
      const settled = () => {
        if (isCurrent(source.owner) && read === navigation) setPage({ kind: "roles" })
        reread()
      }
      return client.connection.dispatch({ type: "model.save_effort", scope: source.owner.write, slot: { kind: "role", roleId: seat.roleId }, model: option.model, effort, ...(speed === undefined ? {} : { speed }), expected: seat.configured ?? { kind: "absent" } })
        .then((result) => {
          if (result.warning) client.report("warning", result.warning)
          else client.report("info", `${destination} · ${seat.label}: ${result.label}`)
          settled()
        }, (cause: unknown) => {
          failed("change the model")(cause)
          settled()
        })
    })
  }

  const choose = (source: ScopedPage, seat: SeatRow, option: ModelOptionRow) => {
    if (!option.selectable) return
    if (option.model === null) {
      void save(source, seat, option, null)
      return
    }
    void client.actions.run(optionKey(seat, option), () => {
      const read = ++navigation
      return client.connection.query({ type: "effortOptions", scope: source.owner.scope, slot: { kind: "role", roleId: seat.roleId }, model: option.model })
        .then(async (efforts) => {
          if (!isCurrent(source.owner) || read !== navigation) return
          // A session snapshot cannot store a concrete model with inherited effort.
          const selectable = efforts.filter((entry) => entry.selectable && (entry.effort !== null || source.owner.write.kind === "defaults"))
          if (offersEffortPage(option, selectable)) {
            setPage({ kind: "effort", seat, option, efforts: selectable, owner: source.owner })
            return
          }
          await save(source, seat, option, effortWithoutPage(option, selectable))
        })
        .catch(failedFor(source.owner, "list the efforts"))
    })
  }

  const resetAll = () => {
    const current = table()
    if (!current || held()) return
    const owner = scopeOwner()
    const resetTarget = target()
    const detail = {
      session: "Remove this session's overrides so its roles inherit the defaults again.",
      defaults: "Reset the role defaults for new sessions. This does not reset open sessions.",
      "defaults-and-session": "Reset the role defaults for new sessions and remove this session's overrides.",
    }[owner.write.kind]
    const run = async () => {
      const confirmed = await client.confirm({
        title: `Reset every role? ${resetTarget}`,
        detail,
        confirmLabel: "Reset all",
        destructive: true,
      })
      if (!confirmed || !isCurrent(owner)) return
      await client.actions.run(scopedKey("model-reset"), async () => {
        const expected = Object.fromEntries(current.groups.flatMap((group) => group.rows).flatMap((seat) => seat.configured === undefined ? [] : [[seat.roleId, seat.configured]]))
        const result = await client.connection.dispatch({ type: "model.reset_assignments", scope: owner.write, slots: current.roleIds.map((roleId) => ({ kind: "role" as const, roleId })), expected })
        if (!isCurrent(owner)) return
        if (result.warning) client.report("warning", result.warning)
        else client.report("info", `Roles reset: ${resetTarget}`)
        reread()
      }, (cause) => {
        failedFor(owner, "reset the roles")(cause)
        // A refused reset read rows that are out of date; a retry needs the entries the file holds now.
        reread()
      })
    }
    void run().catch(failedFor(owner, "reset the roles"))
  }

  // Solid's Show narrows on what `when` returns, so each page kind gets an
  // accessor that returns it or nothing.
  const optionsPage = () => { const current = page(); return current.kind === "options" ? current : undefined }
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
    return current.kind === "options" || current.kind === "effort" ? `${current.kind}:${current.seat.roleId}` : current.kind
  }
  const back = () => {
    navigation += 1
    const current = page()
    // Back from an effort re-reads the options: a save may have moved the
    // current mark since the list was fetched.
    if (current.kind === "effort" && isCurrent(current.owner)) openSeat(current.seat)
    else setPage({ kind: "roles" })
  }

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
                    valueBusy={held()}
                    working={client.actions.working(seatKey(row()))}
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
    <Sheet title={title()} mark={page().kind === "roles" ? modelProfileMark(profile()) : undefined} place={place()} onClose={client.closeSheet} onBack={page().kind === "roles" ? undefined : back}>
      <Show when={page().kind === "roles"}>
        <SheetRow label={KERNEL_COMMAND_NAMES.available} disabled={!profile()} onClick={openAvailable} />
        <Show when={sessionId() !== undefined} fallback={<div class="sheet-section">{target()}</div>}>
          <SettingRow label="Apply to" detail={bothRestriction()}>
            <SheetSegment
              label="Apply to"
              options={choices().map(({ scope, label }) => ({ value: scope.kind, label }))}
              value={selected().scope.kind}
              writing={(kind) => held() && kind === selected().scope.kind}
              onChange={setScopeKind}
            />
          </SettingRow>
        </Show>
      </Show>
      <Show when={(seeded() && !table.loading) || visibleTable() !== undefined || page().kind !== "roles"} fallback={<SheetLoading />}>
        <Show when={table.error === undefined || visibleTable() !== undefined} fallback={<SheetEmpty>Could not read the roles: {describeFailure(table.error)}</SheetEmpty>}>
          <Show when={page().kind === "roles" ? visibleTable() : undefined}>
            {(current) => (
              <>
                <div class="model-roles">{seatGroups(() => current().groups)}</div>
                <div class="sheet-section">Reset</div>
                <SheetRow label="Reset every role to its default…" mark={target()} tone="warn" working={client.actions.working(scopedKey("model-reset"))} onClick={resetAll} />
              </>
            )}
          </Show>
          <Show when={optionsPage()}>
            {(current) => (
              <>
                <Show when={current().seat.savedModel}>{(saved) => <div class="sheet-section">Saved: {saved()}</div>}</Show>
                <ModelOptionList
                  options={current().options}
                  scope={appliesTo(current().seat)}
                  working={(option) => client.actions.working(optionKey(current().seat, option))}
                  onChoose={(option) => choose(current(), current().seat, option)}
                />
              </>
            )}
          </Show>
          <Show when={effortPage()}>
            {(current) => (
              <>
                <div class="sheet-section">{appliesTo(current().seat)}</div>
                <EffortOptionList
                  option={current().option}
                  efforts={current().efforts}
                  fast={current().option.speed === "fast"}
                  working={(effort) => client.actions.working(effortKey(current().seat, current().option, effort.effort))}
                  onChoose={(effort, speed) => { void save(current(), current().seat, current().option, effort.effort, speed) }}
                />
              </>
            )}
          </Show>
        </Show>
      </Show>
    </Sheet>
  )
}
