import { createEffect, createMemo, createSignal, on, onCleanup, Show, Index, type JSX } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import { IDLE, isReading, standsIn, type Held } from "../../../../src/protocol/runtime/reading.js"
import { statsCosts, statsOverview, statsTokenLines, usageAmounts, generationSpeedLines, ownRequestLines, type UsageStatsReading, USAGE_SPEND_SURFACE, USAGE_STATS_COMMAND_NAME } from "../../../../src/protocol/modules/subscription-usage.js"
import { createReading } from "../../client/reading/create-reading.js"
import { sessionNoun, summaryOf } from "../../client/session/view-state.js"
import { useClient } from "../../app/client-context.js"
import { ReadingView, Sheet, SheetEmpty, SheetRow } from "../../app/sheets/sheet.js"
import { MONEY_SPENT, SUBSCRIPTION_VALUE, SUBSCRIPTION_VALUE_NOTE } from "../../../../src/protocol/session/budget-protocol-types.js"

const POLL_MS = 5_000
/** Stands in the place of a reading that is not here yet. */
const BUSY = "…"

/** Session accounting is read only while this sheet is mounted. */
export function StatsSheet() {
  const client = useClient()
  const sessionId = createMemo(() => client.state().sessionId)
  const stats = createReading<UsageStatsReading>(client.connection, () => {
    const id = sessionId()
    return id === undefined ? undefined : { key: id, read: () => client.connection.query({ type: "usage.stats", sessionId: id }) }
  })
  // The sheet reads again on its own every few seconds, in silence: until a poll answers, what the last read said stays,
  // also why it failed. A read that the person asked for shows.
  const [polled, setPolled] = createSignal<string>()
  const reading = () => isReading(stats.held())
  const held = createMemo<Held<UsageStatsReading>>((last) => reading() && polled() !== undefined && polled() === sessionId() ? last : stats.held(), IDLE)
  createEffect(on(sessionId, (id) => {
    if (id === undefined) return
    const poll = async () => {
      if (reading()) return
      setPolled(id)
      await stats.refresh()
      setPolled((now) => now === id ? undefined : now)
    }
    const timer = setInterval(() => { void poll() }, POLL_MS)
    // The silence is about the reading that the poll left on screen. On a return to this session, that is another's.
    onCleanup(() => { clearInterval(timer); setPolled(undefined) })
  }))
  const retry = () => { setPolled(undefined); if (!reading()) void stats.refresh() }

  // Another session's reading holds the rows and their height, and never shows (PI-INTERACTION-126).
  const busy = () => standsIn(held())
  /** Text of the reading. While busy it is no content of the page: the stylesheet lays it out unseen, so its lines keep their height. */
  const Said = (props: { readonly text: string }) => <Show when={busy()} fallback={props.text}><span class="usage-held" data-held={props.text}><span>{BUSY}</span></span></Show>
  const Line = (props: { readonly label: JSX.Element; readonly value: string }) => <SheetRow label={props.label} value={<Said text={props.value} />} valueBusy={busy()} />

  const overview = createMemo(() => {
    const shown = held()
    if (shown.kind !== "ready") return undefined
    const { value, scope } = shown
    const agent = value.loading ? undefined : value.agent ?? (sessionNoun(summaryOf(client.state(), scope)?.kind) !== "session")
    return { ...statsOverview(value), costs: statsCosts(value, agent) }
  })
  const details = () => overview()?.details
  const generation = createMemo(() => { const data = details(); return data && generationSpeedLines(data.generation) })
  const ownRequests = createMemo(() => { const data = details(); return data && ownRequestLines(data) })
  return (
    <Sheet fill title={USAGE_STATS_COMMAND_NAME} onClose={client.closeSheet}>
      <ReadingView of={held()} what="the stats" idle={<SheetEmpty>No active session. Select a session to see its stats.</SheetEmpty>} onRetry={retry}>{() => (
        <>
          <Show when={overview()?.costs}>{cost => <>
            <div class="usage-summary">{cost().scope}</div>
            <Show when={cost().updating}><div class="usage-summary">Updating totals…</div></Show>
            <div class="usage-costs" aria-busy={busy() || undefined}>
              <div class="usage-columns usage-columns-head"><span /><span>{MONEY_SPENT.label}</span><span>{SUBSCRIPTION_VALUE.label}</span></div>
              <Key each={cost().rows} by="label">{row =>
                <div class="usage-columns">
                  <span classList={{ "usage-total-only": cost().rows.length === 1 }}>{row().label}</span>
                  <span><span class="usage-inline-label">{MONEY_SPENT.label}</span><Said text={row().spent} /></span>
                  <span><span class="usage-inline-label">{SUBSCRIPTION_VALUE.label}</span><Said text={row().value} /></span>
                </div>
              }</Key>
            </div>
            <div class="usage-summary">{SUBSCRIPTION_VALUE_NOTE}</div>
          </>}</Show>
          <Show when={details()?.partial}><div class="usage-summary"><Said text="Some usage is missing." /></div></Show>
          <Show when={overview()?.priceUnavailable}><div class="usage-summary"><Said text="Some prices are unavailable." /></div></Show>
          <Show when={overview()?.pending}>{line => <div class="usage-summary"><Said text={line()} /></div>}</Show>
          <Show when={details()}>{data => <Key each={statsTokenLines(data().totals, data().tools)} by="label">{(line) => <Line label={line().label} value={line().value} />}</Key>}</Show>
          <Show when={generation()}>{(speed) => (
            <div class="usage-detail-group">
              <Show when={speed().rows.length} fallback={<Line label="Token speed" value="not measured" />}>
                <div class="sheet-section">Token speed</div>
                <Key each={speed().rows} by="label">{(line) => <Line label={<Said text={line().label} />} value={line().value} />}</Key>
                <Index each={speed().coverageLines}>{(line) => <div class="usage-summary"><Said text={line()} /></div>}</Index>
                <div class="usage-summary">{speed().basisLine}</div>
              </Show>
            </div>
          )}</Show>
          <Show when={ownRequests()}>{(sent) => (
            <div class="usage-detail-group">
              <div class="sheet-section">{sent().heading}</div>
              <Key each={sent().rows} by="purpose">{(line) => <Line label={line().label} value={line().value} />}</Key>
            </div>
          )}</Show>
          <Show when={details()}>{data => <>
            <details class="usage-details"><summary class="sheet-row sheet-row-button"><span class="sheet-row-main sheet-row-label">Models</span><span class="sheet-row-value"><Said text={String(data().models.length)} /></span></summary>
              {/* A list's own fallback is made again by each reading that is still empty. */}
              <Show when={data().models.length === 0}><div class="usage-summary"><Said text="No models recorded" /></div></Show>
              <Key each={data().models} by="model">{(model) => (
                <div class="usage-detail-group">
                  <div class="sheet-section"><Said text={model().model} /></div>
                  <Key each={statsTokenLines(model())} by="label">{(line) => <Line label={line().label} value={line().value} />}</Key>
                  <Line label={MONEY_SPENT.label} value={usageAmounts(model()).spent} />
                  <Line label={SUBSCRIPTION_VALUE.label} value={usageAmounts(model()).value} />
                  <Show when={model().priceUnavailable}><div class="usage-summary"><Said text="Price unavailable" /></div></Show>
                </div>
              )}</Key>
            </details>
            <details class="usage-details"><summary class="sheet-row sheet-row-button"><span class="sheet-row-main sheet-row-label">Tools</span><span class="sheet-row-value"><Said text={String(data().tools.length)} /></span></summary>
              <Show when={data().tools.length === 0}><div class="usage-summary"><Said text="No tools recorded" /></div></Show>
              <Key each={data().tools} by="name">{(tool) => (
                <div class="usage-detail-group">
                  <div class="sheet-section"><Said text={tool().name} /></div>
                  <Line label="Calls" value={tool().calls.toLocaleString()} />
                  <Line label="Failed" value={tool().errors.toLocaleString()} />
                  <Show when={tool().blocked + tool().cancelled + tool().interrupted + tool().stopped > 0}>
                    <SheetRow label="Other outcomes" detail={<Said text={`${tool().blocked.toLocaleString()} blocked · ${tool().cancelled.toLocaleString()} cancelled · ${tool().interrupted.toLocaleString()} interrupted · ${tool().stopped.toLocaleString()} stopped`} />} />
                  </Show>
                </div>
              )}</Key>
            </details>
          </>}</Show>
        </>
      )}</ReadingView>
      <SheetRow label="All usage" onClick={() => client.openSurface(USAGE_SPEND_SURFACE)} />
    </Sheet>
  )
}
