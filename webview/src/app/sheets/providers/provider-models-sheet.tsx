import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"
import { providerModelChoices } from "../../../../../src/protocol/client/auth/provider-account-copy.js"
import { currentOf, hold, IDLE, newerOf, READING, readingOf, shownOf, standsIn, type Held } from "../../../../../src/protocol/runtime/reading.js"
import { createReading } from "../../../client/reading/create-reading.js"
import { createProviderSheetSource } from "./provider-view-model.js"
import { SettingRow, SheetSwitch } from "../controls.js"
import { providerModelTargetId, sameProviderModelTarget, type ProviderModelTarget, type ProviderModelView } from "../../../../../src/protocol/auth/provider-model-preference-protocol-types.js"
import { actionKey } from "../../../client/action-key.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { useClient } from "../../client-context.js"
import { ReadingView, Sheet, SheetEmpty, SheetRow } from "../sheet.js"

/** Which models from a connected provider Flywheel may use.
 *
 *  Providers publish more models than an account is entitled to, and some are
 *  opt-in. This list decides what appears when a person chooses a model for a
 *  role. The exact account is chosen first, because a subscription provider
 *  can hold several and each has its own catalog. */

interface Account {
  readonly profileId: string
  readonly target: ProviderModelTarget
}

/** The list of one account, with the names that it goes under. */
interface AccountModels {
  readonly view: ProviderModelView
  readonly profile: string
  readonly account: ReturnType<typeof providerModelChoices>[number]
}

