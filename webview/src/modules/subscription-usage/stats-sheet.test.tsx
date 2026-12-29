import assert from "node:assert/strict"
import { test } from "node:test"
import { jest } from "bun:test"

import type { UsageSessionStats, UsageAccountsResult } from "../../../../src/protocol/modules/subscription-usage.js"
import { loadStatsRenderFixture } from "./stats-render-test-loader.js"
import { loadSemanticRowsFixture } from "../../test-support/semantic-rows-loader-fixture.js"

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
    assert.match(mounted.text(), /Could not read stats: Stats read failed/)
    assert.match(mounted.text(), /Retry/)
    assert.ok(mounted.text().includes(new Date(1).toLocaleTimeString()))
    assert.equal(mounted.rowText("comparison-model · medium"), "comparison-model · medium18.2 avg tok/s")
    fail = false
    speedValue = 30
    counters = 250
    mounted.refresh()
    await mounted.settle()
    assert.equal(requested.length, 3)
    assert.doesNotMatch(mounted.text(), /Could not read stats/)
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
