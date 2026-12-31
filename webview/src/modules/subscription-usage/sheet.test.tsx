import assert from "node:assert/strict"
import { test } from "node:test"
import { jest } from "bun:test"

import type { UsageAccountsResult, UsageMutationResult, UsageSpendResult } from "../../../../src/protocol/modules/subscription-usage.js"
import { usageAccounts, usageHistory, usageMetric, usageSpend } from "../../../../tests/unit/tui/usage-fixtures.js"
import { buildMemoryHostFixture } from "../../test-support/budget-render-test-loader.js"

const fixture: Promise<typeof import("./usage-render-fixture.js")> = buildMemoryHostFixture(new URL("usage-render-fixture.tsx", import.meta.url))
type SpendSources = Extract<NonNullable<UsageAccountsResult["sources"][number]["observation"]>, { state: "supported" }>["spendSources"]
const readAt = new Date(usageAccounts.asOf)
const time = `${readAt.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${readAt.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`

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
    assert.equal(row.properties["aria-expanded"], false)
    click()
    assert.equal(row.properties["aria-expanded"], true)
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
    assert.deepEqual(mounted.status(), { text: "Updating…", warn: false })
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

/** Whether nothing around a node hides it. */
const visible = (node: { readonly properties: { readonly [name: string]: unknown }; readonly parent?: unknown } | undefined): boolean => {
  for (let at: unknown = node; typeof at === "object" && at !== null; at = "parent" in at ? at.parent : undefined) {
    if ("properties" in at && typeof at.properties === "object" && at.properties !== null && "hidden" in at.properties && at.properties.hidden === true) return false
  }
  return node !== undefined
}

test("a Usage view keeps the last one on screen until it is read, and a return finds its open rows and its place", async () => {
  const { mountUsageSheet } = await fixture
  const spend = [Promise.withResolvers<UsageSpendResult>(), Promise.withResolvers<UsageSpendResult>()]
  let reads = 0
  const mounted = mountUsageSheet({ accounts: async () => usageAccounts, spend: () => spend[reads++]!.promise })
  try {
    await mounted.settle()
    const account = mounted.row("ChatGPT Work")
    const body = mounted.elements().find(node => String(node.properties.class).includes("sheet-body"))
    assert.ok(account && body && typeof body.properties.onScroll === "function")
    const scrollTo = (top: number) => { body.scrollTop = top; if (typeof body.properties.onScroll === "function") body.properties.onScroll() }
    scrollTo(300)
    mounted.choose("Usage view", "Spend"); await mounted.settle()
    assert.equal(mounted.chosen("Usage view"), "Spend", "the chosen view shows at once")
    assert.ok(account.isConnected && visible(account), "the accounts stay until the spend is read")
    assert.equal(body.scrollTop, 300)
    assert.deepEqual(mounted.status(), { text: "Reading…", warn: false })
    spend[0]!.resolve(usageSpend); await mounted.settle()
    assert.ok(!visible(account))
    assert.equal(body.scrollTop, 0)
    const model = mounted.elements().find(node => node.tag === "details" && node.textContent.includes("gpt-5-mini"))
    assert.ok(model && visible(model))
    model.properties.open = true
    scrollTo(20)
    mounted.choose("Usage view", "Accounts"); await mounted.settle()
    assert.equal(mounted.row("ChatGPT Work"), account, "the view is not built again")
    assert.ok(visible(account) && !visible(model))
    assert.equal(body.scrollTop, 300)
    // The return shows the held spend while the new read runs.
    mounted.choose("Usage view", "Spend"); await mounted.settle()
    assert.equal(reads, 2)
    assert.ok(model.isConnected && visible(model) && model.properties.open === true)
    assert.equal(body.scrollTop, 20)
  } finally { mounted.dispose() }
})

test("a Usage view that cannot be read takes the last one's place with the reason and Retry", async () => {
  const { mountUsageSheet } = await fixture
  let spend: () => Promise<UsageSpendResult> = async () => { throw new Error("Usage ledger is locked") }
  const mounted = mountUsageSheet({ accounts: async () => usageAccounts, spend: () => spend() })
  try {
    await mounted.settle()
    mounted.choose("Usage view", "Spend"); await mounted.settle()
    assert.ok(!visible(mounted.row("ChatGPT Work")))
    assert.match(mounted.text(), /Could not read usage: Usage ledger is locked/)
    spend = async () => usageSpend
    mounted.clickButton(["Retry"]); await mounted.settle()
    assert.match(mounted.text(), /\$5\.85/)
  } finally { mounted.dispose() }
})

