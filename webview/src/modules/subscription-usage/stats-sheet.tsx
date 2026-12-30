import { createEffect, createMemo, createResource, on, onCleanup, Show, Index } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import { statsCosts, statsTokenLines, usageAmounts, generationSpeedLines, ownRequestLines, type UsageSessionStats, USAGE_SPEND_SURFACE, USAGE_STATS_COMMAND_NAME } from "../../../../src/protocol/modules/subscription-usage.js"
import { readRetainedQuery, type QueryReading } from "../../../../src/protocol/client/modules/retained-query.js"
import { actionKey } from "../../client/action-key.js"
import { sessionNoun, summaryOf } from "../../client/session/view-state.js"
import { useClient } from "../../app/client-context.js"
import { Sheet, SheetEmpty, SheetLoading, SheetRow } from "../../app/sheets/sheet.js"
import { describeFailure } from "../../client/format/failure-message.js"
import { MONEY_SPENT, SUBSCRIPTION_VALUE, SUBSCRIPTION_VALUE_NOTE } from "../../../../src/protocol/session/budget-protocol-types.js"

/** Session accounting is read only while this sheet is mounted. */
export function StatsSheet() {
  const client = useClient()
  const sessionId = createMemo(() => client.state().sessionId)
  const [stats, { refetch }] = createResource(
    sessionId,
    (id, { value }): Promise<QueryReading<UsageSessionStats>> =>
      readRetainedQuery(id, () => client.connection.query({ type: "usage.stats", sessionId: id }), value),
  )
  // The sheet reads again on its own every few seconds, in silence: a line that came and went with each read would move
  // every row. A read that the person asked for shows on its button.
  const refreshKey = actionKey("subscription-usage.stats")
  const refresh = () => { void client.actions.run(refreshKey, async () => { await refetch() }) }
  createEffect(on(sessionId, (id) => {
    if (id === undefined) return
    const timer = setInterval(() => { if (!stats.loading) void refetch() }, 5_000)
    onCleanup(() => clearInterval(timer))
  }))
  const reading = () => stats.latest?.key === sessionId() ? stats.latest : undefined
  const current = () => reading()?.value
  const error = () => reading()?.error
  const costs = createMemo(() => {
    const data = current()
    return data && statsCosts(data, data.agent ?? (sessionNoun(summaryOf(client.state(), sessionId())?.kind) !== "session"))
  })
  const generation = createMemo(() => {
    const data = current()
    return data === undefined ? undefined : generationSpeedLines(data.generation)
  })
  const ownRequests = createMemo(() => {
    const data = current()
    return data === undefined ? undefined : ownRequestLines(data)
  })
  return (
    <Sheet fill title={USAGE_STATS_COMMAND_NAME} onClose={client.closeSheet} tools={<Show when={error()}><button class="ghost-text" aria-busy={client.actions.working(refreshKey) || undefined} onClick={refresh}>Retry</button></Show>}>
      <Show when={sessionId() !== undefined} fallback={<SheetEmpty>No active session. Select a session to see its stats.</SheetEmpty>}>
        <Show when={error()}>{(message) => <div class="usage-summary" role="alert">Could not read stats: {describeFailure(message())}{current() ? ` · Last reading ${new Date(current()!.asOf).toLocaleTimeString()}` : ""}</div>}</Show>
        <Show when={current()} fallback={<Show when={stats.loading} fallback={<SheetEmpty>Stats unavailable. Retry to update.</SheetEmpty>}><SheetLoading /></Show>}>
          {(data) => (
            <>
              <Show when={costs()}>{cost => <>
                <div class="usage-summary">{cost().scope}</div>
                <div class="usage-costs">
                  <div class="usage-columns usage-columns-head"><span /><span>{MONEY_SPENT.label}</span><span>{SUBSCRIPTION_VALUE.label}</span></div>
                  <Key each={cost().rows} by="label">{row =>
                    <div class="usage-columns">
                      <span classList={{ "usage-total-only": cost().rows.length === 1 }}>{row().label}</span>
                      <span><span class="usage-inline-label">{MONEY_SPENT.label}</span>{row().spent}</span>
                      <span><span class="usage-inline-label">{SUBSCRIPTION_VALUE.label}</span>{row().value}</span>
                    </div>
                  }</Key>
                </div>
                <div class="usage-summary">{SUBSCRIPTION_VALUE_NOTE}</div>
              </>}</Show>
              <Show when={data().partial}><div class="usage-summary">Some usage is missing.</div></Show>
              <Show when={data().totals.priceUnavailable}><div class="usage-summary">Some prices are unavailable.</div></Show>
              <Key each={statsTokenLines(data().totals, data().tools)} by="label">{(line) => <SheetRow label={line().label} value={line().value} />}</Key>
              <Show when={generation()}>{(speed) => (
                <div class="usage-detail-group">
                  <Show when={speed().rows.length} fallback={<SheetRow label="Token speed" value="not measured" />}>
                    <div class="sheet-section">Token speed</div>
                    <Key each={speed().rows} by="label">{(line) => <SheetRow label={line().label} value={line().value} />}</Key>
                    <Index each={speed().coverageLines}>{(line) => <div class="usage-summary">{line()}</div>}</Index>
                    <div class="usage-summary">{speed().basisLine}</div>
                  </Show>
                </div>
              )}</Show>
              <Show when={ownRequests()}>{(own) => (
                <div class="usage-detail-group">
                  <div class="sheet-section">{own().heading}</div>
                  <Key each={own().rows} by="purpose">{(line) => <SheetRow label={line().label} value={line().value} />}</Key>
                </div>
              )}</Show>
              <details class="usage-details"><summary class="sheet-row sheet-row-button"><span class="sheet-row-main sheet-row-label">Models</span><span class="sheet-row-value">{data().models.length}</span></summary>
                {/* A list's own fallback is made again by each reading that is still empty. */}
                <Show when={data().models.length === 0}><div class="usage-summary">No models recorded</div></Show>
                <Key each={data().models} by="model">{(model) => (
                  <div class="usage-detail-group">
                    <div class="sheet-section">{model().model}</div>
                    <Key each={statsTokenLines(model())} by="label">{(line) => <SheetRow label={line().label} value={line().value} />}</Key>
                    <SheetRow label={MONEY_SPENT.label} value={usageAmounts(model()).spent} />
                    <SheetRow label={SUBSCRIPTION_VALUE.label} value={usageAmounts(model()).value} />
                    <Show when={model().priceUnavailable}><div class="usage-summary">Price unavailable</div></Show>
                  </div>
                )}</Key>
              </details>
              <details class="usage-details"><summary class="sheet-row sheet-row-button"><span class="sheet-row-main sheet-row-label">Tools</span><span class="sheet-row-value">{data().tools.length}</span></summary>
                <Show when={data().tools.length === 0}><div class="usage-summary">No tools recorded</div></Show>
                <Key each={data().tools} by="name">{(tool) => (
                  <div class="usage-detail-group">
                    <div class="sheet-section">{tool().name}</div>
                    <SheetRow label="Calls" value={tool().calls.toLocaleString()} />
                    <SheetRow label="Failed" value={tool().errors.toLocaleString()} />
                    <Show when={tool().blocked + tool().cancelled + tool().interrupted + tool().stopped > 0}>
                      <SheetRow label="Other outcomes" detail={`${tool().blocked.toLocaleString()} blocked · ${tool().cancelled.toLocaleString()} cancelled · ${tool().interrupted.toLocaleString()} interrupted · ${tool().stopped.toLocaleString()} stopped`} />
                    </Show>
                  </div>
                )}</Key>
              </details>
            </>
          )}
        </Show>
      </Show>
      <SheetRow label="All usage" onClick={() => client.openSurface(USAGE_SPEND_SURFACE)} />
    </Sheet>
  )
}
