import { afterEach, describe, expect, it, mock, spyOn } from "bun:test"
import { createMemo, createRoot, createSignal } from "solid-js"
import { spendRows, type UsageAccountsResult, type UsageHistoryResult, type UsageSpendResult, type UsageMetadataResult } from "../../../../../src/protocol/modules/subscription-usage.js"
import type { RuntimeAuthStatusScope } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { RuntimeLaneLost } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import { createModalStack } from "../../../../../src/tui/components/modal-stack.js"
import { useUsageModal, type UsageModalView } from "../../../../../src/tui/modules/subscription-usage/use-usage-modal.js"
import { usageAccounts, usageAuth, usageHistory, usageOpenResult, usageRefreshResult, usageSpend } from "../../usage-fixtures.js"
import type { ToastInput } from "../../../../../src/tui/context/toast.js"
import { currentHeld } from "../../../../helpers/current-held.js"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { fakeFrameHookHost, fakeScrollPart } from "../../../../helpers/scroll-frame-hook.js"

const defaultsScope = { kind: "defaults" } as const
const tick = () => new Promise<void>((resolve) => { setImmediate(resolve) })
const disposers: Array<() => void> = []
afterEach(() => { for (const dispose of disposers.splice(0)) dispose() })

type Query =
  | { readonly type: "usage.metadata"; readonly scope: RuntimeAuthStatusScope }
  | { readonly type: "usage.accounts"; readonly scope: RuntimeAuthStatusScope; readonly freshnessMs?: number }
  | { readonly type: "usage.spend"; readonly scope: RuntimeAuthStatusScope; readonly range?: "24h" | "7d" | "Month" | "All" }
  | { readonly type: "usage.history"; readonly scope: RuntimeAuthStatusScope; readonly range: "24h" | "7d" | "Month" | "All" }
type Result = UsageAccountsResult | UsageSpendResult | UsageHistoryResult | UsageMetadataResult
const usageMetadata: UsageMetadataResult = { ...usageOpenResult.usage, kind: "usage.metadata" }
type Mutation =
  | { readonly type: "usage.open"; readonly scope: RuntimeAuthStatusScope; readonly freshnessMs?: number }
  | { readonly type: "usage.refresh"; readonly scope: RuntimeAuthStatusScope }
  | { readonly type: "usage.apply_reset"; readonly scope: RuntimeAuthStatusScope; readonly sourceId: string; readonly authorityIncarnation: string; readonly revision: number; readonly redeemRequestId: string }

/** Types the answer of a mock that answers several kinds. */
async function answerOf<Kind extends Result["kind"]>(kind: Kind, answer: Promise<Result>): Promise<Extract<Result, { kind: Kind }>> {
  const isKind = (result: Result): result is Extract<Result, { kind: Kind }> => result.kind === kind
  const result = await answer
  if (!isKind(result)) throw new Error(`Expected ${kind}`)
  return result
}

function harness(initialView?: UsageModalView) {
  const modal = createModalStack()
  const [foregroundId, setForegroundId] = createSignal<string>()
  const [profileId, setProfileId] = createSignal("profile")
  const auth = createMemo(() => currentHeld(usageAuth(profileId())))
  const showToast = mock((_toast: ToastInput) => {})
  const dispatch = mock(async (mutation: Mutation): Promise<typeof usageOpenResult | typeof usageRefreshResult | { kind: "reset" }> => mutation.type === "usage.open" ? usageOpenResult : mutation.type === "usage.apply_reset" ? { kind: "reset" } : usageRefreshResult)
  const query = mock(async (request: Query): Promise<Result> => request.type === "usage.metadata" ? usageMetadata : request.type === "usage.accounts" ? usageAccounts : request.type === "usage.spend" ? { ...usageSpend, range: request.range ?? "Month" } : { ...usageHistory, range: request.range })
  const hook = createRoot((rootDispose) => {
    disposers.push(rootDispose)
    const checked = async (request: Mutation) => { const answer = await dispatch(request); if (!("ok" in answer)) throw new Error("Expected a check"); return answer }
    const client = {
      onLane: () => () => {},
      query: runtimeQuery({
        "usage.metadata": (request) => answerOf("usage.metadata", query(request)),
        "usage.accounts": (request) => answerOf("usage.accounts", query(request)),
        "usage.spend": (request) => answerOf("usage.spend", query(request)),
        "usage.history": (request) => answerOf("usage.history", query(request)),
      }),
      dispatch: runtimeDispatch({
        "usage.open": checked,
        "usage.refresh": checked,
        "usage.apply_reset": async (request) => { const answer = await dispatch(request); if (!("kind" in answer)) throw new Error("Expected a reset"); return answer },
      }),
    }
    const usage = useUsageModal({ initialView, modal, renderModal: () => "usage", client, foregroundId, auth, showToast })
    return { ...usage, selectedSourceId: () => usage.selectedIn(usage.usageView()).sourceId, selectedModel: () => usage.selectedIn(usage.usageView()).model }
  })
  return { hook, modal, dispatch, query, showToast, setForegroundId, setProfileId }
}