/** The accounts of the default profile `profileId`: one login, named after it, with a banked reset. */
function accountsOf(profileId: string): UsageAccountsResult {
  const account = usageAccounts.sources[0]
  assert.ok(account?.kind === "subscription")
  return { ...usageAccounts, profileId, sources: [{ ...account, label: `${profileId} login`, bankedResets: { availableCount: 1, credits: [{ title: "Full reset" }] } }] }
}
const checkOf = ({ profileId, authorityIncarnation, revision, generation, asOf }: UsageAccountsResult): UsageMutationResult => ({ ok: true, usage: { profileId, authorityIncarnation, revision, generation, asOf } })

test("a change of the default profile holds its accounts without their actions, shows only the last answer, and removes them when a read fails", async () => {
  const { mountUsageSheet } = await fixture
  jest.useFakeTimers()
  let profile = "home"
  let answer = async () => accountsOf("home")
  const mounted = mountUsageSheet({ accounts: () => answer(), metadata: async () => ({ ...accountsOf(profile), kind: "usage.metadata" }), check: async () => checkOf(accountsOf(profile)) })
  const apply = () => mounted.elements().find(node => node.tag === "button" && node.textContent === "Apply reset")
  const poll = async () => { jest.advanceTimersByTime(5_000); await mounted.settle() }
  try {
    await mounted.settle()
    mounted.row("home login")?.click()
    const held = apply()
    assert.ok(held)
    const work = Promise.withResolvers<UsageAccountsResult>()
    profile = "work"
    answer = () => work.promise
    await poll()
    assert.ok(held.isConnected)
    held.click(); await mounted.settle()
    assert.equal(mounted.asked(), 0, "no question names an account of the profile that was left")
    const lab = Promise.withResolvers<UsageAccountsResult>()
    profile = "lab"
    answer = () => lab.promise
    mounted.refresh(); await mounted.settle()
    work.resolve(accountsOf("work")); await mounted.settle()
    assert.doesNotMatch(mounted.text(), /work login/)
    assert.match(mounted.text(), /home login/)
    lab.resolve(accountsOf("lab")); await mounted.settle()
    assert.match(mounted.text(), /lab login/)
    assert.doesNotMatch(mounted.text(), /home login|work login/)
    apply()?.click(); await mounted.settle()
    assert.equal(mounted.asked(), 1)
    profile = "home"
    answer = async () => { throw new Error("Usage ledger is locked") }
    await poll()
    assert.doesNotMatch(mounted.text(), /lab login/)
    assert.match(mounted.text(), /Could not read usage: Usage ledger is locked/)
    answer = async () => accountsOf("home")
    mounted.clickButton(["Retry"]); await mounted.settle()
    assert.match(mounted.text(), /home login/)
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("accounts wait when another Usage view was answered for another default profile", async () => {
  const { mountUsageSheet } = await fixture
  let profile = "home"
  let answer = async () => accountsOf("home")
  const mounted = mountUsageSheet({ accounts: () => answer(), spend: async () => ({ ...usageSpend, profileId: profile }), check: async () => checkOf(accountsOf(profile)) })
  try {
    await mounted.settle()
    mounted.row("home login")?.click()
    const apply = mounted.elements().find(node => node.tag === "button" && node.textContent === "Apply reset")
    assert.ok(apply)
    profile = "work"
    mounted.choose("Usage view", "Spend"); await mounted.settle()
    assert.match(mounted.text(), /\$5\.85/)
    const late = Promise.withResolvers<UsageAccountsResult>()
    answer = () => late.promise
    mounted.choose("Usage view", "Accounts"); await mounted.settle()
    assert.ok(apply.isConnected)
    apply.click(); await mounted.settle()
    assert.equal(mounted.asked(), 0)
    late.resolve(accountsOf("work")); await mounted.settle()
    assert.match(mounted.text(), /work login/)
  } finally { mounted.dispose() }
})

test("a chat of another profile changes nothing in Usage, which reads the default profile", async () => {
  const { mountUsageSheet } = await fixture
  let reads = 0
  const mounted = mountUsageSheet({ accounts: async () => { reads += 1; return accountsOf("home") }, check: async () => checkOf(accountsOf("home")) })
  try {
    await mounted.settle()
    const before = reads
    const account = mounted.row("home login")
    assert.ok(account)
    mounted.profile("work"); await mounted.settle()
    assert.equal(reads, before)
    assert.ok(account.isConnected)
    account.click()
    mounted.elements().find(node => node.tag === "button" && node.textContent === "Apply reset")?.click(); await mounted.settle()
    assert.equal(mounted.asked(), 1)
  } finally { mounted.dispose() }
})

test("the paid-use words are those of the default profile, and stay with its accounts until the next ones arrive", async () => {
  const { mountUsageSheet } = await fixture
  let answer = async () => accountsOf("home")
  let profile = "home"
  const mounted = mountUsageSheet({ accounts: () => answer(), check: async () => checkOf(accountsOf(profile)) })
  try {
    mounted.profile("chat")
    mounted.defaultProfile("home", "chatgpt:work"); await mounted.settle()
    assert.match(mounted.row("home login")?.textContent ?? "", /Paid use allowed/)
    const work = Promise.withResolvers<UsageAccountsResult>()
    profile = "work"
    answer = () => work.promise
    mounted.defaultProfile("work", "another"); mounted.refresh(); await mounted.settle()
    assert.match(mounted.row("home login")?.textContent ?? "", /Paid use allowed/)
    work.resolve(accountsOf("work")); await mounted.settle()
    assert.doesNotMatch(mounted.row("work login")?.textContent ?? "", /Paid use/)
  } finally { mounted.dispose() }
})

for (const reason of ["ledger", "checking"] as const) test(`accounts that the runtime holds (${reason}) stay, say so, and take no reset until they are confirmed`, async () => {
  const { mountUsageSheet } = await fixture
  const ready = accountsOf("home")
  const [account] = ready.sources
  assert.ok(account?.kind === "subscription" && account.observation.state === "supported")
  const down = { authorityIncarnation: "unavailable", revision: 0 }
  const held: UsageAccountsResult = reason === "ledger" ? { ...ready, ...down, ledgerHeldFrom: ready.asOf } : { ...ready, checking: true, sources: [{ ...account, observation: { ...account.observation, checking: true } }] }
  let current = ready
  jest.useFakeTimers()
  const { profileId, generation, asOf } = ready
  const metadata = async () => ({ kind: "usage.metadata" as const, profileId, generation, asOf, authorityIncarnation: current.authorityIncarnation, revision: current.revision, ...(current.checking ? { checking: current.checking } : {}) })
  const mounted = mountUsageSheet({ accounts: async () => current, metadata, check: async () => checkOf(ready) })
  const poll = async () => { jest.advanceTimersByTime(5_000); await mounted.settle() }
  const apply = () => mounted.elements().find(node => node.tag === "button" && node.textContent === "Apply reset")
  try {
    await mounted.settle()
    mounted.row("home login")?.click()
    const button = apply()
    assert.ok(button)
    current = held
    await poll()
    assert.deepEqual(mounted.status(), { text: `As of ${time} · update delayed`, warn: false })
    assert.equal(apply(), button)
    assert.equal(button.properties["aria-disabled"], true)
    button.click(); await mounted.settle()
    assert.equal(mounted.asked(), 0)
    current = ready
    await poll()
    assert.deepEqual(mounted.status(), { text: `As of ${time}`, warn: false })
    button.click(); await mounted.settle()
    assert.equal(mounted.asked(), 1)
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("History that cannot be read on its first open says why, and is read when the ledger is back", async () => {
  const { mountUsageSheet } = await fixture
  jest.useFakeTimers()
  let down = true
  let reads = 0
  const { profileId, authorityIncarnation, revision, generation, asOf } = usageAccounts
  const mounted = mountUsageSheet({
    accounts: async () => usageAccounts,
    metadata: async () => ({ kind: "usage.metadata", profileId, generation, asOf, ...(down ? { authorityIncarnation: "unavailable", revision: 0 } : { authorityIncarnation, revision }) }),
    history: async () => { reads += 1; if (down) throw new Error("Usage ledger unavailable: file is not a database"); return usageHistory },
  })
  const poll = async () => { jest.advanceTimersByTime(5_000); await mounted.settle() }
  try {
    await mounted.settle()
    mounted.choose("Usage view", "History"); await mounted.settle()
    assert.match(mounted.text(), /Could not read usage: Usage ledger unavailable: file is not a database/)
    await poll(); await poll()
    assert.equal(reads, 1)
    down = false
    await poll()
    assert.equal(reads, 2)
    assert.match(mounted.text(), /Use over time/)
    assert.deepEqual(mounted.status(), { text: `As of ${time}`, warn: false })
  } finally { mounted.dispose(); jest.useRealTimers() }
})
