import { batch, createEffect, createMemo, createSignal, on, onCleanup, untrack, type Accessor, type JSX } from "solid-js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { failedReading } from "../../../protocol/client/runtime/connection-failures.js"
import { currentOf, DELAYED, READING, shownOf, type Held, type Unanswered } from "../../../protocol/runtime/reading.js"
import type { RuntimeAuthStatusScope, RuntimeAuthView } from "../../../protocol/auth/auth-status-protocol-types.js"
import type { AttachedRuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import { createUsageLedgerWatch, spendRows, usageResetWaits, type SpendRow, type UsageAccountsResult, type UsageHistoryRange, type UsageHistoryResult, type UsageApplyResetResult, type UsageReadFailure, type UsageSpendResult, USAGE_HISTORY_RANGES } from "../../../protocol/modules/subscription-usage.js"

import type { ListModalKeyEvent } from "../../components/modal/select/modal-list-keys.js"
import type { ToastInput } from "../../context/toast.js"
import type { ModalContext, ModalHandle } from "../../components/modal-stack.js"
import { createKeyedListSelection } from "../../components/modal/select/create-keyed-list-selection.js"
import { createModalScrollController, type ModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import { createReading } from "../../hooks/state/domains/create-reading.js"

const USAGE_FRESHNESS_MS = 5 * 60_000
const USAGE_SUBMIT_KEYS = new Set(["enter", "return"])

export type UsageModalView = "accounts" | "spend" | "history"
type UsageResult = UsageAccountsResult | UsageSpendResult | UsageHistoryResult
/** One tab's reading, with the scope that it was read for. A write takes its target from here. */
interface UsageReading<Result extends UsageResult = UsageResult> { readonly scope: RuntimeAuthStatusScope; readonly result: Result }
/** The settled result of the last reset attempt, shown under the banked reset of the account it acted on. */
export interface UsageResetOutcome { readonly sourceId: string; readonly message: string; readonly applied: boolean }
export type UsageResetAttempt =
  | { readonly kind: "idle"; readonly outcome?: UsageResetOutcome }
  | { readonly kind: "reviewing" | "busy"; readonly sourceId: string; readonly authorityIncarnation: string; readonly revision: number; readonly scope: RuntimeAuthStatusScope; readonly selected: NonNullable<Extract<import("../../../protocol/modules/subscription-usage.js").UsageAccountSource, { kind: "subscription" }>["bankedResets"]>["credits"][number]; readonly logicalKey: string; readonly modalGeneration: number; readonly message?: string }

interface UsageModalDeps {
  initialView?: UsageModalView
  modal: Pick<ModalContext, "replace">
  renderModal: (back?: () => void) => JSX.Element
  client: Pick<AttachedRuntimeClient, "query" | "dispatch" | "onLane">
  foregroundId: Accessor<string | undefined>
  auth: Accessor<Held<RuntimeAuthView>>
  showToast: (toast: ToastInput) => void
}

export interface UsageModalHook {
  openUsageModal: (push?: ModalContext["push"]) => void
  closeUsageModal: () => void
  refreshUsage: () => void
  setUsageView: (view: UsageModalView) => void
  setSelectedSourceId: (sourceId: string) => void
  setSpendRange: (range: UsageHistoryRange) => void
  setHistoryRange: (range: UsageHistoryRange) => void
  /** The tab that the person chose. */
  usageView: Accessor<UsageModalView>
  /** The tab whose content is on screen. It follows the chosen one once that has content of its own to show. */
  usageShownView: Accessor<UsageModalView>
  /** The reading of the shown tab, without what the status beside the tabs says of it. */
  usageBody: Accessor<Held<unknown>>
  usageAccounts: Accessor<UsageAccountsResult | undefined>
  usageSpend: Accessor<UsageSpendResult | undefined>
  usageHistory: Accessor<UsageHistoryResult | undefined>
  usageLoading: Accessor<boolean>
  /** Whether an action on the highlighted row waits, because the screen does not show what the person chose yet. */
  usageWaits: Accessor<boolean>
  usageFailure: Accessor<UsageReadFailure | undefined>
  /** The highlighted row of a tab. Each tab keeps its own. */
  selectedIn: (view: UsageModalView) => UsageItem
  selectSpendRow: (row: SpendRow) => void
  /** The range that names the numbers on screen, or the chosen one while its numbers are being read. */
  usageSpendRange: Accessor<UsageHistoryRange>
  usageHistoryRange: Accessor<UsageHistoryRange>
  usageShowDetailMetrics: Accessor<boolean>
  resetAttempt: Accessor<UsageResetAttempt>
  beginApplyReset: () => void
  confirmApplyReset: () => void
  cancelApplyReset: () => void
  scrolls: { readonly [View in UsageModalView]: ModalScrollController }
}

function usageScope(sessionId: string | undefined): RuntimeAuthStatusScope {
  return sessionId === undefined ? { kind: "defaults" } : { kind: "session", sessionId }
}

/** What the newest attempt of `held` came to, or undefined when it answered. */
function unansweredOf(held: Held<unknown>): Unanswered | undefined {
  return held.kind === "ready" ? held.newer : held.kind === "idle" ? undefined : held
}

/** One selectable row: an account, a model of an account in Spend, or the Spend total, which has neither. */
export interface UsageItem { readonly sourceId?: string; readonly model?: string }
const MODEL_MARK = "\0"
const itemKey = ({ sourceId = "", model }: UsageItem): string => model === undefined ? sourceId : `${sourceId}${MODEL_MARK}${model}`

/** A chosen range. Each choice is a new one, so the range of a failed read can be chosen again. */
interface RangeChoice { readonly range: UsageHistoryRange; readonly choice: number }
const nextChoice = (range: UsageHistoryRange) => ({ choice }: RangeChoice): RangeChoice => ({ range, choice: choice + 1 })

export function useUsageModal(deps: UsageModalDeps): UsageModalHook {
  const [open, setOpen] = createSignal(false)
  const [view, setView] = createSignal<UsageModalView>("accounts")
  const [spendChoice, setSpendChoice] = createSignal<RangeChoice>({ range: "Month", choice: 0 })
  const [historyChoice, setHistoryChoice] = createSignal<RangeChoice>({ range: "24h", choice: 0 })
  const [showDetailMetrics, setShowDetailMetrics] = createSignal(false)
  const [resetAttempt, setResetAttempt] = createSignal<UsageResetAttempt>({ kind: "idle" })
  /** The provider check or the ledger check that runs or failed. */
  const [check, setCheck] = createSignal<Unanswered>()

  // ── The readings ────────────────────────────────────────────────

  const profileId = createMemo(() => currentOf(deps.auth())?.value.profile.id)
  const scopeKey = createMemo(() => `${deps.foregroundId() ?? ""}/${profileId() ?? ""}`)
  /** Reads one tab while it is the chosen one. A tab that the person left keeps its content for the return. */
  function readingOfView<Result extends UsageResult>(of: UsageModalView, query: (scope: RuntimeAuthStatusScope) => Promise<Result>) {
    return createReading<UsageReading<Result>>(deps.client, () => {
      if (!open()) return undefined
      const scope = usageScope(deps.foregroundId())
      const initialProfile = profileId()
      const auth = deps.auth()
      const read = async (): Promise<UsageReading<Result>> => {
        if (auth.kind === "failed") throw auth.cause
        const result = await query(scope)
        if (result.profileId !== initialProfile) throw new Error("The profile changed while usage was read.")
        return { scope, result }
      }
      const waitsForTurn = view() !== of || (initialProfile === undefined && auth.kind !== "failed")
      const chosen = of === "spend" ? spendChoice() : of === "history" ? historyChoice() : undefined
      return { key: scopeKey(), revision: chosen && `${chosen.range}/${chosen.choice}`, read: waitsForTurn ? undefined : read }
    })
  }
  const readings = {
    accounts: readingOfView("accounts", (scope) => deps.client.query({ type: "usage.accounts", scope, freshnessMs: USAGE_FRESHNESS_MS })),
    spend: readingOfView("spend", (scope) => deps.client.query({ type: "usage.spend", scope, range: untrack(spendChoice).range })),
    history: readingOfView("history", (scope) => deps.client.query({ type: "usage.history", scope, range: untrack(historyChoice).range })),
  }
  const heldIn = (of: UsageModalView): Held<UsageReading> => readings[of].held()
  const accounts = () => shownOf(readings.accounts.held())?.result
  const spend = () => shownOf(readings.spend.held())?.result
  const history = () => shownOf(readings.history.held())?.result

  const shownView = createMemo<UsageModalView>((previous) => {
    const chosen = heldIn(view())
    const answered = chosen.kind === "failed" || currentOf(chosen) !== undefined
    return answered || heldIn(previous).kind !== "ready" ? view() : previous
  }, "accounts")
  const body = createMemo<Held<unknown>>(() => {
    const held = heldIn(shownView())
    return held.kind === "ready" ? { ...held, newer: undefined } : held
  })
  /** The range that names what a tab shows. Numbers that outlive a failed read of another range keep their own name. */
  const rangeOf = (held: Held<UsageReading<UsageSpendResult | UsageHistoryResult>>, chosen: UsageHistoryRange): UsageHistoryRange =>
    unansweredOf(held)?.kind === "reading" ? chosen : shownOf(held)?.result.range ?? chosen
  const spendRange = () => rangeOf(readings.spend.held(), spendChoice().range)
  const historyRange = () => rangeOf(readings.history.held(), historyChoice().range)
  /** Whether the screen shows what the person chose: the tab, the scope and the range. */
  const matches = createMemo(() => {
    const result = currentOf(heldIn(view()))?.value.result
    if (result === undefined || shownView() !== view()) return false
    return result.kind === "usage.accounts" || result.range === (result.kind === "usage.spend" ? spendChoice() : historyChoice()).range
  })
  /** Whether content of another choice stands in while the chosen one is read, so actions on it wait. */
  const waits = () => !matches() && unansweredOf(heldIn(view()))?.kind === "reading"
  const actionsWait = () => waits() || currentOf(heldIn(view())) === undefined
  // The ledger moves every few seconds while a chat runs, so a reread of what the person chose says nothing by itself.
  const loading = () => check()?.kind === "reading" || waits()
  const failure = createMemo((): UsageReadFailure | undefined => {
    const own = unansweredOf(heldIn(view()))
    const said = check() ?? (own?.kind === "failed" && matches() ? DELAYED : own)
    return said?.kind === "failed" ? { kind: "failed", cause: errorMessage(said.cause) } : said?.kind === "delayed" ? { kind: "delayed" } : undefined
  })

  // ── The highlights ──────────────────────────────────────────────

  /** The account that the person last chose or acted on. A tab that opens for the first time starts on it. */
  let chosenAccount: string | undefined
  function createSelection(items: Accessor<readonly UsageItem[]>) {
    const list = createKeyedListSelection(() => items().map(itemKey), {
      initial: () => {
        const accountItems = items().filter(({ sourceId }) => sourceId !== undefined)
        const account = accountItems.find(({ sourceId }) => sourceId === chosenAccount) ?? accountItems[0]
        return account && itemKey(account)
      },
      parent: (key) => key.split(MODEL_MARK)[0],
    })
    const selected = createMemo((): UsageItem => items()[list.cursor()] ?? {})
    return { items, list, selected }
  }
  const selections = {
    accounts: createSelection(() => accounts()?.sources ?? []),
    spend: createSelection(createMemo(() => { const result = spend(); return result ? spendRows(result) : [] })),
    history: createSelection(() => history()?.sources ?? []),
  }
  const scrolls = { accounts: createModalScrollController(), spend: createModalScrollController(), history: createModalScrollController() }
  const selectedIn = (of: UsageModalView): UsageItem => selections[of].selected()
  function choose(of: UsageModalView, item: UsageItem): void {
    chosenAccount = item.sourceId
    selections[of].list.choose(itemKey(item))
  }
  /** An action makes the highlighted account the person's choice, whether it runs or only confirms the highlight. */
  function claim(of: UsageModalView): boolean {
    chosenAccount = selectedIn(of).sourceId
    return selections[of].list.claim()
  }
  function moveSelection(delta: -1 | 1): void {
    const { items, list } = selections[view()]
    const next = items()[list.cursor() + delta]
    if (next === undefined) return
    if (view() === "spend") choose("spend", next)
    else if (next.sourceId !== undefined) setSelectedSourceId(next.sourceId)
  }
  function setSelectedSourceId(sourceId: string): void {
    const of = view()
    if (resetAttempt().kind === "busy" || shownView() !== of) return
    if (sourceId !== selectedIn(of).sourceId) scrolls[of].reset()
    choose(of, { sourceId })
  }

  // ── The checks ──────────────────────────────────────────────────

  let entry: ModalHandle | undefined
  let checkTimer: ReturnType<typeof setInterval> | undefined
  let polling = false
  let checkRun = 0
  let modalGeneration = 0
  /** Asks the runtime to check the providers, and reads the chosen tab again when it did. */
  async function checkProviders(mutation: { readonly type: "usage.open"; readonly scope: RuntimeAuthStatusScope; readonly freshnessMs: number } | { readonly type: "usage.refresh"; readonly scope: RuntimeAuthStatusScope }): Promise<void> {
    const run = ++checkRun
    setCheck(READING)
    try {
      const answer = await deps.client.dispatch(mutation)
      if (run !== checkRun) return
      if (!answer.ok) throw new Error(answer.error)
      const read = view()
      await readings[read].refresh()
      const unanswered = unansweredOf(heldIn(read))
      // A tab or range that the person chose meanwhile leaves a newer read running, or none, and that reading speaks for
      // itself. Nothing would end a check that took its state from it.
      if (run === checkRun) setCheck(unanswered?.kind === "reading" ? undefined : unanswered)
    } catch (cause) {
      if (run === checkRun) setCheck(failedReading(cause))
    }
  }
  const ledgerWatch = createUsageLedgerWatch()
  /** Reads the chosen tab again when the ledger moved. It never reports a failure of its own: a failed check only says
   *  that the reading can be behind. */
  async function checkRecorded(): Promise<void> {
    const of = view()
    const held = heldIn(of)
    const shown = currentOf(held)?.value.result
    const newest = unansweredOf(held)?.kind
    if (!open() || polling || loading() || resetAttempt().kind === "busy") return
    if (newest === "reading" || (newest !== "failed" && shown === undefined)) return
    const scope = usageScope(deps.foregroundId())
    const stale = () => view() !== of || heldIn(of) !== held || loading()
    polling = true
    try {
      const ledger = await deps.client.query({ type: "usage.metadata", scope })
      if (stale() || ledger.profileId !== profileId()) return
      if (check()?.kind === "delayed") setCheck(undefined)
      if (!ledgerWatch.asksRead(ledger, newest === "failed" ? undefined : shown)) return
      // How the read before this one ended says nothing about this one.
      if (newest === "failed") setCheck(undefined)
      await readings[of].refresh()
    } catch {
      if (!stale() && check() === undefined) setCheck(DELAYED)
    } finally { polling = false }
  }
  function refreshUsage(): void {
    if (!open() || check()?.kind === "reading" || resetAttempt().kind === "busy") return
    if (profileId() === undefined) void readings[view()].refresh()
    else void checkProviders({ type: "usage.refresh", scope: usageScope(deps.foregroundId()) })
  }

  // ── The choices ─────────────────────────────────────────────────

  /** A new choice is read by itself, so how an earlier check ended says nothing about it. A running check goes on. */
  function clearSettledCheck(): void { if (check()?.kind !== "reading") setCheck(undefined) }
  function setUsageView(next: UsageModalView): void {
    if (next === view() || resetAttempt().kind === "busy") return
    chosenAccount ??= selectedIn(view()).sourceId
    clearSettledCheck()
    setView(next)
  }
  function setSpendRange(range: UsageHistoryRange): void {
    if (view() !== "spend" || shownView() !== "spend") return
    clearSettledCheck()
    setSpendChoice(nextChoice(range))
  }
  function setHistoryRange(range: UsageHistoryRange): void {
    if (view() !== "history" || shownView() !== "history") return
    clearSettledCheck()
    setHistoryChoice(nextChoice(range))
  }

  // ── The banked reset ────────────────────────────────────────────

  function beginApplyReset(): void {
    const reviewed = currentOf(readings.accounts.held())?.value
    const source = reviewed?.result.sources.find(({ sourceId }) => sourceId === selectedIn("accounts").sourceId)
    const selected = source?.kind === "subscription" ? source.bankedResets?.credits[0] : undefined
    if (view() !== "accounts" || !matches() || resetAttempt().kind !== "idle" || !reviewed || !source || !selected || usageResetWaits(reviewed.result, source) || !claim("accounts")) return
    setResetAttempt({ kind: "reviewing", sourceId: source.sourceId, authorityIncarnation: reviewed.result.authorityIncarnation, revision: reviewed.result.revision, scope: reviewed.scope, selected, logicalKey: crypto.randomUUID(), modalGeneration })
  }
  function cancelApplyReset(): void { if (resetAttempt().kind === "reviewing") setResetAttempt({ kind: "idle" }) }
  function confirmApplyReset(): void {
    const attempt = resetAttempt()
    if (attempt.kind !== "reviewing") return
    const reviewedIn = scopeKey()
    setResetAttempt({ ...attempt, kind: "busy", message: undefined })
    void (async () => {
      let result: UsageApplyResetResult | undefined
      let problem: string | undefined
      try {
        result = await deps.client.dispatch({ type: "usage.apply_reset", scope: attempt.scope, sourceId: attempt.sourceId, authorityIncarnation: attempt.authorityIncarnation, revision: attempt.revision, redeemRequestId: attempt.logicalKey })
      } catch (cause) { problem = errorMessage(cause) }
      const live = () => open() && modalGeneration === attempt.modalGeneration && scopeKey() === reviewedIn
      try {
        const refreshed = await deps.client.dispatch({ type: "usage.refresh", scope: attempt.scope })
        if (!refreshed.ok) throw new Error(refreshed.error)
        if (live()) {
          await readings.accounts.refresh()
          const unanswered = unansweredOf(readings.accounts.held())
          if (unanswered !== undefined) throw unanswered.kind === "failed" ? unanswered.cause : new Error("the connection was lost")
          setCheck(undefined)
        }
      } catch (cause) { problem ??= `Usage refresh failed: ${errorMessage(cause)}` }
      const applied = result?.kind === "reset" || result?.kind === "alreadyRedeemed"
      const kept = result?.kind === "nothingToReset" ? "Nothing to reset · banked reset kept" : result?.kind === "noCredit" ? "That reset is no longer available" : "Usage changed underneath · review again"
      if (!live()) {
        // The view that asked is gone, so the outcome has no other place.
        const unknown = result === undefined || result.kind === "uncertain"
        deps.showToast({ message: applied ? "Banked reset applied" : unknown ? "The banked reset could not be confirmed. Open Usage to see it." : kept, variant: applied ? "success" : "warning" })
        return
      }
      if (problem !== undefined) { setResetAttempt({ ...attempt, kind: "reviewing", message: problem }); return }
      if (result?.kind === "uncertain") { setResetAttempt({ ...attempt, kind: "reviewing", message: "The reset result could not be confirmed. Retry uses the same request." }); return }
      setResetAttempt({ kind: "idle", outcome: { sourceId: attempt.sourceId, message: applied ? "Banked reset applied · usage refreshed" : kept, applied } })
    })()
  }
  function moveRange(range: UsageHistoryRange, delta: -1 | 1): UsageHistoryRange {
    const index = USAGE_HISTORY_RANGES.indexOf(range)
    return USAGE_HISTORY_RANGES[(index + delta + USAGE_HISTORY_RANGES.length) % USAGE_HISTORY_RANGES.length] ?? "24h"
  }
  /** The keys that act on the content, which take nothing while another tab's content stands in. */
  function handleContentKey(key: string): boolean {
    const of = view()
    if (shownView() !== of) return false
    if (key === "pageup" || key === "pagedown") { scrolls[of].pageBy(key === "pageup" ? -1 : 1); return true }
    if (key === "up" || key === "down" || key === "k" || key === "j") { moveSelection(key === "up" || key === "k" ? -1 : 1); return true }
    if (key === "c" && of !== "spend") {
      setShowDetailMetrics((visible) => !visible)
      if (of === "accounts") scrolls.accounts.reset()
      return true
    }
    if ((key === "left" || key === "right") && of !== "accounts") {
      const delta = key === "left" ? -1 : 1
      if (of === "spend") setSpendRange(moveRange(spendRange(), delta))
      else setHistoryRange(moveRange(historyRange(), delta))
      return true
    }
    if (!USAGE_SUBMIT_KEYS.has(key) || of === "history") return false
    if (of === "accounts") beginApplyReset()
    else openSpendAccount()
    return true
  }
  function openSpendAccount(): void {
    if (actionsWait()) return
    const { sourceId } = selectedIn("spend")
    const account = currentOf(readings.spend.held())?.value.result.sources.find((source) => source.sourceId === sourceId)
    if (!account?.active || !claim("spend")) return
    if (account.sourceId !== selectedIn("accounts").sourceId) scrolls.accounts.reset()
    choose("accounts", { sourceId: account.sourceId })
    setUsageView("accounts")
  }
  function handleKey(event: ListModalKeyEvent, back?: () => void): void {
    const key = event.name.toLowerCase()
    if (key === "escape") { event.preventDefault?.(); if (resetAttempt().kind === "reviewing") cancelApplyReset(); else if (resetAttempt().kind !== "busy") closeUsageModal(); return }
    if (resetAttempt().kind === "busy") { event.preventDefault?.(); return }
    if (resetAttempt().kind === "reviewing") { event.preventDefault?.(); if (USAGE_SUBMIT_KEYS.has(key)) confirmApplyReset(); return }
    if (back && key === "left" && view() === "accounts") { event.preventDefault?.(); back(); return }
    if (key === "a" || key === "s" || key === "h") { event.preventDefault?.(); setUsageView(key === "a" ? "accounts" : key === "s" ? "spend" : "history"); return }
    if (key === "tab") { event.preventDefault?.(); setUsageView(view() === "accounts" ? "spend" : view() === "spend" ? "history" : "accounts"); return }
    if (key === "r") { event.preventDefault?.(); refreshUsage(); return }
    if (handleContentKey(key)) event.preventDefault?.()
  }

  function closeUsageModal(): void { if (resetAttempt().kind !== "busy") entry?.close() }
  function openUsageModal(push?: ModalContext["push"]): void {
    entry?.close()
    modalGeneration += 1
    batch(() => {
      setView(deps.initialView ?? "accounts"); setSpendChoice(nextChoice("Month")); setHistoryChoice(nextChoice("24h"))
      setShowDetailMetrics(false); setResetAttempt({ kind: "idle" })
    })
    chosenAccount = undefined
    for (const { list } of Object.values(selections)) list.reset()
    for (const scroll of Object.values(scrolls)) scroll.reset()
    const back = push ? closeUsageModal : undefined
    const handle = (push ?? deps.modal.replace)(() => deps.renderModal(back), {
      onKey: event => handleKey(event, back),
      onClose: () => {
        if (entry !== handle) return
        clearInterval(checkTimer)
        entry = undefined
        modalGeneration += 1
        setOpen(false)
      },
    })
    entry = handle
    setOpen(true)
    checkTimer = setInterval(() => { void checkRecorded() }, 2_000)
  }
  // Each opening, and each scope that the open modal comes to, starts one provider check. The recorded reading shows
  // first, because the check can take seconds. A reset that was reviewed for another scope never applies to this one.
  createEffect(on(() => open() ? scopeKey() : undefined, (key) => {
    checkRun += 1
    setCheck(undefined)
    setResetAttempt({ kind: "idle" })
    if (key !== undefined && profileId() !== undefined) void checkProviders({ type: "usage.open", scope: usageScope(deps.foregroundId()), freshnessMs: USAGE_FRESHNESS_MS })
  }))
  onCleanup(() => { entry?.close(); checkRun += 1; for (const scroll of Object.values(scrolls)) scroll.detach() })
  return {
    openUsageModal, closeUsageModal, refreshUsage, setUsageView,
    setSelectedSourceId, setSpendRange, setHistoryRange, beginApplyReset, confirmApplyReset, cancelApplyReset,
    usageView: view, usageShownView: shownView, usageBody: body, usageAccounts: accounts, usageSpend: spend, usageHistory: history,
    usageLoading: loading, usageWaits: actionsWait, usageFailure: failure, selectedIn, selectSpendRow: (row) => { if (view() === "spend" && shownView() === "spend") choose("spend", row) },
    usageSpendRange: spendRange, usageHistoryRange: historyRange, usageShowDetailMetrics: showDetailMetrics,
    resetAttempt, scrolls,
  }
}