export function ProviderModelsSheet() {
  const client = useClient()
  const source = createProviderSheetSource(client)
  /** The auth view on screen, which can be the last chat's. */
  const auth = () => shownOf(source.held())?.auth
  const profileId = createMemo(() => auth()?.profile.id)
  const waiting = () => standsIn(source.held())
  createEffect(on(profileId, (id) => {
    if (id === undefined) return
    void client.connection.dispatch({ type: "auth.catalog.refresh", scope: { kind: "profile", profileId: id } })
      .catch((cause: unknown) => client.report("warning", `Flywheel could not refresh models: ${describeFailure(cause)}`))
  }))
  const choices = createMemo(() => providerModelChoices(auth()?.providers ?? []))
  /** What the person chose here. No target asks for the list of accounts. */
  const [picked, setPicked] = createSignal<{ readonly profileId: string; readonly target: ProviderModelTarget | undefined }>()
  /** The account asked for: the opener's, the person's choice, or the only one. An account that is asked for stays so
   *  when it leaves, and no account carries over to another profile. */
  const requested = createMemo<Account | undefined>((last) => {
    const id = profileId()
    if (id === undefined) return undefined
    const choice = picked()
    const target = source.account() ?? (choice?.profileId === id ? choice.target : last?.profileId === id ? last.target : choices().length === 1 ? choices()[0]?.target : undefined)
    return target && { profileId: id, target }
  })
  const choice = createMemo(() => {
    const exact = requested()
    return exact && choices().find(({ target }) => sameProviderModelTarget(target, exact.target))
  })
  const account = createMemo<Account | undefined>(() => choice() && requested(), undefined, {
    equals: (left, right) => left === right || (left !== undefined && right !== undefined &&
      left.profileId === right.profileId && sameProviderModelTarget(left.target, right.target)),
  })
  const accountKey = ({ profileId: id, target }: Account) => JSON.stringify([id, providerModelTargetId(target)])

  /** The answer of a write, which holds the list that the write left or reads it. The announcement of the write takes the
   *  same list, so one write costs at most one read. */
  let reply: { readonly account: Account; readonly revision: number; readonly list: Promise<ProviderModelView> } | undefined
  let taking = false
  let newest: Promise<ProviderModelView> | undefined
  let disposed = false
  onCleanup(() => { disposed = true })
  const readList = (origin: Account, revision: number | undefined): Promise<ProviderModelView> => {
    const left = reply?.account === origin && (taking || reply.revision === revision) ? reply : undefined
    if (left?.revision === revision) reply = undefined
    taking = false
    newest = left?.list ?? client.connection.query({ type: "provider_models.query", ...origin })
    return newest
  }
  /** The scope of the wanted list. While the auth view of another scope stands in, no account is known, so the last list stays. */
  const wanted = createMemo(() => { const origin = account(); return origin && (waiting() ? source.name() : accountKey(origin)) })
  const models = createReading<ProviderModelView>(client.connection, () => {
    const [key, origin] = [wanted(), account()]
    if (key === undefined || origin === undefined) return undefined
    if (waiting()) return { key, read: undefined }
    const revision = auth()?.eligibilityRevision
    return { key, revision, read: () => readList(origin, revision) }
  })
  const content = createMemo<Held<AccountModels>>((previous) => {
    const answer = readingOf(models.held())
    const [named, profile] = [choice(), auth()?.profile]
    if (answer.kind !== "ready") return hold(previous, wanted(), answer)
    return hold(previous, wanted(), named && profile ? { ...answer, value: { view: answer.value, account: named, profile: profile.displayName } } : READING)
  }, IDLE)
  /** The names over the list: those of the list on screen, else those of the account that is read. */
  const heading = () => shownOf(content()) ?? { account: choice(), profile: auth()?.profile.displayName }
  /** The list stands in, or its last reread failed, so an edit would start from rows that are out of date. */
  const stale = () => { const newer = newerOf(content()); return standsIn(content()) || (newer !== undefined && newer.kind !== "reading") }
  /** An edit started for `origin` still applies to the account of the sheet. */
  const stillAt = (origin: Account) => !disposed && !waiting() && account() === origin

  /** The newest list of `origin`, or undefined when it cannot be read, or the account changed or the sheet closed while waiting. */
  const freshView = async (origin: Account): Promise<ProviderModelView | undefined> => {
    let read: typeof newest
    let fresh: ProviderModelView | undefined
    do {
      read = newest
      fresh = await read?.catch(() => undefined)
      if (!stillAt(origin)) return undefined
    } while (read !== newest)
    return fresh
  }

  const reportFailure = (cause: unknown) => {
    const message = describeFailure(cause)
    if (message.includes("stale provider-model preference mutation") || message.includes("auth profile inputs changed during provider-model preference mutation")) {
      void models.refresh()
      client.report("warning", "Model access changed. Review the refreshed list and try again.")
    } else client.report("warning", `Flywheel could not change the model list: ${message}`)
  }

  // Provider and account writes share one profile revision.
  const writes = () => actionKey("provider-models", profileId())
  const autoKey = () => actionKey("provider-models", profileId(), "auto", account()?.target.providerId)
  const accountId = createMemo(() => { const current = account(); return current && providerModelTargetId(current.target) })
  const controlKey = (kind: string) => actionKey("provider-models", profileId(), kind, accountId())
  const rowKey = (modelId: string) => actionKey("provider-model", profileId(), accountId(), modelId)
  type Commit = ProviderModelView | Pick<ProviderModelView, "profileId" | "eligibilityRevision">
  const change = (key: string, apply: (fresh: ProviderModelView) => Promise<Commit | undefined>) => {
    const origin = account()
    if (origin === undefined || currentOf(content()) === undefined || stale()) return
    void client.actions.runInOrder(writes(), key, async () => {
      const fresh = await freshView(origin)
      if (!fresh) return
      const before = newest
      const result = await apply(fresh)
      if (!result || !stillAt(origin)) return
      const revision = result.eligibilityRevision
      const announced = auth()?.eligibilityRevision ?? revision
      // An announcement came first, of this write or of a later change, and already reads what the write left.
      if (newest !== before && announced >= revision && !stale()) return
      // The list of a reply that a later change overtook is out of date, so the refresh reads the list.
      if (announced <= revision) {
        reply = { account: origin, revision, list: "rows" in result ? Promise.resolve(result) : client.connection.query({ type: "provider_models.query", ...origin }) }
        taking = true
      }
      await models.refresh()
    }, cause => {
      if (stillAt(origin)) reportFailure(cause)
    })
  }
  const expected = (fresh: ProviderModelView) => ({
    target: fresh.target,
    queriedProfileId: fresh.profileId,
    queriedEligibilityRevision: fresh.eligibilityRevision,
  })
  const toggle = (modelId: string, checked: boolean) => {
    change(rowKey(modelId), async fresh => {
      const row = fresh.rows.find(candidate => candidate.modelId === modelId)
      if (!row || (!row.optInAvailable && !checked)) {
        client.report("warning", row?.unavailableReason ?? `${modelId} is not available on this account.`)
        return
      }
      return client.connection.dispatch({ type: "provider_model.set", ...expected(fresh), modelId, checked: !checked })
    })
  }
  const recheck = () => change(controlKey("recheck"), async fresh => {
    if (fresh.recheckAvailable) return client.connection.dispatch({ type: "provider_models.recheck", ...expected(fresh) })
  })
  const deselect = () => change(controlKey("deselect"), async fresh => {
    if (fresh.preferenceAvailable !== false) return client.connection.dispatch({ type: "provider_models.deselect_all", ...expected(fresh) })
  })
  const freeRoutes = (enabled: boolean) => change(controlKey("free"), async fresh => {
    if (fresh.freeRoutes) return client.connection.dispatch({ type: "provider_free_routes.set", ...expected(fresh), enabled })
  })
  const autoEnable = (enabled: boolean) => change(autoKey(), fresh =>
    client.connection.dispatch({ type: "provider_models.set_auto_enable", ...expected(fresh), enabled }))

  const [filter, setFilter] = createSignal("")
  const listScope = createMemo(() => { const held = content(); return held.kind === "ready" ? held.scope : undefined })
  createEffect(on(listScope, () => setFilter("")))

  return (
    <Sheet title={KERNEL_COMMAND_NAMES.available} onClose={client.closeSheet} fill place={account() ? listScope() ?? "models" : "accounts"}>
      <ReadingView of={source.held()} what="the accounts" scope={source.name()} onRetry={() => { void client.actions.rereadShown() }}>{() => <>
        <SheetRow label="Profile" value={heading().profile} />
        <Show when={account()} fallback={
          <>
            <Show when={requested()}><div class="sheet-problem">This account is no longer available.</div></Show>
            <Show when={source.account() === undefined} fallback={<SheetEmpty>Return to Authentication and choose another account.</SheetEmpty>}>
              <Show when={choices().length > 0} fallback={
                <SheetRow label={KERNEL_COMMAND_NAMES.auth} detail="Connect a provider first." onClick={() => client.openSheet("providers", source.origin())} />
              }>
                <div class="sheet-section">Which account?</div>
                <Key each={choices()} by={option => providerModelTargetId(option.target)}>
                  {option => <SheetRow label={option().label} detail={option().detail} disabled={waiting()} onClick={() => { const id = profileId(); if (id !== undefined) setPicked({ profileId: id, target: option().target }) }} />}
                </Key>
              </Show>
            </Show>
          </>
        }>
          <SheetRow label={heading().account?.label} detail={heading().account?.detail} />
          <Show when={source.account() === undefined && choices().length > 1}>
            <button type="button" class="ghost-text" aria-disabled={waiting() || undefined} onClick={() => { const id = profileId(); if (id !== undefined && !waiting()) setPicked({ profileId: id, target: undefined }) }}>Change account</button>
          </Show>
          <ReadingView of={content()} what="the catalog" scope={[source.name(), profileId(), accountId()].join("/")} onRetry={() => { void models.refresh() }}>{(shown) => {
            const view = () => shown().view
            const rows = createMemo(() => {
              const query = filter().trim().toLowerCase()
              return view().rows.filter(row => row.modelId.toLowerCase().includes(query))
            })
            return <>
              <SettingRow label="Auto-enable new models" mark={shown().profile} detail={`Applies to all ${view().providerDisplayName} logins. Keeps current selections.`}>
                <SheetSwitch label="Auto-enable new models" on={view().autoEnableNewModels === true} waiting={stale()} working={client.actions.working(autoKey())} onChange={autoEnable} />
              </SettingRow>
              <Show when={view().freeRoutes}>{routes =>
                <SettingRow label="Include and prefer free routes">
                  <SheetSwitch label="Include and prefer free routes" on={routes().enabled} waiting={stale()} working={client.actions.working(controlKey("free"))} onChange={freeRoutes} />
                </SettingRow>
              }</Show>
              <Show when={view().recheckAvailable}>
                {/* The checks that still run stand beside the button that starts them. Every account with checks has it, so no row moves when they start or end. */}
                <div class="access-recheck">
                  <button type="button" class="ghost-text" aria-disabled={stale() || undefined} aria-busy={client.actions.working(controlKey("recheck")) || undefined} onClick={recheck}>Recheck access</button>
                  <span class="access-checks" role="status">{pendingChecks(view())}</span>
                </div>
              </Show>
              <Show when={view().rows.length > 0} fallback={<SheetEmpty>{(view().audit?.refused ?? 0) > 0 ? "No models are currently available for this account. Recheck access to try again." : `${view().providerDisplayName} publishes no selectable models.`}</SheetEmpty>}>
                <Show when={view().preferenceAvailable !== false}>
                  <button type="button" class="ghost-text" aria-disabled={stale() || undefined} aria-busy={client.actions.working(controlKey("deselect")) || undefined} onClick={deselect}>Deselect all</button>
                </Show>
                <input class="sheet-search" type="search" aria-label="Filter models" placeholder="Filter models" value={filter()} onInput={event => setFilter(event.currentTarget.value)} />
                <Show when={rows().length === 0}><SheetEmpty>No matching models.</SheetEmpty></Show>
                <Key each={rows()} by="modelId">
                  {(row) => {
                    // One element for the life of the row. It takes the same room with and without a check, so the model id wraps the same way.
                    const access = <span class="access-mark"><Show when={row().unavailableReason === undefined && row().accessState === "pending"}>
                      <span aria-hidden="true">…</span><span class="visually-hidden">Access pending</span>
                    </Show></span>
                    return <SheetRow
                      label={<>{row().checked ? "✓ " : ""}{row().modelId}</>}
                      detail={row().unavailableReason ?? (row().accessState === "pending" || row().optInAvailable ? undefined : "not available on this account")}
                      value={view().recheckAvailable ? access : undefined}
                      tone={row().unavailableReason === undefined && (row().optInAvailable || row().checked) ? undefined : "warn"}
                      working={client.actions.working(rowKey(row().modelId))}
                      disabled={stale()}
                      onClick={() => toggle(row().modelId, row().checked)}
                    />
                  }}
                </Key>
              </Show>
            </>
          }}</ReadingView>
        </Show>
      </>}</ReadingView>
    </Sheet>
  )
}

/** The access checks of an account that have not answered. */
function pendingChecks(view: ProviderModelView): string | undefined {
  const remaining = view.audit?.remaining ?? 0
  return remaining > 0 ? `${remaining} access check${remaining === 1 ? "" : "s"} pending` : undefined
}
