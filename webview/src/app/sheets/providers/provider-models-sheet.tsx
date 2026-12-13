import { createEffect, createMemo, createResource, createSignal, on, onCleanup, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import { KERNEL_COMMAND_NAMES } from "../../../../../src/protocol/commands/command-names.js"
import { providerModelChoices } from "../../../../../src/protocol/client/auth/provider-account-copy.js"
import { providerSheetSource } from "./provider-view-model.js"
import { SettingRow, SheetSwitch } from "../controls.js"
import { providerModelTargetId, sameProviderModelTarget, type ProviderModelTarget, type ProviderModelView } from "../../../../../src/protocol/auth/provider-model-preference-protocol-types.js"
import { actionKey } from "../../../client/action-key.js"
import { describeFailure } from "../../../client/format/failure-message.js"
import { useClient } from "../../client-context.js"
import { Sheet, SheetEmpty, SheetLoading, SheetRow } from "../sheet.js"

/** Which models from a connected provider Flywheel may use.
 *
 *  Providers publish more models than an account is entitled to, and some are
 *  opt-in. This list decides what appears when a person chooses a model for a
 *  role. The exact account is chosen first, because a subscription provider
 *  can hold several and each has its own catalog. */

/** The surviving id closest to `lost` in the previous order, preferring the row that followed it. */
function nearestSurvivor(previous: readonly string[], lost: string, survivors: ReadonlySet<string>): string | undefined {
  const origin = previous.indexOf(lost)
  for (let distance = 1; distance < previous.length; distance += 1) {
    for (const candidate of [previous[origin + distance], previous[origin - distance]]) {
      if (candidate !== undefined && survivors.has(candidate)) return candidate
    }
  }
  return [...survivors][0]
}

export function ProviderModelsSheet() {
  const client = useClient()
  const source = () => providerSheetSource(client)
  const authStatus = createMemo(() => source().snapshot)
  const auth = () => authStatus()?.auth
  const activeProfileId = createMemo(() => auth()?.profile.id)
  createEffect(on(activeProfileId, (id) => {
    if (id === undefined) return
    void client.connection.dispatch({ type: "auth.catalog.refresh", scope: { kind: "profile", profileId: id } })
      .catch((cause: unknown) => client.report("warning", `Flywheel could not refresh models: ${describeFailure(cause)}`))
  }))
  const targets = createMemo(() => providerModelChoices(auth()?.providers ?? []))
  const [chosen, setChosen] = createSignal<{ profileId: string; target: ProviderModelTarget }>()
  createEffect(on(targets, choices => {
    const profileId = activeProfileId()
    const only = choices.length === 1 ? choices[0] : undefined
    if (profileId !== undefined && only && !source().origin?.target) {
      setChosen(previous => previous ?? { profileId, target: only.target })
    }
  }))
  const requested = () => source().origin?.target ?? chosen()?.target
  const target = createMemo(() => {
    const exact = requested()
    if (exact === undefined) return undefined
    if (chosen() && chosen()?.profileId !== activeProfileId()) return undefined
    return targets().find(choice => sameProviderModelTarget(choice.target, exact))
  })
  const account = createMemo(() => {
    const profileId = auth()?.profile.id
    const current = target()
    return profileId === undefined || current === undefined
      ? undefined
      : { profileId, target: current.target }
  }, undefined, {
    equals: (left, right) => left === right || (left !== undefined && right !== undefined &&
      left.profileId === right.profileId && sameProviderModelTarget(left.target, right.target)),
  })
  type Account = NonNullable<ReturnType<typeof account>>
  type List = ProviderModelView & { refreshFailed?: true }
  const querySource = createMemo(() => {
    const current = account()
    return current && { current, revision: auth()?.autoEnableNewModels?.eligibilityRevision }
  }, undefined, {
    equals: (left, right) => left?.current === right?.current && left?.revision === right?.revision,
  })
  type Source = NonNullable<ReturnType<typeof querySource>>
  let latestRead: Source & { promise: Promise<List> }
  let disposed = false
  onCleanup(() => { disposed = true })
  const [view, { refetch, mutate }] = createResource<List, Source, number>(querySource, ({ current, revision }, previous) => {
    // A patch can announce a commit whose reply already supplied or requested the list.
    if (previous.refetching === false && latestRead?.current === current && latestRead.revision === revision) return latestRead.promise
    const promise: Promise<List> = client.connection.query({ type: "provider_models.query", ...current }).catch((cause: unknown) => {
      const held = previous.value
      if (held?.profileId !== current.profileId || !sameProviderModelTarget(held.target, current.target)) throw cause
      if (!disposed && latestRead.promise === promise && account() === current) {
        client.report("warning", `Flywheel could not refresh the model list: ${describeFailure(cause)}`)
      }
      return { ...held, refreshFailed: true as const }
    })
    latestRead = { current, revision: typeof previous.refetching === "number" ? previous.refetching : revision, promise }
    return promise
  })
  const visible = () => {
    if (view.error !== undefined) return undefined
    const current = target()?.target
    const latest = view.latest
    if (!current || !latest || latest.profileId !== auth()?.profile.id) return undefined
    if (!sameProviderModelTarget(latest.target, current)) return undefined
    return latest
  }

  /** The newest read for `origin`, or undefined when the account changed or the sheet closed while waiting. */
  const freshView = async (origin: Account): Promise<ProviderModelView | undefined> => {
    let read: typeof latestRead
    let fresh: List
    do {
      read = latestRead
      fresh = await read.promise
      if (disposed || account() !== origin) return undefined
    } while (read !== latestRead)
    return fresh.refreshFailed ? undefined : fresh
  }

  const reportFailure = (cause: unknown) => {
    const message = describeFailure(cause)
    if (message.includes("stale provider-model preference mutation") || message.includes("auth profile inputs changed during provider-model preference mutation")) {
      void refetch()
      client.report("warning", "Model access changed. Review the refreshed list and try again.")
    } else client.report("warning", `Flywheel could not change the model list: ${message}`)
  }

  // All account and profile controls advance the same eligibility revision.
  const writes = () => actionKey("provider-models", activeProfileId())
  const controlKey = (kind: string) => actionKey("provider-models", activeProfileId(), kind, accountId())
  const accountId = createMemo(() => {
    const current = account()
    return current && providerModelTargetId(current.target)
  })
  const rowKey = (modelId: string) => actionKey("provider-model", activeProfileId(), accountId(), modelId)
  const canRecheck = () => visible()?.recheckAvailable === true
  type Commit = ProviderModelView | Pick<ProviderModelView, "profileId" | "eligibilityRevision">
  const change = (key: string, apply: (fresh: ProviderModelView) => Promise<Commit | undefined>) => {
    const origin = account()
    if (!origin || !visible() || visible()?.refreshFailed) return
    void client.actions.runInOrder(writes(), key, async () => {
      const fresh = await freshView(origin)
      if (!fresh) return
      const before = latestRead
      const result = await apply(fresh)
      if (!result || disposed || account() !== origin) return
      if (latestRead !== before && latestRead.revision === result.eligibilityRevision && !visible()?.refreshFailed) return
      if (latestRead === before && "rows" in result && result.profileId === origin.profileId && sameProviderModelTarget(result.target, origin.target)) {
        latestRead = { current: origin, revision: result.eligibilityRevision, promise: Promise.resolve(result) }
        mutate(result)
      } else await refetch(result.eligibilityRevision)
    }, cause => {
      if (!disposed && account() === origin) reportFailure(cause)
    })
  }
  const expected = (fresh: ProviderModelView) => ({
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
      return client.connection.dispatch({ type: "provider_model.set", ...expected(fresh), target: fresh.target, modelId, checked: !checked })
    })
  }
  const recheck = () => change(controlKey("recheck"), async fresh => {
    if (fresh.recheckAvailable) return client.connection.dispatch({ type: "provider_models.recheck", ...expected(fresh), target: fresh.target })
  })
  const deselect = () => change(controlKey("deselect"), async fresh => {
    if (fresh.preferenceAvailable !== false) return client.connection.dispatch({ type: "provider_models.deselect_all", ...expected(fresh), target: fresh.target })
  })
  const freeRoutes = (enabled: boolean) => change(controlKey("free"), async fresh => {
    if (fresh.freeRoutes) return client.connection.dispatch({ type: "provider_free_routes.set", ...expected(fresh), target: fresh.target, enabled })
  })
  const autoEnable = (enabled: boolean) => change(controlKey("auto"), fresh =>
    client.connection.dispatch({ type: "provider_models.set_auto_enable", ...expected(fresh), enabled }))

  const [filter, setFilter] = createSignal("")
  createEffect(on(account, () => setFilter("")))
  const rows = createMemo(() => {
    const query = filter().trim().toLowerCase()
    return visible()?.rows.filter(row => row.modelId.toLowerCase().includes(query)) ?? []
  })

  // A removed row must not strand the keyboard: focus moves to the nearest row that survived.
  const rowElements = new Map<string, HTMLElement>()
  let recheckElement: HTMLButtonElement | undefined
  let focusedModelId: string | undefined
  let renderedModelIds: readonly string[] = []
  createEffect(() => {
    const ids = rows().map((row) => row.modelId)
    const lost = focusedModelId
    if (lost !== undefined && !ids.includes(lost)) {
      const next = nearestSurvivor(renderedModelIds, lost, new Set(ids))
      focusedModelId = next
      const element = next === undefined ? recheckElement : rowElements.get(next)
      element?.focus({ preventScroll: true })
      element?.scrollIntoView({ block: "nearest" })
    }
    renderedModelIds = ids
  })
  const registerRow = (modelId: string, element: HTMLElement) => {
    rowElements.set(modelId, element)
    element.addEventListener("focus", () => { focusedModelId = modelId })
    element.addEventListener("blur", (event) => { if (event.relatedTarget !== null && focusedModelId === modelId) focusedModelId = undefined })
    onCleanup(() => { if (rowElements.get(modelId) === element) rowElements.delete(modelId) })
  }

  return (
    <Sheet title={KERNEL_COMMAND_NAMES.available} onClose={client.closeSheet} fill place={accountId() ?? "accounts"}>
      <Show when={auth()} fallback={<Show when={source().changed} fallback={<SheetLoading />}><SheetEmpty>The profile changed. Reopen Available models.</SheetEmpty></Show>}>
        <SheetRow label="Profile" value={auth()?.profile.displayName} />
        <Show when={target()} fallback={
          <>
            <Show when={requested()}><div class="sheet-problem">This account is no longer available.</div></Show>
            <Show when={source().origin?.target === undefined} fallback={<SheetEmpty>Return to Authentication and choose another account.</SheetEmpty>}>
              <Show when={targets().length > 0} fallback={
                <SheetRow label={KERNEL_COMMAND_NAMES.auth} detail="Connect a provider first." onClick={() => client.openSheet("providers", source().origin)} />
              }>
                <div class="sheet-section">Which account?</div>
                <Key each={targets()} by={choice => providerModelTargetId(choice.target)}>
                  {choice => <SheetRow label={choice().label} detail={choice().detail} onClick={() => setChosen({ profileId: activeProfileId()!, target: choice().target })} />}
                </Key>
              </Show>
            </Show>
          </>
        }>
          <SheetRow label={target()?.label} detail={target()?.detail} />
          <Show when={source().origin?.target === undefined && targets().length > 1}>
            <button type="button" class="ghost-text" onClick={() => setChosen(undefined)}>Change account</button>
          </Show>
          <Show when={!view.loading || visible() !== undefined} fallback={<SheetLoading />}>
            <Show when={view.error !== undefined || visible()?.refreshFailed}>
              <SheetEmpty>{view.error === undefined ? "Could not refresh models. Retry before editing." : `Could not read the catalog: ${describeFailure(view.error)}`}</SheetEmpty>
              <button type="button" class="ghost-text" onClick={() => { void refetch() }}>Retry</button>
            </Show>
            <Show when={visible()}>
              <Show when={auth()?.autoEnableNewModels}>{policy =>
                <SettingRow label="Auto-enable new models" mark={auth()?.profile.displayName} detail="Applies to all accounts in this profile. Keeps current selections.">
                  <SheetSwitch label="Auto-enable new models" on={policy().enabled} disabled={visible()?.refreshFailed} working={client.actions.working(controlKey("auto"))} onChange={autoEnable} />
                </SettingRow>
              }</Show>
              <Show when={visible()?.freeRoutes}>{routes =>
                <SettingRow label="Include and prefer free routes">
                  <SheetSwitch label="Include and prefer free routes" on={routes().enabled} disabled={visible()?.refreshFailed} working={client.actions.working(controlKey("free"))} onChange={freeRoutes} />
                </SettingRow>
              }</Show>
              <Show when={canRecheck()}>
                <button ref={(element) => { recheckElement = element }} class="ghost-text" disabled={visible()?.refreshFailed} aria-busy={client.actions.working(controlKey("recheck")) || undefined} onClick={recheck}>Recheck access</button>
              </Show>
              <Show when={(visible()?.audit?.remaining ?? 0) > 0}>
                <div class="sheet-section">{visible()?.audit?.remaining} access check{visible()?.audit?.remaining === 1 ? "" : "s"} pending</div>
              </Show>
              <Show when={(visible()?.rows.length ?? 0) > 0} fallback={<SheetEmpty>{(visible()?.audit?.refused ?? 0) > 0 ? "No models are currently available for this account. Recheck access to try again." : `${visible()?.providerDisplayName ?? "This provider"} publishes no selectable models.`}</SheetEmpty>}>
                <Show when={visible()?.preferenceAvailable !== false}>
                  <button type="button" class="ghost-text" disabled={visible()?.refreshFailed} aria-busy={client.actions.working(controlKey("deselect")) || undefined} onClick={deselect}>Deselect all</button>
                </Show>
                <input class="sheet-search" type="search" aria-label="Filter models" placeholder="Filter models" value={filter()} onInput={event => setFilter(event.currentTarget.value)} />
                <Show when={rows().length === 0}><SheetEmpty>No matching models.</SheetEmpty></Show>
                <Key each={rows()} by="modelId">
                  {(row) => (
                    <SheetRow
                      rowRef={(element) => registerRow(row().modelId, element)}
                      label={<>{row().checked ? "✓ " : ""}{row().modelId}</>}
                      detail={row().unavailableReason ?? (row().accessState === "pending" ? "Access pending" : row().optInAvailable ? undefined : "not available on this account")}
                      tone={row().unavailableReason === undefined && (row().optInAvailable || row().checked) ? undefined : "warn"}
                      working={client.actions.working(rowKey(row().modelId))}
                      disabled={visible()?.refreshFailed}
                      onClick={() => toggle(row().modelId, row().checked)}
                    />
                  )}
                </Key>
              </Show>
            </Show>
          </Show>
        </Show>
      </Show>
    </Sheet>
  )
}