describe("useUsageModal unified usage protocol", () => {
  it("refreshes recorded activity while open without provider checks or scroll resets", async () => {
    const start = spyOn(globalThis, "setInterval")
    const stop = spyOn(globalThis, "clearInterval")
    const fixture = harness()
    try {
      fixture.hook.openUsageModal(); await tick()
      expect(start).toHaveBeenCalledTimes(1)
      const refresh = start.mock.calls[0]?.[0]
      if (typeof refresh !== "function") throw new TypeError("Missing refresh callback")
      const updated: UsageAccountsResult = { ...usageAccounts, sources: usageAccounts.sources.map((source) => source.activity.state === "available" ? { ...source, activity: { ...source.activity, attempts: 12, includedValueUsd: 53, tokens: { ...source.activity.tokens, total: 9_000 } } } : source) }
      fixture.query.mockClear()
      refresh(); await tick()
      expect(fixture.query.mock.calls).toEqual([[{ type: "usage.metadata", scope: defaultsScope }]])
      fixture.query.mockResolvedValueOnce({ ...usageMetadata, revision: 5 }).mockResolvedValueOnce(updated)
      fixture.dispatch.mockClear()
      refresh(); await tick()
      expect(fixture.hook.usageAccounts()).toEqual(updated)
      expect(fixture.dispatch).not.toHaveBeenCalled()
      fixture.hook.setUsageView("spend"); await tick()
      const scrollTo = mock((_row: number) => {})
      fixture.hook.scrolls.spend.attach(Object.assign(Object.create(null), { ...fakeFrameHookHost(), scrollTop: 4, scrollHeight: 20, viewport: fakeScrollPart({ height: 4 }), scrollBy: () => {}, scrollTo }))
      scrollTo.mockClear()
      const selected = fixture.hook.selectedSourceId()
      const pending = Promise.withResolvers<Result>()
      fixture.query.mockReturnValueOnce(pending.promise)
      fixture.query.mockClear()
      refresh(); refresh()
      expect(fixture.query).toHaveBeenCalledTimes(1)
      fixture.query.mockResolvedValueOnce({ ...usageSpend, estimatedBilledUsd: 42 })
      pending.resolve({ ...usageMetadata, revision: 5 })
      await tick()
      expect(fixture.hook.usageSpend()?.estimatedBilledUsd).toBe(42)
      expect(fixture.hook.selectedSourceId()).toBe(selected)
      expect(scrollTo).not.toHaveBeenCalled()
      fixture.hook.closeUsageModal()
      expect(stop).toHaveBeenCalledWith(start.mock.results[0]?.value)
      fixture.query.mockClear(); refresh(); await tick()
      expect(fixture.query).not.toHaveBeenCalled()
      fixture.hook.openUsageModal(); await tick()
      const late = Promise.withResolvers<Result>()
      fixture.query.mockReturnValueOnce(late.promise)
      refresh()
      fixture.hook.closeUsageModal()
      fixture.hook.openUsageModal(); await tick()
      late.resolve({ ...usageMetadata, revision: 5 }); await tick()
      expect(fixture.hook.usageAccounts()).toEqual(usageAccounts)
      fixture.query.mockResolvedValueOnce({ ...usageMetadata, revision: 5 }).mockResolvedValueOnce(updated)
      refresh(); await tick()
      expect(fixture.hook.usageAccounts()).toEqual(updated)
    } finally { start.mockRestore(); stop.mockRestore() }
  })

  it("notes a failed background check as a delay that the next check clears, under a failed refresh the person started", async () => {
    const start = spyOn(globalThis, "setInterval")
    const fixture = harness()
    try {
      fixture.hook.openUsageModal(); await tick()
      const check = start.mock.calls[0]?.[0]
      if (typeof check !== "function") throw new TypeError("Missing refresh callback")
      fixture.query.mockRejectedValueOnce(new Error("The runtime didn't respond in time."))
      check(); await tick()
      expect(fixture.hook.usageFailure()).toEqual({ kind: "delayed" })
      expect(fixture.hook.usageAccounts()).toEqual(usageAccounts)
      check(); await tick()
      expect(fixture.hook.usageFailure()).toBeUndefined()

      fixture.dispatch.mockRejectedValueOnce(new RuntimeLaneLost(new Error("lane closed")))
      fixture.hook.refreshUsage(); await tick()
      expect(fixture.hook.usageFailure()).toEqual({ kind: "delayed" })
      fixture.dispatch.mockRejectedValueOnce(new Error("provider check failed"))
      fixture.hook.refreshUsage(); await tick()
      expect(fixture.hook.usageFailure()).toEqual({ kind: "failed", cause: "provider check failed" })
      expect(fixture.hook.usageLoading()).toBe(false)
      fixture.query.mockRejectedValueOnce(new Error("The runtime didn't respond in time."))
      check(); await tick(); check(); await tick()
      expect(fixture.hook.usageFailure()).toEqual({ kind: "failed", cause: "provider check failed" })
      fixture.hook.refreshUsage(); await tick()
      expect(fixture.hook.usageFailure()).toBeUndefined()
    } finally { start.mockRestore() }
  })

  it("shows the recorded reading while usage.open checks providers, then the checked reading", async () => {
    const fixture = harness()
    const checked: UsageAccountsResult = { ...usageAccounts, revision: usageAccounts.revision + 1 }
    const opening = Promise.withResolvers<typeof usageOpenResult>()
    fixture.dispatch.mockReturnValueOnce(opening.promise)
    fixture.query.mockResolvedValueOnce(usageAccounts).mockResolvedValueOnce(checked)
    fixture.hook.openUsageModal(); await tick()
    expect(fixture.hook.usageView()).toBe("accounts")
    expect(fixture.dispatch.mock.calls[0]?.[0]).toEqual({ type: "usage.open", scope: defaultsScope, freshnessMs: 300_000 })
    expect(fixture.query.mock.calls[0]?.[0]).toEqual({ type: "usage.accounts", scope: defaultsScope, freshnessMs: 300_000 })
    expect(fixture.hook.selectedSourceId()).toBe("chatgpt:work")
    expect(fixture.hook.usageAccounts()).toEqual(usageAccounts)
    expect(fixture.hook.usageLoading()).toBe(true)
    opening.resolve(usageOpenResult); await tick()
    expect(fixture.hook.usageAccounts()).toEqual(checked)
    expect(fixture.hook.usageLoading()).toBe(false)

    fixture.hook.closeUsageModal()
    const late = Promise.withResolvers<Result>()
    fixture.query.mockReturnValueOnce(late.promise).mockResolvedValueOnce(checked)
    fixture.hook.openUsageModal(); await tick()
    expect(fixture.hook.usageAccounts()).toEqual(checked)
    late.resolve(usageAccounts); await tick()
    expect(fixture.hook.usageAccounts()).toEqual(checked)

    fixture.hook.closeUsageModal()
    fixture.dispatch.mockRejectedValueOnce(new Error("provider check failed"))
    fixture.hook.openUsageModal(); await tick()
    expect(fixture.hook.usageFailure()).toEqual({ kind: "failed", cause: "provider check failed" })
    expect(fixture.hook.usageAccounts()).toEqual(usageAccounts)
  })

  it("shows the checked reading of the view selected while usage.open checks providers", async () => {
    const start = spyOn(globalThis, "setInterval")
    const fixture = harness()
    try {
      const opening = Promise.withResolvers<typeof usageOpenResult>()
      fixture.dispatch.mockReturnValueOnce(opening.promise)
      fixture.hook.openUsageModal(); await tick()
      fixture.hook.setUsageView("spend"); await tick()
      const checking = Promise.withResolvers<Result>()
      fixture.query.mockClear(); fixture.query.mockReturnValueOnce(checking.promise)
      opening.resolve(usageOpenResult); await tick()
      expect(fixture.query.mock.calls).toEqual([[{ type: "usage.spend", scope: defaultsScope, range: "Month" }]])
      expect(fixture.hook.usageLoading()).toBe(true)
      const refresh = start.mock.calls[0]?.[0]
      if (typeof refresh !== "function") throw new TypeError("Missing refresh callback")
      refresh(); await tick()
      expect(fixture.query).toHaveBeenCalledTimes(1)
      checking.resolve({ ...usageSpend, estimatedBilledUsd: 42 }); await tick()
      expect(fixture.hook.usageSpend()?.estimatedBilledUsd).toBe(42)
      expect(fixture.hook.usageLoading()).toBe(false)
    } finally { start.mockRestore() }
  })

  it.each([
    ["another tab is chosen", "accounts", ["s"]],
    ["the person leaves the tab and returns", "accounts", ["s", "a"]],
    ["another range is chosen", "spend", ["right"]],
  ] as const)("ends the refresh when %s during its reread", async (_change, initialView, keys) => {
    const start = spyOn(globalThis, "setInterval")
    const fixture = harness(initialView)
    try {
      fixture.hook.openUsageModal(); await tick()
      const reread = Promise.withResolvers<Result>()
      fixture.query.mockReturnValueOnce(reread.promise)
      fixture.hook.refreshUsage(); await tick()
      for (const name of keys.slice(0, -1)) { fixture.modal.input({ name }); await tick() }
      // The read of the last choice still runs when the older reread ends.
      const chosen = Promise.withResolvers<Result>()
      fixture.query.mockReturnValueOnce(chosen.promise)
      fixture.modal.input({ name: keys.at(-1)! }); await tick()
      reread.resolve(initialView === "spend" ? usageSpend : usageAccounts); await tick()
      chosen.resolve(fixture.hook.usageView() === "accounts" ? usageAccounts : { ...usageSpend, range: fixture.hook.usageSpendRange() }); await tick()
      expect(fixture.hook.usageLoading()).toBe(false)
      expect(fixture.hook.usageFailure()).toBeUndefined()

      const poll = start.mock.calls[0]?.[0]
      if (typeof poll !== "function") throw new TypeError("Missing refresh callback")
      fixture.query.mockClear(); poll(); await tick()
      expect(fixture.query.mock.calls[0]?.[0]).toEqual({ type: "usage.metadata", scope: defaultsScope })
      fixture.dispatch.mockClear(); fixture.modal.input({ name: "r" }); await tick()
      expect(fixture.dispatch.mock.calls).toEqual([[{ type: "usage.refresh", scope: defaultsScope }]])
    } finally { start.mockRestore() }
  })

  it.each(["spend", "history"] as const)("clears a failed refresh when another %s range is chosen, and keeps a running one", async (view) => {
    const fixture = harness(view)
    fixture.hook.openUsageModal(); await tick()
    fixture.dispatch.mockRejectedValueOnce(new Error("provider down"))
    fixture.hook.refreshUsage(); await tick()
    expect(fixture.hook.usageFailure()).toEqual({ kind: "failed", cause: "provider down" })
    fixture.modal.input({ name: "right" }); await tick()
    expect(fixture.hook.usageFailure()).toBeUndefined()

    const refresh = Promise.withResolvers<typeof usageRefreshResult>()
    fixture.dispatch.mockReturnValueOnce(refresh.promise)
    fixture.hook.refreshUsage()
    fixture.modal.input({ name: "right" }); await tick()
    expect(fixture.hook.usageLoading()).toBe(true)
    refresh.resolve(usageRefreshResult); await tick()
    expect(fixture.hook.usageLoading()).toBe(false)
  })

  it("keeps the Spend scroll when the checked reading replaces the recorded one", async () => {
    const fixture = harness("spend")
    const opening = Promise.withResolvers<typeof usageOpenResult>()
    fixture.dispatch.mockReturnValueOnce(opening.promise)
    fixture.hook.openUsageModal(); await tick()
    expect(fixture.hook.usageSpend()).toEqual(usageSpend)
    const scrollTo = mock((_row: number) => {})
    fixture.hook.scrolls.spend.attach(Object.assign(Object.create(null), { ...fakeFrameHookHost(), scrollTop: 4, scrollHeight: 20, viewport: fakeScrollPart({ height: 4 }), scrollBy: () => {}, scrollTo }))
    scrollTo.mockClear()
    fixture.query.mockResolvedValueOnce({ ...usageSpend, estimatedBilledUsd: 42 })
    opening.resolve(usageOpenResult); await tick()
    expect(fixture.hook.usageSpend()?.estimatedBilledUsd).toBe(42)
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it("keeps Spend and History ranges independent when switching views by key", async () => {
    const fixture = harness()
    fixture.hook.openUsageModal(); await tick()
    fixture.modal.input({ name: "down" })
    expect(fixture.hook.selectedSourceId()).toBe("copilot:personal")
    fixture.modal.input({ name: "s" }); await tick()
    expect(fixture.hook.usageView()).toBe("spend")
    expect(fixture.query.mock.calls.at(-1)?.[0]).toEqual({ type: "usage.spend", scope: defaultsScope, range: "Month" })
    fixture.modal.input({ name: "right" }); await tick()
    expect(fixture.hook.usageSpendRange()).toBe("All")
    expect(fixture.hook.usageHistoryRange()).toBe("24h")
    fixture.modal.input({ name: "h" }); await tick()
    expect(fixture.query.mock.calls.at(-1)?.[0]).toEqual({ type: "usage.history", scope: defaultsScope, range: "24h" })
    fixture.modal.input({ name: "right" }); await tick()
    expect(fixture.hook.usageSpendRange()).toBe("All")
    expect(fixture.hook.usageHistoryRange()).toBe("7d")
    fixture.modal.input({ name: "a" }); await tick()
    fixture.modal.input({ name: "tab" }); await tick()
    expect(fixture.hook.usageView()).toBe("spend")
    fixture.modal.input({ name: "tab" }); await tick()
    expect(fixture.hook.usageView()).toBe("history")
    fixture.modal.input({ name: "tab" }); await tick()
    expect(fixture.hook.usageView()).toBe("accounts")
    expect(fixture.modal.stack).toHaveLength(1)
    fixture.modal.input({ name: "escape" })
    expect(fixture.modal.stack).toHaveLength(0)
  })

  it("rejects stale replies from a previous effective profile in Accounts", async () => {
    const fixture = harness()
    const previous = Promise.withResolvers<Result>()
    const current = { ...usageAccounts, profileId: "other" }
    fixture.hook.openUsageModal(); await tick()
    expect(fixture.hook.usageAccounts()).toEqual(usageAccounts)
    fixture.query.mockReturnValueOnce(previous.promise)
    fixture.hook.refreshUsage(); await tick()
    fixture.query.mockResolvedValue(current)
    fixture.setProfileId("other")
    expect(fixture.hook.usageAccounts()).toEqual(usageAccounts)
    await tick()
    expect(fixture.hook.usageAccounts()).toEqual(current)
    previous.resolve(usageAccounts); await tick()
    expect(fixture.hook.usageAccounts()).toEqual(current)
  })

  it("rejects mismatched profile replies from Spend and History", async () => {
    const fixture = harness()
    fixture.hook.openUsageModal(); await tick()
    fixture.query.mockImplementation(async (request) => request.type === "usage.spend" ? { ...usageSpend, profileId: "other" } : { ...usageHistory, profileId: "other" })
    fixture.hook.setUsageView("spend"); await tick()
    expect(fixture.hook.usageSpend()).toBeUndefined()
    fixture.hook.setUsageView("history"); await tick()
    expect(fixture.hook.usageHistory()).toBeUndefined()
  })

  it("moves Spend with up/down and enters Accounts only for active sources", async () => {
    const fixture = harness()
    fixture.hook.openUsageModal(); await tick(); fixture.hook.setUsageView("spend"); await tick()
    fixture.modal.input({ name: "down" })
    expect(fixture.hook.selectedSourceId()).toBe("chatgpt:work")
    expect(fixture.hook.selectedModel()).toBe("gpt-5")
    fixture.modal.input({ name: "j" })
    expect(fixture.hook.selectedModel()).toBe("gpt-4.1")
    fixture.modal.input({ name: "down" })
    expect(fixture.hook.selectedSourceId()).toBe("api:openai")
    expect(fixture.hook.selectedModel()).toBeUndefined()
    const scrollBy = mock((_rows: number) => {})
    fixture.hook.scrolls.spend.attach(Object.assign(Object.create(null), { ...fakeFrameHookHost(), scrollTop: 0, scrollHeight: 20, viewport: fakeScrollPart({ height: 4 }), scrollBy, scrollTo: () => {} }))
    fixture.modal.input({ name: "pagedown" }); fixture.modal.input({ name: "pageup" })
    expect(scrollBy.mock.calls).toEqual([[4], [-4]])
    for (let i = 0; i < 5; i++) fixture.modal.input({ name: "down" })
    expect(fixture.hook.selectedSourceId()).toBe("legacy:inactive")
    fixture.modal.input({ name: "return" }); await tick()
    expect(fixture.hook.usageView()).toBe("spend")
    fixture.modal.input({ name: "up" }); fixture.modal.input({ name: "return" }); await tick()
    expect(fixture.hook.usageView()).toBe("accounts")
    expect(fixture.hook.selectedSourceId()).toBe("api:openai")
  })

  it("returns to Settings with Left from accounts but keeps the date controls in spend and history", async () => {
    const fixture = harness()
    const settings = fixture.modal.replace(() => "settings")
    fixture.hook.openUsageModal(fixture.modal.push)
    await tick()
    for (const key of ["s", "h"]) {
      fixture.modal.input({ name: key })
      fixture.modal.input({ name: "left" })
      expect(settings.isTop()).toBe(false)
    }
    fixture.modal.input({ name: "a" })
    fixture.modal.input({ name: "left" })
    expect(settings.isTop()).toBe(true)
  })

  it("opens the account of a selected model as the person's choice, so its next Enter acts", async () => {
    const fixture = harness("spend")
    fixture.hook.openUsageModal(); await tick()
    fixture.modal.input({ name: "down" })
    expect([fixture.hook.selectedSourceId(), fixture.hook.selectedModel()]).toEqual(["chatgpt:work", "gpt-5"])
    fixture.modal.input({ name: "return" }); await tick()
    expect([fixture.hook.usageView(), fixture.hook.selectedSourceId()]).toEqual(["accounts", "chatgpt:work"])
    fixture.modal.input({ name: "return" })
    expect(fixture.hook.resetAttempt()).toMatchObject({ kind: "reviewing", sourceId: "chatgpt:work" })
  })

  /** Every view holds the same two accounts. */
  function twoAccounts(initialView?: UsageModalView) {
    const fixture = harness(initialView)
    const history = { ...usageHistory, sources: [...usageHistory.sources, { ...usageHistory.sources[0]!, sourceId: "api:openai", label: "OpenAI API" }] }
    fixture.query.mockImplementation(async (request) => request.type === "usage.metadata" ? usageMetadata : request.type === "usage.history" ? history : request.type === "usage.spend" ? usageSpend : usageAccounts)
    const press = async (name: string) => { fixture.modal.input({ name }); await tick() }
    const selected = () => [fixture.hook.usageView(), fixture.hook.selectedSourceId(), fixture.hook.selectedModel()]
    const spendRow = (sourceId: string | undefined, model?: string) => {
      const row = spendRows(usageSpend).find((candidate) => candidate.sourceId === sourceId && candidate.model === model)
      if (!row) throw new Error("Missing Spend row")
      fixture.hook.selectSpendRow(row)
    }
    return { ...fixture, press, selected, spendRow }
  }

  it.each([["h", "history"], ["tab", "history"], ["a", "accounts"]])("keeps the account of a model row when %s opens a view for the first time", async (key, view) => {
    const t = twoAccounts("spend")
    t.hook.openUsageModal(); await tick()
    t.spendRow("api:openai", "o3")
    expect(t.selected()).toEqual(["spend", "api:openai", "o3"])
    await t.press(key)
    expect(t.selected()).toEqual([view, "api:openai", undefined])
  })

  it("keeps the first highlighted account in a view that orders the accounts differently", async () => {
    const t = twoAccounts()
    t.hook.openUsageModal(); await tick()
    t.query.mockResolvedValue({ ...usageSpend, sources: usageSpend.sources.toReversed() })
    await t.press("s")
    expect(t.selected()).toEqual(["spend", "chatgpt:work", undefined])
  })

  it.each([["a model", "chatgpt:work", "gpt-5"], ["the total", undefined, undefined], ["an account that Accounts does not hold", "legacy:inactive", undefined]])("acts on the first Enter in Accounts after %s was selected in Spend", async (_row, sourceId, model) => {
    for (const opened of ["accounts", "spend"] as const) {
      const t = twoAccounts(opened)
      t.hook.openUsageModal(); await tick()
      await t.press("s")
      t.spendRow(sourceId, model)
      await t.press("a")
      expect(t.selected()).toEqual(["accounts", "chatgpt:work", undefined])
      await t.press("return")
      expect(t.hook.resetAttempt(), opened).toMatchObject({ kind: "reviewing", sourceId: "chatgpt:work" })
    }
  })

  it("returns to the chosen account after a view that does not hold it", async () => {
    const t = twoAccounts()
    t.hook.openUsageModal(); await tick()
    t.hook.setSelectedSourceId("copilot:personal")
    await t.press("h")
    expect(t.selected()).toEqual(["history", "chatgpt:work", undefined])
    await t.press("a")
    expect(t.selected()).toEqual(["accounts", "copilot:personal", undefined])
  })

  it("still only confirms the neighbour of a removed account after a view change", async () => {
    const t = twoAccounts()
    const [work, ...others] = usageAccounts.sources
    const first = { ...work!, sourceId: "chatgpt:gone" }
    t.query.mockResolvedValue({ ...usageAccounts, sources: [first, work!, ...others] })
    t.hook.openUsageModal(); await tick()
    expect(t.selected()).toEqual(["accounts", "chatgpt:gone", undefined])
    t.query.mockResolvedValue(usageAccounts)
    t.hook.refreshUsage(); await tick()
    expect(t.selected()).toEqual(["accounts", "chatgpt:work", undefined])
    t.query.mockResolvedValue(usageHistory)
    await t.press("h")
    t.query.mockResolvedValue(usageAccounts)
    await t.press("a")
    await t.press("return")
    expect(t.hook.resetAttempt().kind).toBe("idle")
    await t.press("return")
    expect(t.hook.resetAttempt()).toMatchObject({ kind: "reviewing", sourceId: "chatgpt:work" })
  })
  it("pages the selected Account without moving the source", async () => {
    const fixture = harness()
    const scrollBy = mock((_rows: number) => {})
    const renderable: Parameters<typeof fixture.hook.scrolls.accounts.attach>[0] = Object.assign(Object.create(null), { ...fakeFrameHookHost(), scrollTop: 0, scrollHeight: 20, viewport: fakeScrollPart({ height: 4 }), scrollBy, scrollTo: () => {} })
    fixture.hook.openUsageModal(); await tick(); fixture.hook.scrolls.accounts.attach(renderable)
    fixture.modal.input({ name: "pagedown" }); fixture.modal.input({ name: "pageup" })
    expect(scrollBy.mock.calls).toEqual([[4], [-4]])
    expect(fixture.hook.selectedSourceId()).toBe("chatgpt:work")
  })

  it("resets the selected Account when detail metrics are toggled", async () => {
    const fixture = harness()
    const scrollTo = mock((_row: number) => {})
    const renderable: Parameters<typeof fixture.hook.scrolls.accounts.attach>[0] = Object.assign(Object.create(null), { ...fakeFrameHookHost(), scrollTop: 4, scrollHeight: 20, viewport: fakeScrollPart({ height: 4 }), scrollBy: () => {}, scrollTo })
    fixture.hook.openUsageModal(); await tick(); fixture.hook.scrolls.accounts.attach(renderable); scrollTo.mockClear()
    expect(fixture.hook.usageShowDetailMetrics()).toBe(false)
    fixture.modal.input({ name: "c" })
    expect(fixture.hook.usageShowDetailMetrics()).toBe(true)
    fixture.modal.input({ name: "c" })
    expect(fixture.hook.usageShowDetailMetrics()).toBe(false)
    expect(scrollTo.mock.calls).toEqual([[0], [0]])
  })

  it("keeps the Account and its scroll at either end of vertical navigation", async () => {
    const fixture = harness()
    const scrollTo = mock((_row: number) => {})
    const renderable: Parameters<typeof fixture.hook.scrolls.accounts.attach>[0] = Object.assign(Object.create(null), { ...fakeFrameHookHost(), scrollTop: 0, scrollHeight: 20, viewport: fakeScrollPart({ height: 4 }), scrollBy: () => {}, scrollTo })
    fixture.hook.openUsageModal(); await tick(); fixture.hook.scrolls.accounts.attach(renderable); scrollTo.mockClear()
    fixture.modal.input({ name: "up" })
    expect(fixture.hook.selectedSourceId()).toBe("chatgpt:work")
    expect(scrollTo).not.toHaveBeenCalled()
    fixture.hook.setSelectedSourceId("anthropic:old")
    expect(scrollTo.mock.calls).toEqual([[0]])
    fixture.modal.input({ name: "down" })
    expect(fixture.hook.selectedSourceId()).toBe("anthropic:old")
    expect(scrollTo).toHaveBeenCalledTimes(1)
  })

  it("refreshes the active view and keeps the selected source", async () => {
    const fixture = harness()
    fixture.hook.openUsageModal(); await tick(); fixture.hook.setSelectedSourceId("api:openai"); fixture.hook.setUsageView("spend"); await tick()
    fixture.query.mockClear(); fixture.dispatch.mockClear(); fixture.hook.refreshUsage(); await tick()
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "usage.refresh", scope: defaultsScope }]])
    expect(fixture.query.mock.calls[0]?.[0]).toEqual({ type: "usage.spend", scope: defaultsScope, range: "Month" })
    expect(fixture.hook.selectedSourceId()).toBe("api:openai")
  })

  it("moves History source selection with j and Up", async () => {
    const fixture = harness()
    const second = { ...usageHistory.sources[0]!, sourceId: "copilot:personal", label: "Copilot Personal" }
    fixture.query.mockImplementation(async (request) => request.type === "usage.history" ? { ...usageHistory, sources: [...usageHistory.sources, second] } : request.type === "usage.spend" ? usageSpend : usageAccounts)
    fixture.hook.openUsageModal(); await tick(); fixture.hook.setUsageView("history"); await tick()
    fixture.modal.input({ name: "j" })
    expect(fixture.hook.selectedSourceId()).toBe("copilot:personal")
    fixture.modal.input({ name: "up" })
    expect(fixture.hook.selectedSourceId()).toBe("chatgpt:work")
  })

  it("applies one confirmed banked reset and blocks closing until it settles", async () => {
    const fixture = harness()
    const settings = fixture.modal.replace(() => "settings")
    const pending = Promise.withResolvers<{ kind: "reset" }>()
    fixture.hook.openUsageModal(fixture.modal.push); await tick()
    expect(settings.isOpen()).toBe(true)
    fixture.modal.input({ name: "enter" })
    expect(fixture.hook.resetAttempt().kind).toBe("reviewing")
    fixture.dispatch.mockClear()
    fixture.dispatch.mockReturnValueOnce(pending.promise)
    fixture.modal.input({ name: "enter" })
    expect(fixture.hook.resetAttempt().kind).toBe("busy")
    expect(fixture.dispatch.mock.calls).toEqual([[{
      type: "usage.apply_reset", scope: defaultsScope, sourceId: "chatgpt:work",
      authorityIncarnation: usageAccounts.authorityIncarnation, revision: usageAccounts.revision,
      redeemRequestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    }]])
    fixture.hook.closeUsageModal(); fixture.modal.input({ name: "escape" })
    expect(fixture.modal.stack).toHaveLength(2)
    pending.resolve({ kind: "reset" }); await tick()
    expect(fixture.hook.resetAttempt()).toEqual({ kind: "idle", outcome: { sourceId: "chatgpt:work", message: "Banked reset applied · usage refreshed", applied: true } })
    fixture.modal.input({ name: "escape" })
    expect(settings.isTop()).toBe(true)
    fixture.hook.openUsageModal()
    expect(settings.isOpen()).toBe(false)
  })

  it.each(["closes the modal", "opens another chat"])("reports the outcome of a running banked reset when the person %s", async (change) => {
    const fixture = harness()
    const pending = Promise.withResolvers<{ kind: "reset" }>()
    fixture.hook.openUsageModal(); await tick()
    fixture.modal.input({ name: "enter" })
    fixture.dispatch.mockReturnValueOnce(pending.promise)
    fixture.modal.input({ name: "enter" })
    if (change === "closes the modal") fixture.modal.clear()
    else fixture.setForegroundId("session-b")
    await tick()
    expect(fixture.showToast).not.toHaveBeenCalled()
    pending.resolve({ kind: "reset" }); await tick()
    expect(fixture.showToast.mock.calls).toEqual([[{ message: "Banked reset applied", variant: "success" }]])
  })

  it("reloads an open modal for a foreground scope change", async () => {
    const fixture = harness()
    fixture.hook.openUsageModal(); await tick(); fixture.query.mockClear()
    fixture.setForegroundId("session-b"); await tick()
    expect(fixture.query.mock.calls[0]?.[0]).toEqual({ type: "usage.accounts", scope: { kind: "session", sessionId: "session-b" }, freshnessMs: 300_000 })
  })
})