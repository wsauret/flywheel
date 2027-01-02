import { currentOf, firstReadWords, newerOf, shownOf, type Held } from "../../../../src/protocol/runtime/reading.js"
import "./sheet.css"
import { batch, createMemo, createSignal, For, Index, onCleanup, Show, type Accessor, type JSX } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { RuntimeAuthView } from "../../../../src/protocol/auth/auth-status-protocol-types.js"
import { explainedByConnection } from "../../../../src/protocol/client/runtime/connection-failures.js"
import { createReading, type HeldReading } from "../../client/reading/create-reading.js"
import { INCOMPLETE_USAGE, activityLines, shortDate, spendDetail, spendRows, windowActivity, USAGE_HISTORY_RANGES, accountLogins, spendAmounts, type UsageAccountSource, type UsageAccountsResult, type UsageHistoryRange, type UsageHistoryResult, type UsageMutationResult, type UsageReadFailure, type UsageSpendResult, USAGE_COMMAND_NAME, createUsageLedgerWatch, usageAuthOf, usageHeldFrom, usageResetWaits, usageStatusLine } from "../../../../src/protocol/modules/subscription-usage.js"
import { PAY_PER_USE, historySeries, spendSeries, type HistorySeries } from "../../../../src/protocol/modules/subscription-usage/windows.js"
import { actionKey } from "../../client/action-key.js"
import { describeFailure } from "../../client/format/failure-message.js"

import { accountStatus, accountSubtitle, detailMetricCount, detailWindowCount, metricBars, prepaidBalanceLines, providerNotice, type MetricBar, type UsageLine } from "./usage-format.js"
import { MONEY_SPENT, SUBSCRIPTION_VALUE } from "../../../../src/protocol/session/budget-protocol-types.js"
import { useClient } from "../../app/client-context.js"
import { SheetSegment } from "../../app/sheets/controls.js"
import { ReadingView, Sheet, SheetEmpty, SheetRow } from "../../app/sheets/sheet.js"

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

/** Why a usage read or check did not land. A failure the connection explains
 *  is only a delay: the connection's own notice speaks for it. */
function readFailure(cause: unknown): UsageReadFailure {
  return explainedByConnection(cause) ? { kind: "delayed" } : { kind: "failed", cause: describeFailure(cause) }
}

