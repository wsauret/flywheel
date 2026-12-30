import assert from "node:assert/strict"
import { test } from "node:test"
import { jest } from "bun:test"

import type { UsageAccountsResult, UsageMutationResult, UsageSpendResult } from "../../../../src/protocol/modules/subscription-usage.js"
import { usageAccounts, usageMetric, usageSpend } from "../../../../tests/unit/tui/usage-fixtures.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"

const fixture: Promise<typeof import("./usage-render-fixture.js")> = buildMemoryHostFixture(new URL("usage-render-fixture.tsx", import.meta.url))
type SpendSources = Extract<NonNullable<UsageAccountsResult["sources"][number]["observation"]>, { state: "supported" }>["spendSources"]
const time = new Date(usageAccounts.asOf).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })

test("Usage updates the rendered allowance and its color in place", async () => {
  const { mountUsageSheet } = await fixture
  const account = usageAccounts.sources[0]
  if (account?.kind !== "subscription" || account.observation.state !== "supported") throw new Error("Expected a supported subscription")
  const observation = account.observation
  const reading = (fraction: number): UsageAccountsResult => ({ ...usageAccounts, sources: [{
    ...account, observation: { ...observation, metrics: [usageMetric("primary_window", "5-hour limit", fraction)] },
  }] })
  let current = reading(0.999)
  jest.useFakeTimers()
  let reads = 0
  let spendReads = 0
  const mounted = mountUsageSheet({
    accounts: async () => { reads++; return current },
    spend: async () => { spendReads++; return { ...usageSpend, revision: current.revision } },
    metadata: async () => ({ ...current, kind: "usage.metadata" as const }),
  })
  try {
    await mounted.settle()
    const row = mounted.row("ChatGPT Work")
    assert.ok(row)
    assert.doesNotMatch(row.textContent, /work@example\.com/)
    const click = row.properties.onClick
    if (typeof click !== "function") throw new TypeError("Expected the account to open")
    click()
    const elements = () => mounted.elements()
    const detail = () => elements().find((node) => node.properties.class === "usage-metric-reading")
    const bar = () => elements().find((node) => node.properties.role === "progressbar")
    const metric = detail()
    const progress = bar()
    assert.ok(metric && progress)
    assert.match(mounted.text(), /Through Flywheel: 950 tokens, ~\$21\.00 at API prices/)
    assert.doesNotMatch(mounted.text(), /Provider allowance|Current usage windows/)
    assert.equal(metric.textContent, "<100% used")
    assert.deepEqual(metric.properties.classList, { "tone-plain": true })
    assert.equal(progress.properties["aria-valuenow"], 99.9)

    const before = reads
    jest.advanceTimersByTime(5_000); await mounted.settle()
    assert.equal(reads, before)
    current = { ...reading(1), revision: current.revision + 1, sources: [...reading(1).sources, { ...account, sourceId: "second", label: "Personal", identity: "home@example.com" }] }
    jest.advanceTimersByTime(5_000); await mounted.settle()
    assert.equal(reads, before + 1)
    assert.equal(mounted.row("ChatGPT Work"), row)
    assert.equal(detail(), metric)
    assert.equal(bar(), progress)
    assert.match(row.textContent, /100% used/)
    assert.match(row.textContent, /work@example\.com/)
    assert.equal(metric.textContent, "100% used")
    assert.deepEqual(metric.properties.classList, { "tone-error": true })
    assert.equal(progress.properties["aria-valuenow"], 100)
    mounted.choose("Usage view", "Spend"); await mounted.settle()
    const beforeRefresh = spendReads
    current = { ...reading(0.5), revision: current.revision + 1 }
    jest.advanceTimersByTime(5_000); await mounted.settle()
    assert.equal(reads, before + 1)
    assert.equal(spendReads, beforeRefresh + 1)
    mounted.choose("Usage view", "Accounts"); await mounted.settle()
    assert.equal(reads, before + 2)
    assert.match(mounted.row("ChatGPT Work")!.textContent, /50% used/)
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("Usage waits for the next lane for its first reading and keeps that reading through failed or delayed refreshes", async () => {
  const { mountUsageSheet, laneLost } = await fixture
  let read: () => Promise<UsageAccountsResult> = async () => { throw laneLost() }
  const mounted = mountUsageSheet({ accounts: () => read() })
  try {
    await mounted.settle()
    assert.deepEqual(mounted.status(), { text: "Reading…", warn: false })
    assert.doesNotMatch(mounted.text(), /lane closed/)
    read = async () => usageAccounts
    mounted.openLane(); await mounted.settle()
    assert.deepEqual(mounted.status(), { text: `As of ${time}`, warn: false })
    assert.match(mounted.text(), /ChatGPT Work/)
    read = async () => { throw new Error("Usage ledger is locked") }
    mounted.refresh(); await mounted.settle()
    assert.deepEqual(mounted.status(), { text: `As of ${time} · refresh failed`, warn: true })
    assert.match(mounted.text(), /ChatGPT Work/)
    read = async () => { throw laneLost() }
    mounted.refresh(); await mounted.settle()
    assert.deepEqual(mounted.status(), { text: `As of ${time} · update delayed`, warn: false })
    read = async () => usageAccounts
    mounted.refresh(); await mounted.settle()
    assert.deepEqual(mounted.status(), { text: `As of ${time}`, warn: false })
  } finally { mounted.dispose() }
})

test("Usage reads a provider check as a refresh, keeps the reading when the check fails or is refused, and recovers on the next lane", async () => {
  const { mountUsageSheet, laneLost, checked } = await fixture
  let answer: () => Promise<UsageMutationResult> = async () => checked
  const mounted = mountUsageSheet({ accounts: async () => usageAccounts, check: () => answer() })
  try {
    await mounted.settle()
    const held = Promise.withResolvers<UsageMutationResult>()
    answer = () => held.promise
    mounted.refresh(); await mounted.settle()
    assert.deepEqual(mounted.status(), { text: "Refreshing…", warn: false })
    held.reject(new Error("Provider check failed")); await mounted.settle()
    assert.deepEqual(mounted.status(), { text: `As of ${time} · refresh failed`, warn: true })
    answer = async () => ({ ok: false, error: "Usage is not available for this profile" })
    mounted.refresh(); await mounted.settle()
    assert.deepEqual(mounted.status(), { text: `As of ${time} · refresh failed`, warn: true })
    assert.match(mounted.text(), /ChatGPT Work/)
    answer = async () => { throw laneLost() }
    mounted.refresh(); await mounted.settle()
    assert.deepEqual(mounted.status(), { text: `As of ${time} · update delayed`, warn: false })
    answer = async () => checked
    mounted.openLane(); await mounted.settle()
    assert.deepEqual(mounted.status(), { text: `As of ${time}`, warn: false })
  } finally { mounted.dispose() }
})

test("Usage keeps the spend reading of the earlier range when a new range fails, names its range, and reads either range again on a tap", async () => {
  const { mountUsageSheet } = await fixture
  let spend: () => Promise<UsageSpendResult> = async () => usageSpend
  let reads = 0
  const mounted = mountUsageSheet({ accounts: async () => usageAccounts, spend: () => { reads += 1; return spend() } })
  try {
    await mounted.settle()
    mounted.choose("Usage view", "Spend"); await mounted.settle()
    assert.match(mounted.text(), /\$5\.85/)
    const model = mounted.elements().find(node => node.tag === "summary" && node.textContent.includes("gpt-5-mini"))
    assert.ok(model?.parent)
    model.parent.properties.open = true
    assert.match(model.parent.textContent, /700 input, 0.0% from cache, 0 cached, 700 uncached/)
    spend = async () => { throw new Error("Usage ledger is locked") }
    mounted.choose("Spend range", "7d"); await mounted.settle()
    assert.deepEqual(mounted.status(), { text: `As of ${time} · refresh failed`, warn: true })
    assert.match(mounted.text(), /\$5\.85/)
    assert.equal(mounted.chosen("Spend range"), "Month")
    // The range on screen is a choice again while the chosen range failed: a tap on it reads it.
    spend = async () => ({ ...structuredClone(usageSpend), sources: usageSpend.sources.map(source => ({ ...source, models: source.models.map(row => ({ ...row, attempts: 9 })) })) })
    const before = reads
    mounted.choose("Spend range", "Month"); await mounted.settle()
    assert.equal(reads, before + 1)
    assert.ok(mounted.elements().includes(model))
    assert.equal(model.parent.properties.open, true)
    assert.match(model.parent.textContent, /9 requests/)
    assert.deepEqual(mounted.status(), { text: `As of ${time}`, warn: false })
    assert.equal(mounted.chosen("Spend range"), "Month")
    spend = async () => { throw new Error("Usage ledger is locked") }
    mounted.choose("Spend range", "7d"); await mounted.settle()
    assert.equal(mounted.chosen("Spend range"), "Month")
    spend = async () => ({ ...usageSpend, range: "7d" })
    mounted.choose("Spend range", "7d"); await mounted.settle()
    assert.deepEqual(mounted.status(), { text: `As of ${time}`, warn: false })
    assert.equal(mounted.chosen("Spend range"), "7d")
  } finally { mounted.dispose() }
})

test("Usage names the cause of an initial failure without showing the stack", async () => {
  const { mountUsageSheet } = await fixture
  const failed = mountUsageSheet({ accounts: async () => { throw new Error("Usage ledger is locked\n    at read (ledger.ts:1)") } })
  try {
    await failed.settle()
    assert.deepEqual(failed.status(), { text: "Could not read usage", warn: true })
    assert.match(failed.text(), /Usage ledger is locked/)
    assert.doesNotMatch(failed.text(), /ledger\.ts/)
  } finally { failed.dispose() }
})

test("Usage keeps the pay-per-use line of an API key through an equal reading and replaces it with a balance", async () => {
  const { mountUsageSheet } = await fixture
  const account = usageAccounts.sources.find(source => source.kind === "metered")
  assert.ok(account)
  const reading = (revision: number, spendSources: SpendSources): UsageAccountsResult => ({ ...usageAccounts, revision, sources: [{
    ...structuredClone(account), observation: { state: "supported", providerStatus: "ok", observedAtMs: usageAccounts.asOf, metrics: [], spendSources },
  }] })
  let current = reading(usageAccounts.revision, [])
  let reads = 0
  const mounted = mountUsageSheet({ accounts: async () => { reads += 1; return current } })
  const reread = async (next: UsageAccountsResult) => {
    const before = reads
    current = next
    mounted.refresh(); await mounted.settle()
    assert.ok(reads > before)
  }
  try {
    await mounted.settle()
    const click = mounted.row("OpenAI API")?.properties.onClick
    if (typeof click !== "function") throw new TypeError("Expected the account to open")
    click()
    const line = mounted.elements().find(node => node.properties.class === "usage-summary" && node.textContent === "Pay per use, no plan limit")
    assert.ok(line)
    await reread(reading(current.revision + 1, []))
    assert.ok(mounted.elements().includes(line), "an equal reading must not replace the line")
    await reread(reading(current.revision + 1, [{ kind: "prepaid", availability: "empty" }]))
    assert.match(mounted.text(), /No balance left/)
    assert.doesNotMatch(mounted.text(), /Pay per use, no plan limit/)
  } finally { mounted.dispose() }
})
