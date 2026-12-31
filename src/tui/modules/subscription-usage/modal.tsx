/** @jsxImportSource @opentui/solid */

import { StyledText, bold, fg, type Renderable, type ScrollBoxRenderable, type TextRenderable } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { displayWidth, shareWidth, truncateToWidth } from "@tui/terminal/text"
import { BOLD } from "@tui/terminal/text-attributes"
import { createEffect, createMemo, For, Index, type JSX, on, onCleanup, Show, untrack } from "solid-js"
import type { SubscriptionUsageMetric } from "../../../infra/providers/llm/usage/subscription-usage.js"
import { INCOMPLETE_USAGE, capFor, capNote, activityLines, consentStatus, shortDate, spendDetail, spendRows, windowActivity, type SpendRow, USAGE_HISTORY_RANGES, accountLogins, type UsageAccountSource, type UsageAccountsResult, type UsageHistoryRange, type UsageHistoryResult, type UsageSpendResult, type UsageSubscriptionObservation, formatUsageValue, formatUsagePercent, historySeries, PAY_PER_USE, prepaidBalances, spendSeries, type HistorySeries, isDetailWindow, spendAmounts, usageCountTotal, usageFraction, USAGE_COMMAND_NAME, type UsageReadFailure, type UsageStatusLine, usageHeldFrom, usageResetWaits, usageStatusLine, usageResetText, usageWindowTone } from "../../../protocol/modules/subscription-usage.js"

import { progressBar } from "../../components/charts/progress-bar.js"
import { sparkline } from "../../components/charts/sparkline.js"