export function UsageSheet(props: { readonly initialView?: "accounts" | "spend" | "history" }) {
  const client = useClient()
  const [view, setView] = createSignal<View>(props.initialView ?? "accounts")
  const [generation, setGeneration] = createSignal(0)
  const reread = () => setGeneration((count) => count + 1)
  const [openId, setOpenId] = createSignal<string | undefined>()
  const [showDetail, setShowDetail] = createSignal(false)
  const [spendRange, setSpendRange] = createSignal<UsageHistoryRange>("Month")
  const [historyRange, setHistoryRange] = createSignal<UsageHistoryRange>("24h")
  const [historySourceId, setHistorySourceId] = createSignal<string | undefined>()

  // Each view reads when it opens and again on each return. The range is a period of the one scope, so a failed read
  // keeps the last reading on screen, of any range.
  const opened = createMemo<ReadonlySet<View>>((views) => views.has(view()) ? views : new Set([...views, view()]), new Set())
  // Every request asks for the default profile, and only the answers name it. An answer that names another one than the
  // answer before it starts a new scope, so the usage of the profile that was left stands in and takes no action. The
  // first answer names the profile of the scope that asked, so it reads nothing again.
  const [scope, setScope] = createSignal(0)
  let profileId: string | undefined
  const answeredFor = (next: string) => {
    if (profileId !== undefined && profileId !== next) setScope((count) => count + 1)
    profileId = next
  }
  const wanted = <Value extends { readonly profileId: string }>(name: View, revision: () => string, query: () => Promise<Value>) => () => {
    const asked = scope()
    const read = async () => {
      const answer = await query()
      // A read of a scope that was left can name its old profile.
      if (asked === scope()) answeredFor(answer.profileId)
      return answer
    }
    return opened().has(name) ? { key: String(asked), revision: revision(), read: view() === name ? read : undefined } : undefined
  }
  const readings = {
    accounts: createReading<UsageAccountsResult>(client.connection, wanted("accounts", () => String(generation()), () => client.connection.query({ type: "usage.accounts", scope: SCOPE }))),
    spend: createReading<UsageSpendResult>(client.connection, wanted("spend", () => `${spendRange()}/${generation()}`, () => client.connection.query({ type: "usage.spend", scope: SCOPE, range: spendRange() }))),
    history: createReading<UsageHistoryResult>(client.connection, wanted("history", () => `${historyRange()}/${generation()}`, () => client.connection.query({ type: "usage.history", scope: SCOPE, range: historyRange() }))),
  }
  const heldOf = (name: View): Held<UsageAccountsResult | UsageSpendResult | UsageHistoryResult> => readings[name].held()
  const accounts = () => shownOf(readings.accounts.held())
  const auth = createMemo<RuntimeAuthView | undefined>((previous) => {
    const { defaultAuthStatus } = client.state()
    return usageAuthOf(previous, defaultAuthStatus.kind === "ready" ? defaultAuthStatus.value.auth : undefined, accounts())
  })
  const spendResult = () => shownOf(readings.spend.held())
  const historyResult = () => shownOf(readings.history.held())
  /** What the newest read of a view does or how it ended. */
  const latest = (name: View) => newerOf(heldOf(name)) ?? heldOf(name)
  const runs = (name: View) => latest(name).kind === "reading"
  // The chosen view shows at once in the switch, and its body once it has something to show.
  const shownView = createMemo<View>((last) => { const { kind } = heldOf(view()); return kind === "ready" || kind === "failed" ? view() : last }, view())
  // A range segment names the range of the reading on screen once its read settles, so a reading kept through a failed
  // read of another range never reads as that range. A choice of the range that was asked for last reads it again.
  const spendShown = () => (runs("spend") ? spendRange() : spendResult()?.range ?? spendRange())
  const historyShown = () => (runs("history") ? historyRange() : historyResult()?.range ?? historyRange())
  const chooseSpendRange = (range: UsageHistoryRange) => { if (range === spendRange()) void readings.spend.refresh(); else setSpendRange(range) }
  const chooseHistoryRange = (range: UsageHistoryRange) => { if (range === historyRange()) void readings.history.refresh(); else setHistoryRange(range) }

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
      batch(() => { answeredFor(answer.usage.profileId); reread() })
    }, (cause) => setCheckFailure(readFailure(cause)))
  }
  const refresh = () => check(() => client.connection.dispatch({ type: "usage.refresh", scope: SCOPE }))
  // Each lane opens the sheet's check and reads again, the first lane among them, so a reading that a lost connection
  // delayed lands once the connection is back, with no tap.
  onCleanup(client.connection.onLane(() => check(() => client.connection.dispatch({ type: "usage.open", scope: SCOPE }))))
  const resetKey = (source: UsageAccountSource) => actionKey("subscription-usage.reset", source.sourceId)

  // Only the usage metadata is polled. Opening the sheet and Refresh own provider checks.
  const ledgerWatch = createUsageLedgerWatch()
  let checking = false
  let closed = false
  const checkRecorded = async () => {
    const name = view()
    const held = heldOf(name)
    const readFailed = latest(name).kind === "failed"
    const current = currentOf(held)?.value
    if ((!current && !readFailed) || checking || runs(name) || client.actions.working(checkKey)) return
    const unchanged = () => !closed && view() === name && heldOf(name) === held
    checking = true
    try {
      const next = await client.connection.query({ type: "usage.metadata", scope: SCOPE })
      if (!unchanged() || runs(name)) return
      if (checkFailure()?.kind === "delayed") setCheckFailure(undefined)
      if (ledgerWatch.asksRead(next, readFailed ? undefined : current)) batch(() => { answeredFor(next.profileId); reread() })
    } catch {
      if (unchanged() && !checkFailure()) setCheckFailure({ kind: "delayed" })
    } finally { checking = false }
  }
  const timer = setInterval(() => { void checkRecorded() }, 5_000)
  onCleanup(() => { closed = true; clearInterval(timer) })

  // The status beside the view switch, as the terminal's tab row says it (PI-MODEL-010).
  // One line that changes in place, so the sheet never grows a row for it.
  const status = () => {
    const newest = latest(view())
    const failure = newest.kind === "delayed" ? newest : newest.kind === "failed" ? readFailure(newest.cause) : checkFailure()
    const shown = shownOf(heldOf(view()))
    return usageStatusLine({ loading: client.actions.working(checkKey) || newest.kind === "reading", asOf: shown?.asOf, heldFrom: shown?.kind === "usage.accounts" ? usageHeldFrom(shown) : undefined, failure, waiting: firstReadWords(), ellipsis: "…" })
  }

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

  const resetWaits = (source: UsageAccountSource) => {
    const current = currentOf(readings.accounts.held())?.value
    return current === undefined || usageResetWaits(current, source)
  }
  const applyReset = (source: UsageAccountSource) => {
    const current = currentOf(readings.accounts.held())?.value
    if (!current || source.kind !== "subscription" || !source.bankedResets || usageResetWaits(current, source)) return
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
    <Sheet fill place={shownView()} title={USAGE_COMMAND_NAME} onClose={client.closeSheet} tools={<button class="ghost-text" aria-busy={client.actions.working(checkKey) || undefined} onClick={refresh}>Refresh</button>}>
      <div class="usage-bar usage-head">
        <SheetSegment value={view()} options={VIEWS} label="Usage view" onChange={setView} />
        <span class="usage-status" classList={{ warn: status().tone === "warning" }} aria-live="polite">{status().text}</span>
      </div>

      <UsageView shown={shownView() === "accounts"} reading={readings.accounts}>{() =>
          <Show when={sources().length > 0} fallback={<SheetEmpty>No connected account reports usage.</SheetEmpty>}>
            <Key each={sources()} by="sourceId">
              {(source) => {
                const open = () => openSource()?.sourceId === source().sourceId
                const reading = () => accountStatus(source(), now())
                return (
                  <div class="usage-account" classList={{ open: open() }}>
                    <SheetRow label={source().label} expanded={open()} detail={accountSubtitle(source(), auth(), logins().has(source().sourceId))} value={<span classList={{ [`tone-${reading().tone ?? "plain"}`]: true }}>{reading().text}</span>} onClick={() => toggle(source().sourceId)} />
                    <Show when={open()}>
                      <AccountDetail source={source()} now={now()} showDetail={showDetail()} onToggleDetail={() => setShowDetail((current) => !current)} applyingReset={client.actions.working(resetKey(source()))} waiting={resetWaits(source())} onApplyReset={() => applyReset(source())} />
                    </Show>
                  </div>
                )
              }}
            </Key>
          </Show>
      }</UsageView>

      <UsageView shown={shownView() === "spend"} reading={readings.spend}
        controls={<div class="usage-bar"><SheetSegment value={spendShown()} working={spendShown() !== spendRange()} options={RANGES} label="Spend range" onChange={chooseSpendRange} /></div>}>
        {(result) => <SpendTable result={result()} />}
      </UsageView>

      <UsageView shown={shownView() === "history"} reading={readings.history}
        controls={<div class="usage-bar"><SheetSegment value={historyShown()} working={historyShown() !== historyRange()} options={RANGES} label="History range" onChange={chooseHistoryRange} /></div>}>
        {() => <Show when={historySources().length > 0} fallback={<SheetEmpty>No provider readings in this range.</SheetEmpty>}>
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
        </Show>}
      </UsageView>
    </Sheet>
  )
}

