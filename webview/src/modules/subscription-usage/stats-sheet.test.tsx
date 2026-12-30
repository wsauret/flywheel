import assert from "node:assert/strict"
import { test } from "node:test"
import { jest } from "bun:test"

import type { UsageSessionStats, UsageStatsReading, UsageAccountsResult } from "../../../../src/protocol/modules/subscription-usage.js"
import { loadStatsRenderFixture } from "./stats-render-test-loader.js"
import { loadSemanticRowsFixture } from "../../test-support/rows/semantic-rows-loader-fixture.js"

function stats(sessionId: string): UsageSessionStats {
  const summary = { attempts: 2, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true, tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 150 }, estimatedBilledUsd: 0.25, includedValueUsd: 0, priceUnavailable: false }
  const totals = { outputTokens: 100, durationMs: 5000, measuredRequests: 2, unmeasuredRequests: 1, measuredBlocks: 2, excludedBlocks: 1, averageTokensPerSecond: 20 }
  return {
    sessionId, asOf: 1, partial: false, descendantCount: 1,
    direct: summary, descendants: summary, totals: summary, models: [{ ...summary, model: "reported-model" }], tools: [{ name: "read", calls: 1, errors: 0, blocked: 0, cancelled: 0, interrupted: 0, stopped: 0 }],
    ownRequests: [{ ...summary, purpose: "session-title" }],
    generation: { basis: "O200kBase", totals, coverageComplete: false, models: [
      { ...totals, model: "comparison-model", reasoningEffort: "medium", averageTokensPerSecond: 18.24 },
      { ...totals, model: "comparison-model", reasoningEffort: "high", averageTokensPerSecond: 24.56 },
    ] },
  }
}

