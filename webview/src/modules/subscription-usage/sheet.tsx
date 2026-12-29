import { currentOf } from "../../../../src/protocol/client/reading.js"
import "./sheet.css"
import { createMemo, createResource, createSignal, For, Index, onCleanup, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import { explainedByConnection } from "../../../../src/protocol/client/runtime/connection-failures.js"
import { readRetainedQuery, type QueryReading } from "../../../../src/protocol/client/modules/retained-query.js"
import { INCOMPLETE_USAGE, PAY_PER_USE, activityLines, shortDate, spendDetail, spendRows, windowActivity, USAGE_HISTORY_RANGES, accountLogins, spendAmounts, type UsageAccountSource, type UsageAccountsResult, type UsageHistoryRange, type UsageHistoryResult, type UsageMutationResult, type UsageReadFailure, type UsageSpendResult, historySeries, spendSeries, type HistorySeries, USAGE_COMMAND_NAME, usageStatusLine } from "../../../../src/protocol/modules/subscription-usage.js"
import { actionKey } from "../../client/action-key.js"
import { describeFailure } from "../../client/format/failure-message.js"

import { accountStatus, accountSubtitle, detailMetricCount, detailWindowCount, metricBars, prepaidBalanceLines, providerNotice, type MetricBar, type UsageLine } from "./usage-format.js"
import { MONEY_SPENT, SUBSCRIPTION_VALUE } from "../../../../src/protocol/session/budget-protocol-types.js"
import { useClient } from "../../app/client-context.js"
import { SheetSegment } from "../../app/sheets/controls.js"
import { Sheet, SheetEmpty, SheetLoading, SheetRow } from "../../app/sheets/sheet.js"

/** What is left on each subscription, what has been spent, and how usage has
 *  moved, laid out the way the terminal's usage modal is: three views in one
 *  frame, one reading per account, and the open account's allowance, banked
 *  reset, and Flywheel activity beneath it. Opening the sheet starts refreshes
 *  for stale provider readings; the list paints from the last reading and
 *  repaints as new ones land. A banked reset the provider offers is applied
 *  from here, on the exact reviewed authority revision, so a stale review
 *  cannot consume another entitlement (PI-MODEL-006). */

const SCOPE = { kind: "defaults" } as const
type View = "accounts" | "spend" | "history"
const VIEWS: readonly { readonly value: View; readonly label: string }[] = [{ value: "accounts", label: "Accounts" }, { value: "spend", label: "Spend" }, { value: "history", label: "History" }]
const RANGES = USAGE_HISTORY_RANGES.map((range) => ({ value: range, label: range }))

type UsageReading<T> = QueryReading<T, UsageReadFailure>
/** Why a usage read or check did not land. A failure the connection explains
 *  is only a delay: the connection's own notice speaks for it. */
function readFailure(cause: unknown): UsageReadFailure {
  return explainedByConnection(cause) ? { kind: "delayed" } : { kind: "failed", cause: describeFailure(cause) }
}

export function UsageSheet(props: { readonly initialView?: "accounts" | "spend" | "history" }) {
  const client = useClient()
  const auth = () => currentOf(client.state().authStatus)?.value.auth
  const [view, setView] = createSignal<View>(props.initialView ?? "accounts")
  const [generation, setGeneration] = createSignal(0)
  const reread = () => setGeneration((count) => count + 1)
  const [openId, setOpenId] = createSignal<string | undefined>()
  const [showDetail, setShowDetail] = createSignal(false)
  // Choosing the range already chosen reads it again: after a failed read the
  // segment names the range on screen, and the chosen one is a choice again.
  const [spendRange, setSpendRange] = createSignal<UsageHistoryRange>("Month", { equals: false })
  const [historyRange, setHistoryRange] = createSignal<UsageHistoryRange>("24h", { equals: false })
  const [historySourceId, setHistorySourceId] = createSignal<string | undefined>()

  // A failed read keeps the last reading on screen, of any range, beside why it failed.
  const [usage] = createResource(() => view() === "accounts" ? generation() : undefined, (_, { value }): Promise<UsageReading<UsageAccountsResult>> => readRetainedQuery(SCOPE.kind, () => client.connection.query({ type: "usage.accounts", scope: SCOPE }), value, readFailure))
  const [spend] = createResource(() => (view() === "spend" ? { range: spendRange(), generation: generation() } : undefined), (key, { value }): Promise<UsageReading<UsageSpendResult>> => readRetainedQuery(SCOPE.kind, () => client.connection.query({ type: "usage.spend", scope: SCOPE, range: key.range }), value, readFailure))
  const [history] = createResource(() => (view() === "history" ? { range: historyRange(), generation: generation() } : undefined), (key, { value }): Promise<UsageReading<UsageHistoryResult>> => readRetainedQuery(SCOPE.kind, () => client.connection.query({ type: "usage.history", scope: SCOPE, range: key.range }), value, readFailure))
  const accounts = () => usage.latest?.value
  const spendResult = () => spend.latest?.value
  const historyResult = () => history.latest?.value
  // A range segment names the range of the reading on screen once its read settles, so a reading kept through a failed
  // read of another range never reads as that range. While the shown range is not the chosen one, the segment is not
  // settled, so a tap on the shown range reads it again.
  const spendShown = () => (spend.loading ? spendRange() : spendResult()?.range ?? spendRange())
  const historyShown = () => (history.loading ? historyRange() : historyResult()?.range ?? historyRange())

  const failed = (verb: string) => (cause: unknown) => client.report("warning", `Flywheel could not ${verb}: ${describeFailure(cause)}`)

  // A provider check the person started, by opening the sheet or with Refresh, reads as a refresh of the reading on
  // screen: the status says it refreshes while the check runs, and a check that fails or that the runtime refuses keeps
  // the reading beside why. Refresh shows that it works from the tap until the runtime answers.
  const checkKey = actionKey("subscription-usage.refresh")
  const [checkFailure, setCheckFailure] = createSignal<UsageReadFailure>()
  const check = (dispatch: () => Promise<UsageMutationResult>) => {
    setCheckFailure(undefined)
    void client.actions.run(checkKey, async () => {
      const answer = await dispatch()
      if (!answer.ok) throw new Error(answer.error)
      reread()
    }, (cause) => setCheckFailure(readFailure(cause)))
  }
  const refresh = () => check(() => client.connection.dispatch({ type: "usage.refresh", scope: SCOPE }))
  // Each lane opens the sheet's check and reads again, the first lane among them, so a reading that a lost connection
  // delayed lands once the connection is back, with no tap.
  onCleanup(client.connection.onLane(() => check(() => client.connection.dispatch({ type: "usage.open", scope: SCOPE }))))
  const resetKey = (source: UsageAccountSource) => actionKey("subscription-usage.reset", source.sourceId)

  // Only the ledger revision is polled. Opening the sheet and Refresh own provider checks.
  const activeRead = () => view() === "accounts" ? usage : view() === "spend" ? spend : history
  let checking = false
  let closed = false
  const checkRecorded = async () => {
    const read = activeRead()
    const current = read.latest?.value
    if (!current || checking || read.loading || client.actions.working(checkKey)) return
    checking = true
    try {
      const next = await client.connection.query({ type: "usage.metadata", scope: SCOPE })
      if (closed || activeRead().latest?.value !== current || read.loading) return
      if (checkFailure()?.kind === "delayed") setCheckFailure(undefined)
      if (next.profileId !== current.profileId || next.authorityIncarnation !== current.authorityIncarnation || next.generation !== current.generation || next.revision !== current.revision) reread()
    } catch {
      if (!closed && activeRead().latest?.value === current && !checkFailure()) setCheckFailure({ kind: "delayed" })
    } finally { checking = false }
  }
  const timer = setInterval(() => { void checkRecorded() }, 5_000)
  onCleanup(() => { closed = true; clearInterval(timer) })

  // The status beside the view switch, as the terminal's tab row says it.
  // One line that changes in place, so the sheet never grows a row for it.
  const status = () => {
    const read = activeRead()
    return usageStatusLine({ loading: client.actions.working(checkKey) || read.loading, asOf: read.latest?.value?.asOf, failure: read.latest?.error ?? checkFailure(), waiting: "Reading…", ellipsis: "…" })
  }
  const unreadable = () => status().detail

  const sources = () => accounts()?.sources ?? []
  const logins = createMemo(() => accountLogins(sources()))
  const now = () => accounts()?.asOf ?? Date.now()
  // Every account starts closed, so the list reads as a list of readings; a
  // tap opens one and a second tap on it closes it, one open at a time.
  const openSource = () => sources().find((source) => source.sourceId === openId())
  const toggle = (sourceId: string) => setOpenId((current) => (current === sourceId ? undefined : sourceId))

  const redeem = async (current: NonNullable<ReturnType<typeof accounts>>, source: UsageAccountSource) => {
    const result = await client.connection.dispatch({ type: "usage.apply_reset", scope: SCOPE, sourceId: source.sourceId, authorityIncarnation: current.authorityIncarnation, revision: current.revision, redeemRequestId: crypto.randomUUID() })
    const messages = {
      reset: "The provider reset the limit.",
      nothingToReset: "The provider had nothing to reset.",
      noCredit: "No banked reset is available.",
      alreadyRedeemed: "That reset was already used.",
      uncertain: "The provider did not confirm the reset. Refresh to see the outcome.",
      stale: "Usage changed since this was read. Refresh and try again.",
    } as const
    client.report(result.kind === "reset" ? "info" : "warning", messages[result.kind])
    reread()
  }

  const applyReset = (source: UsageAccountSource) => {
    const current = accounts()
    if (!current || source.kind !== "subscription" || !source.bankedResets) return
    const credit = source.bankedResets.credits[0]
    const run = async () => {
      const confirmed = await client.confirm({
        title: credit?.title ?? "Apply a banked reset?",
        detail: [credit?.description, credit?.expiresAtMs ? `Expires ${new Date(credit.expiresAtMs).toLocaleString()}.` : undefined, "The provider decides at redemption whether a limit resets."].filter(Boolean).join(" "),
        confirmLabel: "Apply reset",
      })
      if (!confirmed) return
      await client.actions.run(resetKey(source), () => redeem(current, source), failed("apply the reset"))
    }
    void run().catch(failed("apply the reset"))
  }

  const historySources = () => historyResult()?.sources ?? []
  const historySource = () => historySources().find((source) => source.sourceId === historySourceId()) ?? historySources()[0]

  return (
    <Sheet fill title={USAGE_COMMAND_NAME} onClose={client.closeSheet} tools={<button class="ghost-text" aria-busy={client.actions.working(checkKey) || undefined} onClick={refresh}>Refresh</button>}>
      <div class="usage-bar usage-head">
        <SheetSegment value={view()} options={VIEWS} label="Usage view" onChange={setView} />
        <span class="usage-status" classList={{ warn: status().tone === "warning" }} aria-live="polite">{status().text}</span>
      </div>

      <Show when={view() === "accounts"}>
        <Show when={accounts()} fallback={<Show when={unreadable()} fallback={<SheetLoading />}>{(detail) => <SheetEmpty>{detail()}</SheetEmpty>}</Show>}>
          <Show when={sources().length > 0} fallback={<SheetEmpty>No connected account reports usage.</SheetEmpty>}>
            <Key each={sources()} by="sourceId">
              {(source) => {
                const open = () => openSource()?.sourceId === source().sourceId
                const reading = () => accountStatus(source())
                return (
                  <div class="usage-account" classList={{ open: open() }}>
                    <SheetRow label={source().label} detail={accountSubtitle(source(), auth(), logins().has(source().sourceId))} value={<span classList={{ [`tone-${reading().tone ?? "plain"}`]: true }}>{reading().text}</span>} onClick={() => toggle(source().sourceId)} />
                    <Show when={open()}>
                      <AccountDetail source={source()} now={now()} showDetail={showDetail()} onToggleDetail={() => setShowDetail((current) => !current)} applyingReset={client.actions.working(resetKey(source()))} onApplyReset={() => applyReset(source())} />
                    </Show>
                  </div>
                )
              }}
            </Key>
          </Show>
        </Show>
      </Show>

      <Show when={view() === "spend"}>
        <div class="usage-bar"><SheetSegment value={spendShown()} working={spendShown() !== spendRange()} options={RANGES} label="Spend range" onChange={setSpendRange} /></div>
        <Show when={spendResult()} fallback={<Show when={unreadable()}>{(detail) => <SheetEmpty>{detail()}</SheetEmpty>}</Show>}>
          {(result) => <SpendTable result={result()} />}
        </Show>
      </Show>

      <Show when={view() === "history"}>
        <div class="usage-bar"><SheetSegment value={historyShown()} working={historyShown() !== historyRange()} options={RANGES} label="History range" onChange={setHistoryRange} /></div>
        <Show when={historyResult()} fallback={<Show when={unreadable()}>{(detail) => <SheetEmpty>{detail()}</SheetEmpty>}</Show>}>
          <Show when={historyResult()?.authorityIncarnation !== "unavailable"} fallback={<SheetEmpty>Usage ledger unavailable</SheetEmpty>}>
          <Show when={historySources().length > 0} fallback={<SheetEmpty>No provider readings in this range.</SheetEmpty>}>
            <div class="usage-bar usage-sources"><SheetSegment value={historySource()?.sourceId ?? ""} options={historySources().map((source) => ({ value: source.sourceId, label: source.label }))} label="History source" onChange={setHistorySourceId} /></div>
            <Show when={historySource()?.identity}>{login => <div class="usage-summary">{login()}</div>}</Show>
            <Show when={historySource()}>
              {(source) => {
                const range = () => ({ startMs: historyResult()?.startMs ?? 0, endMs: historyResult()?.endMs ?? now() })
                const series = () => [...historySeries(source(), showDetail()), ...spendSeries(source(), range().startMs)]
                return (
                  <>
                    <div class="sheet-section">{source().kind === "metered" ? "Spend over time" : `Use over time · ${source().count} reading${source().count === 1 ? "" : "s"}`}</div>
                    <Show when={series().length > 0} fallback={<div class="usage-summary">{source().kind === "metered" ? "No spend in this range." : "No readings in this range."}</div>}>
                      <div class="usage-charts"><Key each={series()} by="metricKey">{(line) => <HistoryChart series={line()} startMs={range().startMs} endMs={range().endMs} />}</Key></div>
                    </Show>
                    <Show when={detailWindowCount(source().latest) > 0}>
                      <button class="ghost-text usage-toggle" onClick={() => setShowDetail((current) => !current)}>{showDetail() ? "Hide detail windows" : "Show detail windows"}</button>
                    </Show>
                  </>
                )
              }}
            </Show>
          </Show>
          </Show>
        </Show>
      </Show>
    </Sheet>
  )
}

/** Native disclosures keep their open state across readings of the same account or model. */
function SpendTable(props: { result: UsageSpendResult }) {
  return <Show when={props.result.authorityIncarnation !== "unavailable"} fallback={<SheetEmpty>Usage ledger unavailable</SheetEmpty>}>
    <div class="usage-spend">
      <div class="usage-columns usage-columns-head"><span /><span>{MONEY_SPENT.label}</span><span>{SUBSCRIPTION_VALUE.label}</span><span>Tokens</span></div>
      <Key each={spendRows(props.result)} by="key">{row => {
        const amounts = createMemo(() => spendAmounts(row()))
        return <details class="usage-spend-row" classList={{ "usage-model": row().model !== undefined }}>
          <summary class="usage-columns">
            <span>{row().label}<Show when={row().identity}>{login => <span class="usage-login">{login()}</span>}</Show>
              <Show when={row().summary.priceUnavailable}><span class="usage-price-note">Price unavailable</span></Show>
            </span>
            <span class="usage-wide">{amounts().spent}</span>
            <span class="usage-wide">{amounts().value}</span>
            <span class="usage-wide">{amounts().tokens}</span>
            <span class="usage-compact">{amounts().primary}</span>
            <span class="usage-compact usage-secondary">{amounts().secondary}</span>
          </summary>
          <div class="usage-summary">{spendDetail(row().summary)}</div>
        </details>
      }}</Key>
    </div>
    <Show when={props.result.incomplete}><div class="usage-summary tone-warn">{INCOMPLETE_USAGE}</div></Show>
    <Show when={!props.result.sources.length}><div class="usage-summary">No spend recorded</div></Show>
  </Show>
}
/** The open account: its provider allowance as one bar per window, the banked
 *  reset with the action to apply it, and what Flywheel did in the window. */
function AccountDetail(props: { readonly source: UsageAccountSource; readonly now: number; readonly showDetail: boolean; readonly onToggleDetail: () => void; readonly applyingReset: boolean; readonly onApplyReset: () => void }) {
  const bars = () => metricBars(props.source, props.now, props.showDetail)
  const notice = () => providerNotice(props.source)
  const detail = () => detailMetricCount(props.source)
  const resets = () => (props.source.kind === "subscription" && props.source.bankedResets !== undefined && props.source.bankedResets.availableCount > 0 ? props.source.bankedResets : undefined)
  const expiry = (value: number | null | undefined) => (value === null ? "does not expire" : value === undefined ? "expiry unknown" : `expires ${new Date(value).toLocaleDateString(undefined, { dateStyle: "long" })}`)
  const resetText = (credit: NonNullable<Extract<UsageAccountSource, { kind: "subscription" }>["bankedResets"]>["credits"][number]) => `${credit.title ?? "Full reset"} ${expiry(credit.expiresAtMs)}`
  return (
    <div class="usage-detail">
      <Show when={props.source.kind === "subscription"}>
        <Show when={notice()}>{(line) => <LineRow line={line()} />}</Show>
        <Show when={bars().length > 0} fallback={<Show when={!notice()}><div class="usage-summary">Limit unavailable</div></Show>}>
          <div class="usage-metrics"><Key each={bars()} by="metricKey">{(bar) => <MetricLine bar={bar()} activity={windowActivity(props.source, bar().metricKey)} />}</Key></div>
        </Show>
        <Show when={detail() > 0}>
          <button class="ghost-text usage-toggle" onClick={props.onToggleDetail}>{props.showDetail ? "Hide detail windows" : `Show ${detail()} detail window${detail() === 1 ? "" : "s"}`}</button>
        </Show>
      </Show>
      <Show when={props.source.kind === "metered" && props.source.observation !== undefined}>
        <div class="sheet-section">Prepaid balance</div>
        <Show when={notice()}>{(line) => <LineRow line={line()} />}</Show>
        <Show when={!notice() && prepaidBalanceLines(props.source).length === 0}><div class="usage-summary">{PAY_PER_USE}</div></Show>
        <Index each={prepaidBalanceLines(props.source)}>{(line) => <LineRow line={line()} />}</Index>
      </Show>
      <Show when={resets()}>
        {(credit) => (
          <>
            <div class="sheet-section">Banked reset</div>
            <div class="usage-reset">
              <Show when={credit().credits[0]} fallback={<span class="usage-reset-text">{credit().availableCount} available · details unavailable</span>}>{(first) => <>
                <Show when={credit().credits.length > 1} fallback={<span class="usage-reset-text">{resetText(first())}</span>}>
                  <ul class="usage-reset-list"><Index each={credit().credits}>{(item) => <li>{resetText(item())}</li>}</Index></ul>
                </Show>
              </>}</Show>
              <button class="primary" aria-busy={props.applyingReset || undefined} onClick={props.onApplyReset}>Apply reset</button>
            </div>
          </>
        )}
      </Show>
      <Key each={activityLines(props.source)} by="label">{(line) => <LineRow line={line()} />}</Key>
    </div>
  )
}

/** The chart's drawing box. The SVG stretches to the sheet's width and keeps
 *  this height, so the path is drawn in these units and scaled. */
const CHART_W = 320
const CHART_H = 56
/** Reset marks are drawn only while they can be told apart. A window that
 *  resets every few hours shows its resets as the line's own drops, and the
 *  count under the chart says how many there were. */
const MAX_RESET_MARKS = 8

/** One window's use over the range: the line rises as the window fills and
 *  drops where the provider reset it, which the marks name. Percent used on
 *  the vertical, the range on the horizontal, and the two readings a person
 *  asks history for beneath: where it is now and how close it came to full. */
function HistoryChart(props: { readonly series: HistorySeries; readonly startMs: number; readonly endMs: number }) {
  const span = () => Math.max(1, props.endMs - props.startMs)
  const x = (atMs: number) => ((Math.min(props.endMs, Math.max(props.startMs, atMs)) - props.startMs) / span()) * CHART_W
  const y = (fraction: number) => CHART_H - fraction * (CHART_H - 2) - 1
  const line = () => props.series.points.map((point, index) => `${index === 0 ? "M" : "L"}${x(point.atMs).toFixed(1)},${y(point.fraction).toFixed(1)}`).join(" ")
  const area = () => {
    const points = props.series.points
    const first = points[0]
    const last = points[points.length - 1]
    return first === undefined || last === undefined ? "" : `${line()} L${x(last.atMs).toFixed(1)},${CHART_H} L${x(first.atMs).toFixed(1)},${CHART_H} Z`
  }
  const readings = () => [props.series.latest, props.series.peak].filter((part): part is string => part !== undefined).join(" · ")
  return (
    <div class="usage-chart" classList={{ [`tone-${props.series.tone ?? "plain"}`]: true }}>
      <span class="usage-metric-head">
        <span class="usage-metric-label">{props.series.label}</span>
        <span class="usage-metric-reading" classList={{ [`tone-${props.series.tone ?? "plain"}`]: true }}>{readings()}</span>
      </span>
      <svg class="usage-chart-plot" viewBox={`0 0 ${CHART_W} ${CHART_H}`} preserveAspectRatio="none" role="img" aria-label={`${props.series.label}: ${props.series.points.length} readings, ${readings()}`}>
        <line class="usage-chart-grid" x1="0" y1={y(0.5)} x2={CHART_W} y2={y(0.5)} />
        <line class="usage-chart-grid" x1="0" y1={y(1)} x2={CHART_W} y2={y(1)} />
        <Show when={props.series.resets.length <= MAX_RESET_MARKS}><For each={props.series.resets}>{(atMs) => <line class="usage-chart-reset" x1={x(atMs)} y1="0" x2={x(atMs)} y2={CHART_H} />}</For></Show>
        {/* A lone reading is a short level mark rather than a dot: the plot
            stretches to the sheet's width, and a circle would stretch with it. */}
        <Show when={props.series.points.length > 1} fallback={<For each={props.series.points}>{(point) => <line class="usage-chart-mark" x1={x(point.atMs) - 4} y1={y(point.fraction)} x2={x(point.atMs) + 4} y2={y(point.fraction)} />}</For>}>
          <path class="usage-chart-area" d={area()} />
          <path class="usage-chart-line" d={line()} />
        </Show>
      </svg>
      <span class="usage-chart-axis"><span>{shortDate(props.startMs)}</span><span>{props.series.resets.length > 0 ? `${props.series.resets.length} reset${props.series.resets.length === 1 ? "" : "s"}` : ""}</span><span>{shortDate(props.endMs)}</span></span>
    </div>
  )
}

function LineRow(props: { readonly line: UsageLine }) {
  return <SheetRow label={props.line.label} value={props.line.value} detail={props.line.detail} tone={props.line.tone} />
}

/** One window: its name and reading on a line, the bar beneath, then when it resets. */
function MetricLine(props: { readonly bar: MetricBar; readonly activity: string | undefined }) {
  const percent = () => (props.bar.fraction ?? 0) * 100
  return (
    <div class="usage-metric">
      <span class="usage-metric-head">
        <span class="usage-metric-label">{props.bar.label}</span>
        <span class="usage-metric-reading" classList={{ [`tone-${props.bar.tone ?? "plain"}`]: true }}>{props.bar.reading}</span>
      </span>
      <Show when={props.bar.fraction !== undefined}>
        <span class="sheet-bar" classList={{ warn: props.bar.tone === "warn", hot: props.bar.tone === "error" }} role="progressbar" aria-valuenow={percent()} aria-valuemin={0} aria-valuemax={100} aria-label={`${props.bar.label} used`}>
          <span class="sheet-bar-fill" style={{ width: `${percent()}%` }} />
        </span>
      </Show>
      <Show when={props.bar.note}>{(note) => <span class="usage-metric-note">{note()}</span>}</Show>
      <Show when={props.activity}>{line => <span class="usage-metric-note">{line()}</span>}</Show>
    </div>
  )
}