import { firstReadWords, type Held } from "../../../protocol/runtime/reading.js"
import { ReadingView } from "../../components/modal/reading-view.js"
import { ModalFrame } from "../../components/modal/modal-frame.js"
import { computeModalWidth } from "../../components/modal/modal-layout.js"
import { usageFooterRows, type UsageFooterVariant } from "./footer.js"
import { Section } from "../../components/modal/modal-section.js"
import { Button } from "../../components/controls/button.js"
import type { UsageItem, UsageModalView, UsageResetAttempt, UsageResetOutcome } from "./use-usage-modal.js"
import type { ModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import { Key } from "@solid-primitives/keyed"
import type { RuntimeAuthView } from "../../../protocol/auth/auth-status-protocol-types.js"
import { AUTH_READINGS } from "../../../protocol/client/auth/auth-status-state.js"
import { MONEY_SPENT, SUBSCRIPTION_VALUE } from "../../../protocol/session/budget-protocol-types.js"
import { HINT_SEPARATOR, wrapHints } from "../../terminal/hint-lines.js"

interface UsageModalProps {
  /** The tab that the person chose. */
  view: UsageModalView
  /** The tab whose content shows, which stays until the chosen one has content. */
  shownView: UsageModalView
  /** The reading of the shown tab. The status beside the tabs says what runs or failed behind its content. */
  body: Held<unknown>
  accounts?: UsageAccountsResult
  spend?: UsageSpendResult
  history?: UsageHistoryResult
  loading: boolean
  /** Whether an action on the highlighted row waits for the content that the person chose. */
  waits?: boolean
  failure?: UsageReadFailure
  auth?: RuntimeAuthView
  selected: (view: UsageModalView) => UsageItem
  onSpendSelect?: (row: SpendRow) => void
  historyRange: UsageHistoryRange
  spendRange: UsageHistoryRange
  showDetailMetrics: boolean
  scrolls: { readonly [View in UsageModalView]: ModalScrollController }
  onClose: () => void
  onBack?: (() => void) | undefined
  onRefresh: () => void
  onViewChange: (view: UsageModalView) => void
  onSourceChange: (sourceId: string) => void
  onSpendRangeChange: (range: UsageHistoryRange) => void
  onHistoryRangeChange: (range: UsageHistoryRange) => void
  resetAttempt?: UsageResetAttempt
  onBeginReset?: () => void
  onConfirmReset?: () => void
  onCancelReset?: () => void
}

const MODAL_HORIZONTAL_CHROME = 6
const MAX_USAGE_MODAL_WIDTH = 98
const MODAL_CHROME_ROWS = 11
/** Rows the body below the tabs occupies whenever the terminal allows. Every view fills the same body, so the frame
 *  holds still while the selected account or the tab changes; only a short terminal shrinks it. */
const USAGE_BODY_ROWS = 20
const MIN_USAGE_BODY_ROWS = 6
/** Rows one account occupies in the rail: label, summary, and the blank line that separates it from the next. */
const RAIL_ITEM_ROWS = 3
const MIN_ACCOUNT_RAIL_WIDTH = 24
/** The rail without the two columns of the selection mark and the one that its scrollbar covers. */
const RAIL_TEXT_WIDTH = MIN_ACCOUNT_RAIL_WIDTH - 3
const ACCOUNT_PANE_GAP = 2
const MIN_ACCOUNT_DETAIL_WIDTH = 34

interface UsageModalLayout { readonly modalWidth: number; readonly contentWidth: number; readonly splitAccounts: boolean }
function computeUsageModalLayout(termWidth: number): UsageModalLayout {
  const modalWidth = computeModalWidth(Math.max(1, Math.floor(termWidth)), MAX_USAGE_MODAL_WIDTH)
  const contentWidth = Math.max(1, modalWidth - MODAL_HORIZONTAL_CHROME)
  return { modalWidth, contentWidth, splitAccounts: contentWidth >= MIN_ACCOUNT_RAIL_WIDTH + ACCOUNT_PANE_GAP + MIN_ACCOUNT_DETAIL_WIDTH }
}
function usageBodyHeight(termHeight: number): number {
  return Math.max(MIN_USAGE_BODY_ROWS, Math.min(USAGE_BODY_ROWS, Math.floor(termHeight) - MODAL_CHROME_ROWS))
}
/** Rows a view spends outside its scrolling region, so the region takes the rest of the body. */
function usageReservedRows(view: UsageModalView, accountCount: number): number {
  if (view === "accounts") return accountCount > 0 ? 1 : 0
  return 1
}

function metricText(metric: SubscriptionUsageMetric, cap?: number): string {
  const fraction = usageFraction(metric, undefined)
  if (fraction !== undefined) return `${formatUsagePercent(fraction)} used`
  const total = usageCountTotal(metric, cap)
  // The label already names the unit for a metric such as "AI Credits", so the text does not repeat it.
  if (metric.used?.kind === "count" && total !== undefined) {
    const counts = `${metric.used.value.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}${metric.used.unit === metric.label ? "" : ` ${metric.used.unit}`}`
    return usageFraction(metric, cap) === 1 ? `${counts} · 100% used` : `${counts} used`
  }
  return metric.used === undefined ? "Usage unavailable" : `${formatUsageValue(metric.used)} used`
}
function visibleAccountMetrics(metrics: readonly SubscriptionUsageMetric[], showDetailMetrics: boolean): readonly SubscriptionUsageMetric[] {
  const visible = showDetailMetrics ? metrics : metrics.filter((metric) => !isDetailWindow(metric))
  return visible.toSorted((left, right) => left.rank - right.rank)
}
interface MetricColumns { readonly label: number; readonly used: number }
function metricColumns(source: UsageAccountSource, metrics: readonly SubscriptionUsageMetric[]): MetricColumns {
  return { label: Math.max(0, ...metrics.map((metric) => metric.label.length)), used: Math.max(0, ...metrics.map((metric) => metricText(metric, capFor(source, metric)).length)) }
}
function Metric(props: { metric: SubscriptionUsageMetric; width: number; now: number; columns: MetricColumns; cap: number | undefined }) {
  const { theme } = useTheme(); const fraction = () => usageFraction(props.metric, props.cap); const reset = () => usageResetText(props.metric, props.now)
  const text = () => metricText(props.metric, props.cap)
  const note = () => capNote(props.metric, props.cap)
  const lead = () => `${props.metric.label.padEnd(props.columns.label)}  ${text().padEnd(props.columns.used)}`
  const color = () => {
    const tone = usageWindowTone(props.metric, fraction())
    return tone === "error" ? theme.error : tone === "warn" ? theme.warning : fraction() === undefined ? theme.text : theme.success
  }
  const inlineBarWidth = () => Math.max(4, Math.min(18, Math.floor(props.width / 3)))
  const inline = () => {
    const lengths = [lead().length]
    if (fraction() !== undefined && props.width >= 4) lengths.push(inlineBarWidth())
    const resetValue = reset(); const capLabel = note()
    if (resetValue !== undefined) lengths.push(resetValue.length)
    if (capLabel !== undefined) lengths.push(capLabel.length)
    return lengths.reduce((total, length) => total + length, 0) + lengths.length - 1 <= props.width
  }
  return <box flexDirection={inline() ? "row" : "column"} gap={inline() ? 1 : 0}>
    <text fg={color()}>{inline() ? lead() : `${props.metric.label}  ${text()}`}</text>
    <Show when={fraction() !== undefined && props.width >= 4}><text fg={color()} overflow="hidden" wrapMode="none">{progressBar(fraction() ?? 0, inline() ? inlineBarWidth() : props.width)}</text></Show>
    <Show when={reset()}>{(value) => <text fg={theme.textMuted}>{value()}</text>}</Show>
    <Show when={note()}>{(label) => <text fg={theme.textMuted}>{label()}</text>}</Show>
  </box>
}
function accountObservation(source: UsageAccountSource) { return source.kind === "subscription" && "metrics" in source.observation ? source.observation : undefined }
function accountStateMessage(observation: UsageSubscriptionObservation): string { return observation.state === "pending" ? firstReadWords("Loading usage", "...") : "message" in observation ? observation.message ?? "Usage unavailable" : "Usage unavailable" }
function expiryPhrase(value: number | null | undefined): string { return value === null ? "does not expire" : value === undefined ? "expiration unavailable" : `expires ${new Date(value).toLocaleDateString("en-US", { dateStyle: "long" })}` }
const USAGE_TABS = ["accounts", "spend", "history"] as const
function tabLabel(view: UsageModalView): string { return `${view[0]?.toUpperCase()}${view.slice(1)}` }
/** Columns the tab choices take: every label, the active one's brackets, and the gaps between them. */
const USAGE_TABS_WIDTH = USAGE_TABS.reduce((width, view) => width + displayWidth(tabLabel(view)), 2) + 2 * (USAGE_TABS.length - 1)
/** The tabs row: the view choices on the left and the active view's status on the right. Always one row tall, so a
 *  refresh or a failure changes text in place and never inserts a row. The choices keep their width; the status takes
 *  the columns left and loses its end first. */
function TabsRow(props: { status: UsageStatusLine; width: number; children: JSX.Element }) {
  const { theme } = useTheme()
  const text = () => truncateToWidth(props.status.text, props.width - USAGE_TABS_WIDTH - 1)
  return <box flexDirection="row" justifyContent="space-between" height={1}><box flexShrink={0}>{props.children}</box><text fg={props.status.tone === "warning" ? theme.warning : theme.textMuted} overflow="hidden" wrapMode="none">{text()}</text></box>
}
/** Exclusive choices, which move whole to the next line when a row is full. Tabs, ranges, and pickers all read the same way: the active item is bracketed and bold. */
function Choices<T extends string>(props: { items: readonly T[]; active: T | undefined; label?: (item: T) => string; disabled?: boolean; onSelect: (item: T) => void }) {
  const { theme } = useTheme()
  const label = (item: T) => props.label?.(item) ?? item
  return <box flexDirection="row" flexWrap="wrap" columnGap={2} flexShrink={0}><For each={props.items}>{(item) => <box flexShrink={0} maxWidth="100%" onMouseDown={() => !props.disabled && props.onSelect(item)}><text selectable={false} fg={item === props.active ? theme.primary : theme.textMuted} attributes={item === props.active ? BOLD : undefined}>{item === props.active ? `[${label(item)}]` : label(item)}</text></box>}</For></box>
}
/** A metered key has no allowance: its reading is the balance its provider reports, else why there is none. */
function meteredStatus(observation: UsageSubscriptionObservation | undefined): string { return observation === undefined ? "Pay per use" : "metrics" in observation ? prepaidBalances(observation)[0] ?? "Pay per use" : observationStatus(observation) }
/** The rail uses the short sign-in status. The detail pane shows the recovery step. */
function observationStatus(observation: UsageSubscriptionObservation): string { return observation.state === "expired-auth" ? AUTH_READINGS.expired.text : accountStateMessage(observation) }
/** An observation's colour: a failed or expired reading is an error, a stale one a warning, else the provider's own status. */
function observationColor(theme: ReturnType<typeof useTheme>["theme"], observation: UsageSubscriptionObservation | undefined) {
  if (observation === undefined) return theme.textMuted
  if (observation.state === "failure" || observation.state === "expired-auth") return theme.error
  if (observation.state === "stale") return theme.warning
  const status = "providerStatus" in observation ? observation.providerStatus : undefined
  return status === "exhausted" ? theme.error : status === "warning" ? theme.warning : theme.textMuted
}
/** A metered key's prepaid balance: every balance its provider reports, beneath why the reading is not current. */
function PrepaidBalance(props: { observation: UsageSubscriptionObservation }) {
  const { theme } = useTheme(); const color = () => observationColor(theme, props.observation)
  return <box flexDirection="column">
    <Show when={props.observation.state !== "supported"}><text fg={color()}>{accountStateMessage(props.observation)}</text></Show>
    <For each={prepaidBalances(props.observation)} fallback={<Show when={"metrics" in props.observation}><text fg={theme.textMuted}>{PAY_PER_USE}</text></Show>}>{(line) => <text fg={color()}>{line}</text>}</For>
  </box>
}
function BankedReset(props: { source: Extract<UsageAccountSource, { kind: "subscription" }>; now: number; onApply: () => void; busy: boolean; waits: boolean; outcome?: UsageResetOutcome }) {
  const { theme } = useTheme(); const resets = () => props.source.bankedResets
  const outcome = () => props.outcome?.sourceId === props.source.sourceId ? props.outcome : undefined
  return <Show when={resets()}>{(value) => <Section title="Banked reset">
    <Show when={outcome()}>{(result) => <text fg={result().applied ? theme.success : theme.warning}>{result().message}</text>}</Show>
    <Show when={value().credits.length > 0} fallback={<text fg={theme.textMuted}>{value().availableCount > 0 ? `${value().availableCount} available · details unavailable` : "None available"}</text>}>
      <Index each={value().credits}>{(item) => {
        const remaining = () => (item().expiresAtMs ?? Number.POSITIVE_INFINITY) - props.now
        return <text fg={remaining() <= 7 * 86_400_000 ? theme.warning : theme.text} attributes={remaining() <= 86_400_000 ? BOLD : undefined}>{`${value().credits.length > 1 ? "• " : ""}${item().title ?? "Full reset"} ${expiryPhrase(item().expiresAtMs)}`}</text>
      }}</Index>
      <Show when={!props.busy} fallback={<text fg={theme.textMuted}>Applying reset...</text>}><Button label="Apply reset" hotkey="enter" waiting={props.waits} onPress={props.onApply} /></Show>
    </Show>
  </Section>}</Show>
}
function AccountDetail(props: { auth?: RuntimeAuthView; source: () => UsageAccountSource; width: number; maxHeight: number; now: number; showDetailMetrics: boolean; scroll: ModalScrollController; onApply: () => void; busy: boolean; resetWaits: boolean; outcome?: UsageResetOutcome }) {
  const { theme } = useTheme()
  const observed = () => accountObservation(props.source())
  const subscription = () => { const source = props.source(); return source.kind === "subscription" ? source : undefined }
  onCleanup(() => props.scroll.detach())
  const meteredObservation = () => { const source = props.source(); return source.kind === "metered" ? source.observation : undefined }
  const metrics = createMemo(() => visibleAccountMetrics(observed()?.metrics ?? [], props.showDetailMetrics))
  const columns = createMemo(() => metricColumns(props.source(), metrics()))
  const paid = () => consentStatus(props.auth, props.source().providerId, props.source().sourceId)
  const plan = () => [observed()?.plan, observed()?.tier].filter(Boolean).join(" ")
  return <scrollbox ref={props.scroll.attach} maxHeight={props.maxHeight} contentOptions={{ minHeight: 0 }} viewportCulling={true}>
    <box flexDirection="column">
      <box flexDirection="row" gap={2} flexWrap="wrap">
        <text fg={theme.primary} attributes={BOLD}>{props.source().label}</text>
        <Show when={props.source().identity}>{identity => <text fg={theme.textMuted}>{identity()}</text>}</Show>
      </box>
      <Show when={plan() || paid()}><text fg={theme.textMuted}>{[plan(), paid()].filter(Boolean).join(" · ")}</text></Show>
      <Show when={props.source().kind === "metered" && !meteredObservation()}><text fg={theme.textMuted}>{PAY_PER_USE}</text></Show>
      <Show when={meteredObservation()}>{observation => <Show when={prepaidBalances(observation()).length > 0} fallback={<PrepaidBalance observation={observation()} />}>
        <Section title="Prepaid balance"><PrepaidBalance observation={observation()} /></Section>
      </Show>}</Show>
      <Show when={subscription()}>{source => <>
        <Show when={source().observation.state !== "supported"}><text fg={observationColor(theme, source().observation)}>{accountStateMessage(source().observation)}</text></Show>
        <Show when={observed()}>
          <box flexDirection="column" gap={1} marginTop={1}>
            <Key each={metrics()} by="metricKey" fallback={<text fg={theme.textMuted}>Limit unavailable</text>}>{metric =>
              <box flexDirection="column">
                <Metric metric={metric()} width={props.width} now={props.now} columns={columns()} cap={capFor(source(), metric())} />
                <Show when={windowActivity(source(), metric().metricKey)}>{line => <text fg={theme.textMuted}>{line()}</text>}</Show>
              </box>
            }</Key>
          </box>
        </Show>
        <BankedReset source={source()} now={props.now} onApply={props.onApply} busy={props.busy} waits={props.resetWaits} outcome={props.outcome} />
      </>}</Show>
      <box flexDirection="column" marginTop={1}>
        <Key each={activityLines(props.source())} by="label">{line =>
          <Show when={line().label === "This month"} fallback={
            <text fg={line().tone === "warn" ? theme.warning : theme.text}>
              {line().value === undefined ? line().label : `${line().label.padEnd(18)}  ${line().value}`}
            </text>
          }>
            <text ref={(element: TextRenderable) => createEffect(() => {
              element.content = new StyledText([bold(fg(theme.text)(line().label)), fg(theme.textMuted)(line().value ? `  ${line().value}` : "")])
            })} />
          </Show>
        }</Key>
      </box>
    </box>
  </scrollbox>
}
function AccountsView(props: Pick<UsageModalProps, "accounts" | "auth" | "showDetailMetrics" | "onSourceChange" | "onBeginReset" | "resetAttempt" | "waits"> & { selectedSourceId: string | undefined; scroll: ModalScrollController; width: number; maxHeight: number; split: boolean }) {
  const { theme } = useTheme()
  const sources = () => props.accounts?.sources ?? []
  const selectedIndex = () => Math.max(0, sources().findIndex((source) => source.sourceId === props.selectedSourceId))
  const selected = () => sources()[selectedIndex()]
  const previous = () => sources()[selectedIndex() - 1]
  const nextSource = () => sources()[selectedIndex() + 1]
  const now = () => props.accounts?.asOf ?? Date.now()
  let rail: ScrollBoxRenderable | undefined
  const sourceElements = new Map<string, Renderable>()
  createEffect(on(() => props.selectedSourceId, (id) => {
    const element = id === undefined ? undefined : sourceElements.get(id)
    if (!element || !rail) return
    if (element.y < rail.viewport.y + rail.viewport.height && element.y + element.height > rail.viewport.y) return
    rail.scrollChildIntoView(element.id)
  }))
  const selectPrevious = (): void => { const source = previous(); if (source) props.onSourceChange(source.sourceId) }
  const selectNext = (): void => { const source = nextSource(); if (source) props.onSourceChange(source.sourceId) }
  const Detail = () => <Show when={selected()}>{(source) => <AccountDetail auth={props.auth} source={source} width={props.split ? Math.max(1, props.width - MIN_ACCOUNT_RAIL_WIDTH - ACCOUNT_PANE_GAP) : props.width} maxHeight={props.split ? props.maxHeight : Math.max(1, props.maxHeight - 1)} now={now()} showDetailMetrics={props.showDetailMetrics} scroll={props.scroll} onApply={() => props.onBeginReset?.()} resetWaits={props.waits === true || (props.accounts !== undefined && usageResetWaits(props.accounts, source()))} busy={props.resetAttempt?.kind === "busy"} outcome={props.resetAttempt?.kind === "idle" ? props.resetAttempt.outcome : undefined} />}</Show>
  const logins = createMemo(() => accountLogins(sources()))
  const attachRail = (element: ScrollBoxRenderable) => {
    rail = element
    // Only set the initial offset. Selection changes scroll the mounted row into view.
    untrack(() => {
      const preceding = sources().slice(0, selectedIndex())
      const accounts = logins()
      element.scrollTo(preceding.reduce((rows, source) => rows + RAIL_ITEM_ROWS + Number(accounts.has(source.sourceId)), 0))
    })
  }
  // The first window is the headline, even if a different window has exhausted included quota.
  const RailItem = (item: { source: UsageAccountSource }) => {
    const current = () => item.source.sourceId === selected()?.sourceId
    const reading = createMemo(() => {
      const source = item.source
      const observation = accountObservation(source)
      const metric = observation?.metrics.toSorted((left, right) => left.rank - right.rank)[0]
      if (observation === undefined || metric === undefined) {
        return {
          text: source.kind === "metered" ? meteredStatus(source.observation) : observationStatus(source.observation),
          color: observationColor(theme, source.observation),
        }
      }
      const cap = capFor(source, metric)
      const fraction = usageFraction(metric, cap)
      const tone = usageWindowTone(metric, fraction, observation.providerStatus)
      return {
        text: fraction === undefined ? metricText(metric, cap) : `${formatUsagePercent(fraction)} used`,
        color: observation.state !== "supported" ? observationColor(theme, observation) : tone === "error" ? theme.error : tone === "warn" ? theme.warning : theme.textMuted,
      }
    })
    onCleanup(() => sourceElements.delete(item.source.sourceId))
    return <box ref={(element: Renderable) => sourceElements.set(item.source.sourceId, element)} onMouseDown={() => props.onSourceChange(item.source.sourceId)} flexDirection="row" width={MIN_ACCOUNT_RAIL_WIDTH}>
      <text fg={theme.primary}>{current() ? "▌ " : "  "}</text>
      <box flexDirection="column" width={RAIL_TEXT_WIDTH}>
        <text fg={current() ? theme.primary : theme.text} attributes={current() ? BOLD : undefined} overflow="hidden" wrapMode="none" truncate>{item.source.label}</text>
        <Show when={logins().get(item.source.sourceId)?.identity}>{/* An address loses its domain first: the name before the @ tells two accounts apart. */
          login => <text fg={theme.textMuted} wrapMode="none">{truncateToWidth(login(), RAIL_TEXT_WIDTH)}</text>}</Show>
        <text fg={reading().color} overflow="hidden" wrapMode="none" truncate>{reading().text}</text>
      </box>
    </box>
  }
  return <box flexDirection="column">
    <Show when={selected()} fallback={<Show when={props.accounts !== undefined}><text fg={theme.textMuted}>No active usage sources</text></Show>}>
      <Show when={!props.split} fallback={<box flexDirection="row" gap={ACCOUNT_PANE_GAP}>
        <scrollbox ref={attachRail} width={MIN_ACCOUNT_RAIL_WIDTH} maxHeight={props.maxHeight} viewportCulling={true}><box width={MIN_ACCOUNT_RAIL_WIDTH} flexDirection="column" gap={1}><Key each={sources()} by="sourceId">{(source) => <RailItem source={source()} />}</Key></box></scrollbox>
        <Detail />
      </box>}>
        <box flexDirection="column"><box flexDirection="row" justifyContent="space-between"><box onMouseDown={selectPrevious}><text selectable={false} fg={theme.textMuted} overflow="hidden" wrapMode="none" truncate>{previous() ? "↑ previous" : ""}</text></box><text fg={theme.primary} attributes={BOLD} overflow="hidden" wrapMode="none" truncate>{`${selectedIndex() + 1}/${sources().length} ${selected()?.label ?? ""}`}</text><box onMouseDown={selectNext}><text selectable={false} fg={theme.textMuted} overflow="hidden" wrapMode="none" truncate>{nextSource() ? "↓ next" : ""}</text></box></box><Detail /></box>
      </Show>
    </Show>
  </box>
}

function SpendView(props: Pick<UsageModalProps, "spend" | "spendRange" | "onSpendRangeChange" | "onSpendSelect"> & { selected: UsageItem; scroll: ModalScrollController; maxHeight: number; width: number }) {
  const { theme } = useTheme()
  const rows = createMemo(() => props.spend ? spendRows(props.spend) : [])
  const selected = createMemo(() => rows().find(row => row.sourceId === props.selected.sourceId && row.model === props.selected.model) ?? rows()[0])
  const selectedKey = createMemo(() => selected()?.key)
  // Reserve the tallest detail once per reading, not per selection. Narrow terminals wrap whole readings.
  const detail = (row: SpendRow) => wrapHints(spendDetail(row.summary).split(", "), props.width, ", ")
  const detailHeight = createMemo(() => Math.max(1, ...rows().map(row => detail(row).length)))
  const narrow = () => props.width < 70
  const notice = createMemo(() => props.spend?.incomplete ? wrapHints([INCOMPLETE_USAGE], props.width) : [])
  const tableRoom = () => props.maxHeight - detailHeight() - Number(!narrow()) - notice().length
  // Keep the total and first account visible before spending two rows on gaps.
  const spaced = createMemo(() => {
    const first = rows().slice(0, 2)
    const warnings = first.filter(row => row.summary.priceUnavailable).length
    return tableRoom() >= 2 + first.length * (narrow() ? 2 : 1) + warnings
  })
  const columns = (spent: string, value: string, tokens: string) => `${spent.padStart(14)}  ${value.padStart(18)}  ${tokens.padStart(14)}`
  const heading = columns(MONEY_SPENT.label, SUBSCRIPTION_VALUE.label, "Tokens")
  const elements = new Map<string, Renderable>()
  onCleanup(() => props.scroll.detach())
  createEffect(on(selectedKey, key => {
    const element = key && elements.get(key)
    if (element) props.scroll.scrollIntoView(element)
  }))
  return <box flexDirection="column" height={props.maxHeight + 1}>
    <Choices items={USAGE_HISTORY_RANGES} active={props.spendRange} onSelect={props.onSpendRangeChange} />
    <Show when={props.spend}>{result => <>
      <Show when={result().incomplete}><text fg={theme.warning}>{notice().join("\n")}</text></Show>
      <box height={spaced() ? 1 : 0} />
      <Show when={!narrow()}><text fg={theme.textMuted}>{heading.padStart(props.width - 1)}</text></Show>
      <scrollbox ref={props.scroll.attach} height={Math.max(1, tableRoom() - Number(spaced()))} contentOptions={{ minHeight: 0 }} viewportCulling={true}>
        <Key each={rows()} by="key">{(row, index) => {
          const key = row().key
          const current = () => key === selectedKey()
          const amounts = createMemo(() => spendAmounts(row()))
          const prefix = () => `${current() ? "> " : "  "}${row().model ? "  " : ""}`
          const label = createMemo(() => {
            const { label: name, identity } = row()
            const room = props.width - 1 - prefix().length - (narrow() ? amounts().primary.length + 1 : heading.length)
            if (!identity) return prefix() + truncateToWidth(name, room)
            const [nameWidth = 0, identityWidth = 0] = shareWidth([displayWidth(name), displayWidth(identity)], room - 3)
            return `${prefix()}${truncateToWidth(name, nameWidth)} · ${truncateToWidth(identity, identityWidth)}`
          })
          const color = () => current() ? theme.primary : row().model ? theme.textMuted : theme.text
          onCleanup(() => elements.delete(key))
          return <box marginTop={index() === 1 && spaced() ? 1 : 0} ref={(element: Renderable) => elements.set(key, element)} onMouseDown={() => props.onSpendSelect?.(row())} flexDirection="column" backgroundColor={current() ? theme.backgroundElement : undefined}>
            <box flexDirection="row" width={props.width - 1}>
              <text fg={color()} attributes={row().sourceId ? undefined : BOLD} flexGrow={1} flexShrink={1}>{label()}</text>
              <text fg={color()} flexShrink={0}>{narrow() ? amounts().primary : columns(amounts().spent, amounts().value, amounts().tokens)}</text>
            </box>
            <Show when={narrow()}><text fg={theme.textMuted} paddingLeft={prefix().length}>{amounts().secondary}</text></Show>
            <Show when={row().summary.priceUnavailable}><text fg={theme.warning} paddingLeft={prefix().length}>Price unavailable</text></Show>
          </box>
        }}</Key>
        <Show when={!result().sources.length}><text fg={theme.textMuted}>No spend recorded</text></Show>
      </scrollbox>
      <Show when={selected()}>{row => <text height={detailHeight()} flexShrink={0} fg={row().summary.priceUnavailable ? theme.warning : theme.text}>{detail(row()).join("\n")}</text>}</Show>
    </>}</Show>
  </box>
}

/** One window over the range: its name and readings on a line, the sparkline
 *  beneath, and the range's ends with the reset count between them. */
function HistoryLine(props: { series: HistorySeries; startMs: number; endMs: number; width: number }) {
  const { theme } = useTheme()
  const color = () => props.series.tone === "error" ? theme.error : props.series.tone === "warn" ? theme.warning : theme.text
  const readings = () => [props.series.latest, props.series.peak].filter((part): part is string => part !== undefined).join(" · ")
  const resets = () => props.series.resets.length === 0 ? "" : `${props.series.resets.length} reset${props.series.resets.length === 1 ? "" : "s"}`
  const axis = () => {
    const start = shortDate(props.startMs); const end = shortDate(props.endMs); const middle = resets()
    const gap = Math.max(1, props.width - start.length - end.length - middle.length)
    return `${start}${" ".repeat(Math.floor(gap / 2))}${middle}${" ".repeat(Math.ceil(gap / 2))}${end}`
  }
  return <box flexDirection="column">
    <box flexDirection="row" justifyContent="space-between"><text fg={theme.text} overflow="hidden" wrapMode="none" truncate>{props.series.label}</text><text fg={color()} overflow="hidden" wrapMode="none" truncate>{readings()}</text></box>
    <text fg={props.series.tone === undefined ? theme.primary : color()} overflow="hidden" wrapMode="none">{sparkline(props.series.points, props.series.resets, props.startMs, props.endMs, props.width)}</text>
    <text fg={theme.textMuted} overflow="hidden" wrapMode="none" truncate>{axis()}</text>
  </box>
}
function HistoryView(props: Pick<UsageModalProps, "history" | "historyRange" | "showDetailMetrics" | "onHistoryRangeChange" | "onSourceChange"> & { selectedSourceId: string | undefined; scroll: ModalScrollController; width: number; maxHeight: number }) {
  const { theme } = useTheme()
  const sources = () => props.history?.sources ?? []
  const selected = () => sources().find((source) => source.sourceId === props.selectedSourceId) ?? sources()[0]
  const labelOf = (sourceId: string) => sources().find((source) => source.sourceId === sourceId)?.label ?? sourceId
  const startMs = () => props.history?.startMs ?? 0
  const endMs = () => props.history?.endMs ?? Date.now()
  onCleanup(() => props.scroll.detach())
  const series = (source: UsageHistoryResult["sources"][number]) => [...historySeries(source, props.showDetailMetrics), ...spendSeries(source, startMs())]
  // The source names can take several lines, so the charts get the lines that are left. On a short screen the headings give up theirs first.
  return <box flexDirection="column" height={props.maxHeight + 1} overflow="hidden">
    <Choices items={USAGE_HISTORY_RANGES} active={props.historyRange} onSelect={props.onHistoryRangeChange} />
    <Show when={sources().length > 0} fallback={<Show when={props.history !== undefined}><text fg={theme.textMuted}>No provider observations</text></Show>}>
      <Section title="Source"><Choices items={sources().map((source) => source.sourceId)} active={selected()?.sourceId} label={labelOf} onSelect={props.onSourceChange} /></Section>
      <Show when={selected()}>{(source) => <>
        <Section title={source().kind === "metered" ? "Spend over time" : `Use over time · ${source().count} in range`}>
          <Show when={source().identity}>{login => <text fg={theme.textMuted}>{login()}</text>}</Show>
        </Section>
        <scrollbox ref={props.scroll.attach} flexGrow={1} flexBasis={0} minHeight={1} contentOptions={{ minHeight: 0 }} viewportCulling={true}><box flexDirection="column" gap={1}>
          <Key each={series(source())} by="metricKey" fallback={<text fg={theme.textMuted}>{source().kind === "metered" ? "No spend in this range" : "No readings in this range"}</text>}>{(line) => <HistoryLine series={line()} startMs={startMs()} endMs={endMs()} width={props.width} />}</Key>
        </box></scrollbox>
      </>}</Show>
    </Show>
  </box>
}

function footerLines(variant: UsageFooterVariant, width: number) {
  const hints = usageFooterRows(variant).filter(Boolean).flatMap(row => row.split(HINT_SEPARATOR))
  return wrapHints([...hints, "r refresh", "esc close"], width)
}

function UsageFooter(props: UsageModalProps & { width: number; height: number }) {
  const { theme } = useTheme()
  const variant = createMemo((): UsageFooterVariant => {
    const view = props.shownView
    // The keys of the content take nothing while another tab's content stands in.
    if (props.view !== view) return { view, multiple: false, scroll: false, range: false, details: false, open: false }
    const sources = (view === "accounts" ? props.accounts : view === "spend" ? props.spend : props.history)?.sources ?? []
    // Spend also has a selectable Total row.
    const multiple = view === "spend" ? sources.length > 0 : sources.length > 1
    if (view === "spend") return { view, multiple, open: !props.waits && !!props.spend?.sources.find(source => source.sourceId === props.selected("spend").sourceId)?.active }
    if (view === "history") return { view, multiple }
    const selected = props.accounts?.sources.find(source => source.sourceId === props.selected("accounts").sourceId) ?? props.accounts?.sources[0]
    return { view, multiple, scroll: props.scrolls.accounts.hasOverflow(), details: !!selected && !!accountObservation(selected)?.metrics.some(isDetailWindow) }
  })
  // Overflow changes during layout. Patch mounted cells before paint, including
  // the refresh target when wrapping moves it to another line.
  const lines = createMemo(() => {
    const wrapped = footerLines(variant(), props.width)
    return Array.from({ length: props.height }, (_, index) => wrapped[index] ?? "")
  })
  return <box flexDirection="column" height={props.height}>
    <Index each={lines()}>{line => {
      const parts = createMemo(() => line().split("r refresh"))
      return <box flexDirection="row">
        <text fg={theme.textMuted} content={parts()[0] ?? ""} />
        <box onMouseDown={props.onRefresh}><text selectable={false} fg={theme.primary} content={parts()[1] === undefined ? "" : "r refresh"} /></box>
        <text fg={theme.textMuted} content={parts()[1] ?? ""} />
      </box>
    }}</Index>
  </box>
}

function ResetConfirmation(props: Pick<UsageModalProps, "resetAttempt" | "onConfirmReset" | "onCancelReset">) {
  const { theme } = useTheme(); const attempt = () => props.resetAttempt?.kind === "reviewing" || props.resetAttempt?.kind === "busy" ? props.resetAttempt : undefined
  return <Show when={attempt()}>{(current) => <box flexDirection="column" gap={1}><text fg={theme.text} attributes={BOLD}>Apply banked reset</text><text fg={theme.text}>{`${current().selected?.title ?? "Full reset"} · ${expiryPhrase(current().selected?.expiresAtMs)}`}</text><Show when={current().message}><text fg={theme.warning}>{current().message}</text></Show><text fg={theme.text}>This resets the 5-hour and weekly ChatGPT limits and uses 1 banked reset.</text><Show when={current().kind === "busy"} fallback={<box flexDirection="row" gap={2}><Button label="Apply reset" hotkey="enter" onPress={() => props.onConfirmReset?.()} /><Button label="Keep reset" hotkey="esc" muted onPress={() => props.onCancelReset?.()} /></box>}><text fg={theme.textMuted}>Applying reset...</text></Show></box>}</Show>
}

export function UsageModal(props: UsageModalProps) {
  const { termWidth, termHeight } = useModalDimensions(MAX_USAGE_MODAL_WIDTH, { reservedRows: MODAL_CHROME_ROWS, maxHeight: Number.MAX_SAFE_INTEGER })
  const layout = createMemo(() => computeUsageModalLayout(termWidth()))
  const footerHeight = createMemo(() => Math.max(...USAGE_TABS.map(view => footerLines({ view }, layout().contentWidth).length)))
  const bodyHeight = createMemo(() => usageBodyHeight(termHeight() + 2 - footerHeight()))
  const contentHeight = (view: UsageModalView) => Math.max(1, bodyHeight() - usageReservedRows(view, props.accounts?.sources.length ?? 0))
  const confirming = () => props.resetAttempt?.kind === "reviewing" || props.resetAttempt?.kind === "busy"
  // A first read has no content to give a time for, and the body says what became of it.
  const status = (): UsageStatusLine => {
    const asOf = (props.shownView === "accounts" ? props.accounts : props.shownView === "spend" ? props.spend : props.history)?.asOf
    const heldFrom = props.shownView === "accounts" && props.accounts ? usageHeldFrom(props.accounts) : undefined
    return usageStatusLine({ loading: props.loading, asOf, heldFrom, failure: asOf === undefined ? undefined : props.failure, waiting: "", ellipsis: "..." })
  }
  // A tab that the person left stays mounted, so its rows, scroll and highlight are there on the return.
  const visited = createMemo<readonly UsageModalView[]>((before) => before.includes(props.shownView) ? before : [...before, props.shownView], [])
  const Tab = (tab: { view: UsageModalView; children: JSX.Element }) => <Show when={visited().includes(tab.view)}>
    <box flexDirection="column" visible={props.shownView === tab.view && props.body.kind === "ready"}>{tab.children}</box>
  </Show>
  return <ModalFrame title={USAGE_COMMAND_NAME} width={layout().modalWidth} onClose={props.onClose} closeDisabled={props.resetAttempt?.kind === "busy"} gap={1}
    back={!confirming() && props.onBack ? { label: "Back", onPress: props.onBack } : undefined}>
    <box flexDirection="column" gap={1} visible={!confirming()}>
      <TabsRow status={status()} width={layout().contentWidth}><Choices items={USAGE_TABS} active={props.view} label={tabLabel} disabled={props.resetAttempt?.kind === "busy"} onSelect={props.onViewChange} /></TabsRow>
      <box flexDirection="column" height={bodyHeight()}>
        <ReadingView of={props.body} what="usage" retry={{ hotkey: "r", run: props.onRefresh }}>{() => null}</ReadingView>
        <Tab view="accounts"><AccountsView {...props} selectedSourceId={props.selected("accounts").sourceId} scroll={props.scrolls.accounts} width={layout().contentWidth} maxHeight={contentHeight("accounts")} split={layout().splitAccounts} /></Tab>
        <Tab view="spend"><SpendView {...props} selected={props.selected("spend")} scroll={props.scrolls.spend} width={layout().contentWidth} maxHeight={contentHeight("spend")} /></Tab>
        <Tab view="history"><HistoryView {...props} selectedSourceId={props.selected("history").sourceId} scroll={props.scrolls.history} width={layout().contentWidth} maxHeight={contentHeight("history")} /></Tab>
      </box>
      <UsageFooter {...props} width={layout().contentWidth} height={footerHeight()} />
    </box>
    <Show when={confirming()}><ResetConfirmation {...props} /></Show>
  </ModalFrame>
}