test("Stats keeps verified costs in place as a poll supplies the breakdown", async () => {
  const fixture = await loadStatsRenderFixture()
  jest.useFakeTimers()
  let answer: UsageStatsReading = { sessionId: "session-a", asOf: 1, loading: true }
  const mounted = fixture.mountStatsBudget(async () => answer)
  try {
    await mounted.settle()
    assert.match(mounted.text(), /Loading statistics/)
    assert.doesNotMatch(mounted.text(), /\$0|Requests|No models|No tools|not measured/)
    assert.equal(mounted.elements().filter(node => node.tag === "details").length, 0)
    answer = { ...answer, updating: true, budget: { totalCost: 3, totalBilledCost: 1, totalTokens: 1234, priceUnavailable: false } }
    jest.advanceTimersByTime(5_000)
    await mounted.settle()
    assert.match(mounted.text(), /1,234 tokens/)
    assert.match(mounted.text(), /Loading details…/)
    assert.match(mounted.text(), /Updating totals…/)
    assert.match(mounted.text(), /\$1\.00.*~\$2\.00/)
    const costs = mounted.elements().find(node => node.properties.class === "usage-costs")
    assert.ok(costs)
    answer = stats("session-a")
    jest.advanceTimersByTime(5_000)
    await mounted.settle()
    assert.ok(mounted.elements().includes(costs))
    assert.match(mounted.text(), /Requests/)
    assert.doesNotMatch(mounted.text(), /Loading details|Updating totals/)
    assert.equal(mounted.elements().filter(node => node.tag === "details").length, 2)
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("Stats keeps every row in place through a refresh but clears the readings while another session loads", async () => {
  const fixture = await loadStatsRenderFixture()
  jest.useFakeTimers()
  const pending = Promise.withResolvers<UsageSessionStats>()
  let held = Promise.resolve()
  let fail = false
  let speedValue = 18.24
  let counters = 100
  const requested: string[] = []
  const mounted = fixture.mountStatsBudget(async (sessionId) => {
    requested.push(sessionId)
    if (sessionId === "session-b") return pending.promise
    await held
    if (fail) throw new Error("Stats read failed")
    const value = stats(sessionId)
    return { ...value, ownRequests: value.ownRequests.map(own => ({ ...own, attempts: counters })), totals: { ...value.totals, tokens: { ...value.totals.tokens, input: counters } }, models: value.models.map(model => ({ ...model, tokens: { ...model.tokens, input: counters } })), tools: value.tools.map(tool => ({ ...tool, calls: counters })), generation: { ...value.generation, models: value.generation.models.map((row, index) => index === 0 ? { ...row, averageTokensPerSecond: speedValue } : row) } }
  })
  try {
    await mounted.settle()
    assert.deepEqual(requested, ["session-a"])
    assert.match(mounted.text(), /This session with its subagents and workflows/)
    assert.equal(mounted.rowText("comparison-model · medium"), "comparison-model · medium18.2 avg tok/s")
    assert.equal(mounted.rowText("comparison-model · high"), "comparison-model · high24.6 avg tok/s")
    assert.match(mounted.text(), /2 measured requests · 1 unmeasured request · 1 excluded output block/)
    assert.match(mounted.text(), /Older requests may have no measurements\./)
    assert.match(mounted.text(), /O200kBase comparison tokens for streamed text and tool arguments, not billed tokens\./)
    assert.match(mounted.text(), /Money spent/)
    assert.match(mounted.text(), /Subagents and workflows/)
    assert.match(mounted.text(), /Sent by Flywheel/)
    assert.match(mounted.text(), /Sent by Flywheel, included above/)
    assert.equal(mounted.rowText("Titles"), "Titles100 requests · $0.25")
    const titles = mounted.row("Titles")
    const details = mounted.elements().find(node => node.tag === "details")
    const speed = mounted.row("comparison-model · medium")
    const input = mounted.row("Input")
    const text = (node: ReturnType<typeof mounted.elements>[number]): string => `${node.text ?? ""}${node.children.map(text).join("")}`
    const model = mounted.elements().find(node => node.properties.class === "usage-detail-group" && text(node).startsWith("reported-model"))
    const tool = mounted.row("Calls")?.parent
    const modelInput = model?.children.find(node => node.properties.class === "sheet-row" && text(node).startsWith("Input"))
    const calls = mounted.row("Calls")
    assert.deepEqual(mounted.elements().filter(node => node.tag === "summary").map(text), ["Models1", "Tools1"])
    assert.ok(details && titles && speed && input && model && tool && modelInput && calls)
    details.properties.open = true
    fail = true
    jest.advanceTimersByTime(5_000)
    await mounted.settle()
    assert.match(mounted.text(), /Not updated: Stats read failed/)
    assert.match(mounted.text(), /Retry/)
    assert.equal(mounted.rowText("comparison-model · medium"), "comparison-model · medium18.2 avg tok/s")
    fail = false
    speedValue = 30
    counters = 250
    mounted.refresh()
    await mounted.settle()
    assert.equal(requested.length, 3)
    assert.doesNotMatch(mounted.text(), /Not updated/)
    assert.ok(mounted.elements().includes(details))
    assert.equal(mounted.row("comparison-model · medium"), speed)
    assert.equal(mounted.rowText("comparison-model · medium"), "comparison-model · medium30.0 avg tok/s")
    assert.equal(details.properties.open, true)
    for (const node of [titles, input, model, tool, modelInput, calls]) assert.ok(mounted.elements().includes(node))
    assert.equal(mounted.rowText("Titles"), "Titles250 requests · $0.25")
    assert.equal(mounted.rowText("Input"), "Input250 tokens, 0.0% from cache")
    assert.equal(mounted.rowText("Calls"), "Calls250")
    assert.match(text(modelInput), /250/)

    const shown = mounted.elements()
    assert.doesNotMatch(mounted.text(), /Refresh|Retry|Last reading/)
    const release = Promise.withResolvers<void>()
    held = release.promise
    jest.advanceTimersByTime(5_000)
    await mounted.settle()
    assert.ok(mounted.elements().every((node, index) => node === shown[index]))
    release.resolve()
    await mounted.settle()
    assert.equal(requested.length, 4)

    mounted.setSession("session-b")
    assert.doesNotMatch(mounted.text(), /comparison-model|30\.0 avg tok\/s/)
    pending.resolve({ ...stats("session-b"), ownRequests: [], generation: {
      basis: "O200kBase", coverageComplete: false, models: [],
      totals: { outputTokens: 0, durationMs: 0, measuredRequests: 0, unmeasuredRequests: 2, measuredBlocks: 0, excludedBlocks: 1, averageTokensPerSecond: null },
    } })
    await mounted.settle()
    assert.doesNotMatch(mounted.text(), /Sent by Flywheel/)
    assert.equal(mounted.rowText("Token speed"), "Token speednot measured")
    assert.doesNotMatch(mounted.text(), /O200kBase/)
    assert.doesNotMatch(mounted.text(), /0\.0 avg tok\/s|comparison-model/)
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("Stats keeps its empty lines through an equal reading and replaces one when its first row arrives", async () => {
  const fixture = await loadStatsRenderFixture()
  jest.useFakeTimers()
  let tools: UsageSessionStats["tools"] = []
  const mounted = fixture.mountStatsBudget(async sessionId => ({ ...stats(sessionId), models: [], tools }))
  try {
    await mounted.settle()
    const lines = () => mounted.elements().filter(node => /^No (models|tools) recorded$/.test(node.textContent) && node.tag !== undefined)
    const before = lines()
    assert.equal(before.length, 2)
    jest.advanceTimersByTime(5_000)
    await mounted.settle()
    assert.deepEqual(lines(), before)
    tools = stats("session-a").tools
    jest.advanceTimersByTime(5_000)
    await mounted.settle()
    assert.deepEqual(lines(), before.slice(0, 1))
    assert.equal(mounted.rowText("Calls"), "Calls1")
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("usage refresh keeps the open account and its focused control while reading its new label", async () => {
  const { mountSemanticRows } = await loadSemanticRowsFixture<typeof import("./semantic-rows-fixture.js")>(new URL("semantic-rows-fixture.tsx", import.meta.url))
  const initial: UsageAccountsResult = { kind: "usage.accounts", profileId: "personal", authorityIncarnation: "authority", revision: 1, generation: 1, asOf: 1, sources: [{ sourceId: "account", providerId: "openai_api", label: "Account", active: true, kind: "metered", spendMode: "direct_api", activity: { state: "ledger-unavailable" } }] }
  let current = initial
  const metadata = () => ({ ok: true, usage: { profileId: current.profileId, authorityIncarnation: current.authorityIncarnation, revision: current.revision, generation: current.generation, asOf: current.asOf } }) as const
  const mounted = mountSemanticRows("accounts", {}, { queries: { "usage.accounts": () => current }, mutations: { "usage.open": metadata, "usage.refresh": metadata } })
  const settle = async () => { for (let index = 0; index < 20; index++) await Promise.resolve() }
  try {
    await settle()
    const account = mounted.elements().find(node => node.properties.class === "sheet-row sheet-row-button")
    assert.ok(account)
    const open = account.properties.onClick
    if (typeof open === "function") open()
    account.focus()
    const detail = mounted.elements().find(node => node.properties.class === "usage-detail")
    assert.ok(detail)
    current = { ...initial, asOf: 2, sources: current.sources.map(source => ({ ...source, label: "Current account", activity: { state: "available", startMs: 0, endMs: 100, trackingStartMs: 0, partial: false, incomplete: false, attempts: 7, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true, tokens: { input: 200, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 250 }, estimatedBilledUsd: 3, includedValueUsd: 0, priceUnavailable: false } })) }
    const refresh = mounted.button("Refresh")?.properties.onClick
    if (typeof refresh === "function") refresh()
    await settle()
    assert.ok(mounted.elements().includes(account))
    assert.ok(mounted.elements().includes(detail))
    assert.equal(account.ownerDocument.activeElement, account)
    assert.match(mounted.text(), /Current account/)
    assert.doesNotMatch(mounted.text(), /Usage ledger unavailable/)
    assert.match(mounted.text(), /3\.00/)
  } finally { mounted.dispose() }
})

test("Stats keeps its rows and open sections while another session is read, with every value busy", async () => {
  const fixture = await loadStatsRenderFixture()
  const reads = new Map<string, PromiseWithResolvers<UsageSessionStats>>()
  const mounted = fixture.mountStatsBudget((sessionId) => {
    const read = Promise.withResolvers<UsageSessionStats>()
    reads.set(sessionId, read)
    return read.promise
  })
  // The first session also misses usage, prices and tools, which says nothing about the next one.
  const counted = (sessionId: string, input: number): UsageSessionStats => { const value = stats(sessionId); return { ...value, totals: { ...value.totals, tokens: { ...value.totals.tokens, input } } } }
  const lacking = (value: UsageSessionStats): UsageSessionStats => ({ ...value, partial: true, tools: [], totals: { ...value.totals, priceUnavailable: true }, models: value.models.map(model => ({ ...model, priceUnavailable: true })) })
  const statements = [/Some usage is missing/, /Some prices are unavailable/, /Price unavailable/, /Some output could not be timed/, /No tools recorded/]
  try {
    reads.get("session-a")!.resolve(lacking(counted("session-a", 777_123)))
    await mounted.settle()
    for (const statement of statements) assert.match(mounted.text(), statement)
    const input = mounted.row("Input")
    const sections = mounted.elements().filter(node => node.tag === "details")
    assert.ok(input && sections.length === 2)
    sections[0]!.properties.open = true
    // A busy reading is a mark over the room of its text, which the stylesheet hides from everyone.
    const busy = () => mounted.elements().filter(node => node.properties.class === "usage-held")
    const lines = () => mounted.elements().filter(node => node.tag !== undefined && !busy().some(mark => mark.contains(node))).length
    const before = lines()
    const value = mounted.rowText("Input")!.slice("Input".length)
    const coverage = mounted.elements().find(node => node.properties.class === "usage-summary" && /2 measured requests/.test(node.textContent))
    assert.ok(coverage)
    const sentence = coverage.textContent
    mounted.setSession("session-b")
    await mounted.settle()
    assert.equal(mounted.row("Input"), input)
    assert.equal(mounted.rowText("Input"), "Input…")
    assert.ok(mounted.elements().some(node => node.properties.class === "sheet-row-value" && node.properties["aria-busy"] === true && input.contains(node)))
    assert.doesNotMatch(mounted.text(), /777|\d+ (measured|unmeasured)|\$0|reported-model|comparison-model|18\.2|read\b/, "no reading of the session that was left shows")
    for (const statement of statements) assert.doesNotMatch(mounted.text(), statement)
    assert.equal(lines(), before, "every row keeps its place")
    assert.equal(busy().find(mark => input.contains(mark))?.properties["data-held"], value, "the room of a value is the room of its text")
    assert.equal(coverage.textContent, "…")
    assert.equal(busy().find(mark => coverage.contains(mark))?.properties["data-held"], sentence)
    mounted.setSession("session-c")
    reads.get("session-b")!.resolve(counted("session-b", 888_123))
    await mounted.settle()
    assert.equal(mounted.rowText("Input"), "Input…", "the answer of a session that was passed over is dropped")
    reads.get("session-c")!.resolve(counted("session-c", 999_123))
    await mounted.settle()
    assert.equal(mounted.row("Input"), input)
    assert.match(mounted.rowText("Input")!, /999/)
    assert.deepEqual(busy(), [], "an answer leaves no text of the session before it")
    assert.ok(sections[0]!.isConnected && sections[0]!.properties.open === true)
    mounted.setSession("session-d")
    reads.get("session-d")!.reject(new Error("Stats read failed"))
    await mounted.settle()
    assert.equal(mounted.row("Input"), undefined)
    assert.match(mounted.text(), /Could not read the stats: Stats read failed/)
    mounted.elements().find(node => node.tag === "button" && node.textContent === "Retry")!.click()
    await mounted.settle()
    assert.match(mounted.text(), /Stats read failed/, "the reason stays while its Retry reads")
    mounted.setSession("session-e")
    await mounted.settle()
    assert.doesNotMatch(mounted.text(), /Stats read failed/, "the reason belongs to the session whose read failed")
    assert.match(mounted.text(), /Reading…/)
  } finally { mounted.dispose() }
})

test("Stats keeps another session's values busy on a return to a session whose poll was still running", async () => {
  const fixture = await loadStatsRenderFixture()
  jest.useFakeTimers()
  const reads: PromiseWithResolvers<UsageSessionStats>[] = []
  const mounted = fixture.mountStatsBudget(() => {
    const read = Promise.withResolvers<UsageSessionStats>()
    reads.push(read)
    return read.promise
  })
  const answer = async (sessionId: string, input: number) => {
    const value = stats(sessionId)
    reads.at(-1)!.resolve({ ...value, totals: { ...value.totals, tokens: { ...value.totals.tokens, input } } })
    await mounted.settle()
  }
  try {
    await answer("session-a", 111)
    jest.advanceTimersByTime(5_000); await mounted.settle()
    assert.equal(reads.length, 2)
    assert.match(mounted.rowText("Input")!, /111/, "a poll runs in silence")
    mounted.setSession("session-b"); await mounted.settle()
    await answer("session-b", 222)
    assert.match(mounted.rowText("Input")!, /222/)
    mounted.setSession("session-a"); await mounted.settle()
    assert.equal(mounted.rowText("Input"), "Input…")
    assert.doesNotMatch(mounted.text(), /222/)
    await answer("session-a", 333)
    assert.match(mounted.rowText("Input")!, /333/)
  } finally { mounted.dispose(); jest.useRealTimers() }
})

test("a poll of Stats that fails or repeats a failure moves no row and swaps no words", async () => {
  const fixture = await loadStatsRenderFixture()
  jest.useFakeTimers()
  let answer: () => Promise<UsageSessionStats> = async () => { throw new Error("Stats read failed") }
  let reads = 0
  const mounted = fixture.mountStatsBudget(() => { reads++; return answer() })
  const poll = async (next: typeof answer) => { answer = next; jest.advanceTimersByTime(5_000); await mounted.settle() }
  const never = Promise.withResolvers<UsageSessionStats>()
  try {
    await mounted.settle()
    const words = mounted.elements().findLast(node => node.tag !== undefined && /Stats read failed/.test(node.textContent) && node.tag !== "button")
    assert.ok(words)
    await poll(() => never.promise)
    assert.ok(words.isConnected, "a silent read says nothing before it answers")
    assert.doesNotMatch(mounted.text(), /Reading…/)
    never.reject(new Error("Stats read failed")); await mounted.settle()
    assert.match(mounted.text(), /Stats read failed/)
    await poll(async () => stats("session-a"))
    const input = mounted.row("Input")
    assert.ok(input)
    const above = () => { const rows = input.parentNode!.children; return rows.slice(0, rows.indexOf(input)) }
    const before = above()
    await poll(async () => { throw new Error("Stats read failed") })
    assert.match(mounted.text(), /Not updated: Stats read failed/)
    assert.ok(above().length === before.length && above().every((node, index) => node === before[index]), "a failure takes no room above the rows")
    const held = Promise.withResolvers<UsageSessionStats>()
    await poll(() => held.promise)
    assert.match(mounted.text(), /Not updated: Stats read failed/)
    assert.doesNotMatch(mounted.text(), /Updating…/)
    const started = reads
    mounted.refresh()
    jest.advanceTimersByTime(5_000)
    await mounted.settle()
    assert.equal(reads, started, "Retry and the timer share the outstanding read")
    held.resolve(stats("session-a")); await mounted.settle()
    assert.doesNotMatch(mounted.text(), /Not updated/)
    assert.equal(mounted.row("Input"), input)
  } finally { mounted.dispose(); jest.useRealTimers() }
})