/** One view of the sheet. It stays mounted once it opened, so a return finds its rows as the person left them. The line
 *  beside the switch says what a newer read does, so the frame does not say it a second time. */
function UsageView<Value>(props: { readonly shown: boolean; readonly reading: HeldReading<Value>; readonly controls?: JSX.Element; readonly children: (value: Accessor<Value>) => JSX.Element }) {
  const held = createMemo<Held<Value>>(() => {
    const now = props.reading.held()
    return now.kind === "failed" ? { ...now, cause: describeFailure(now.cause).split("\n", 1)[0] } : now
  })
  return (
    <div hidden={!props.shown}>
      {props.controls}
      <ReadingView quiet of={held()} what="usage" onRetry={() => { void props.reading.refresh() }}>{props.children}</ReadingView>
    </div>
  )
}

/** Native disclosures keep their open state across readings of the same account or model. */
function SpendTable(props: { result: UsageSpendResult }) {
  return <>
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
  </>
}

/** The open account: its provider allowance as one bar per window, the banked
 *  reset with the action to apply it, and what Flywheel did in the window. */
function AccountDetail(props: { readonly source: UsageAccountSource; readonly now: number; readonly showDetail: boolean; readonly onToggleDetail: () => void; readonly applyingReset: boolean; readonly waiting: boolean; readonly onApplyReset: () => void }) {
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
              <button class="primary" aria-busy={props.applyingReset || undefined} aria-disabled={props.waiting || undefined} onClick={props.onApplyReset}>Apply reset</button>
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
