/** @jsxImportSource @opentui/solid */
import { arriving } from "../../../../../src/protocol/runtime/reading.js"
import { expect, it, spyOn } from "bun:test"
import { ScrollBoxRenderable, TextRenderable, type Renderable } from "@opentui/core"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import type { UsageSessionStats, UsageStatsReading } from "../../../../../src/protocol/modules/subscription-usage.js"
import { SUBSCRIPTION_VALUE_NOTE } from "../../../../../src/protocol/session/budget-protocol-types.js"
const [{ testRender }, { createComponent, createSignal }, { ThemeProvider }, { createStatsSurface }, { createModalStack }] = await Promise.all([
  import("../../../../helpers/tui-render.js"), import("solid-js"), import("../../../../../src/tui/context/theme.js"),
  import("../../../../../src/tui/modules/subscription-usage/stats-surface.js"), import("../../../../../src/tui/components/modal-stack.js"),
])

async function renderStats(read: (sessionId: string) => UsageStatsReading | Promise<UsageStatsReading>, size: { width: number; height: number }) {
  const [foregroundId, setForegroundId] = createSignal("session-a")
  const query = runtimeQuery({ "usage.stats": async ({ sessionId }) => ({ ...await read(sessionId), sessionId }) })
  const modal = createModalStack()
  function Surface() {
    createStatsSurface({
      modal, client: { query, dispatch: runtimeDispatch({}) }, onLane: fakeLanes().onLane,
      foregroundId, contextTokens: () => 0, auth: () => arriving<never>(undefined), projectRoot: () => "/scratch", runtimeOpensBrowser: true, appVersion: "0.0.0-test", enabled: () => true,
      read: () => undefined, clipboard: { copy: async () => "clipboard" }, navigate: { openSettings: async () => {}, openSurface: () => {}, navigateSession: () => {} }, showToast: () => {},
    })()
    const entry = modal.stack[0]
    if (!entry) throw new Error("Stats did not open")
    return typeof entry.element === "function" ? entry.element() : entry.element
  }
  const rendered = await testRender(() => createComponent(ThemeProvider, {
    mode: "dark", get children() { return createComponent(Surface, {}) },
  }), size)
  const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve(); await rendered.renderOnce(); await rendered.renderOnce() }
  await settle()
  return { rendered, modal, setForegroundId, settle }
}

it("shows verified totals while details load, then fills them in on the next poll", async () => {
  using start = spyOn(globalThis, "setInterval")
  let answer: UsageStatsReading = { sessionId: "session-a", asOf: 1, loading: true }
  const { rendered, modal, settle } = await renderStats(() => answer, { width: 80, height: 32 })
  try {
    const poll = start.mock.calls.find(call => call[1] === 2_000)?.[0]
    if (typeof poll !== "function") throw new TypeError("Missing two-second Stats timer")
    const initial = rendered.captureCharFrame()
    expect(initial).toContain("Loading statistics...")
    expect(initial).not.toMatch(/\$0|Requests|Models|Tools|not measured/)
    answer = { ...answer, updating: true, budget: { totalCost: 3, totalBilledCost: 1, totalTokens: 1234, priceUnavailable: true } }
    poll()
    await settle()
    const pending = rendered.captureCharFrame()
    for (const part of ["Updating totals...", "Loading details...", "1,234 tokens", "$1.00", "~$2.00", "Some prices are unavailable."]) expect(pending).toContain(part)
    answer = { loading: true, sessionId: answer.sessionId, asOf: 2, budget: answer.budget }
    poll()
    await settle()
    expect(rendered.captureCharFrame()).not.toContain("Updating totals")
    answer = busySession()
    poll()
    await settle()
    expect(rendered.captureCharFrame()).toContain("Requests")
    expect(rendered.captureCharFrame()).not.toContain("Loading details")
  } finally {
    modal.clear()
    rendered.renderer.destroy()
  }
})

it("keeps long model labels, rates, missing measurements and coverage readable at 80 columns", async () => {
  const summary = { attempts: 3, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true, tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 150 }, estimatedBilledUsd: 0.25, includedValueUsd: 0, priceUnavailable: false }
  const measured = { outputTokens: 100, durationMs: 5000, measuredRequests: 2, unmeasuredRequests: 1, measuredBlocks: 2, excludedBlocks: 1, averageTokensPerSecond: 20 }
  const model = "a-long-comparison-model-name-with-readable-suffix"
  let stats: UsageSessionStats = {
    sessionId: "session-a", asOf: 1, partial: true, descendantCount: 1,
    direct: summary, descendants: summary, totals: { ...summary, unmeasuredAttempts: 2, partialAttempts: 1, cacheComplete: false }, models: [{ ...summary, model: "measured-model" }], tools: [{ name: "read", calls: 1, errors: 0, blocked: 0, cancelled: 0, interrupted: 0, stopped: 0 }],
    ownRequests: [{ ...summary, purpose: "session-title", attempts: 1 }, { ...summary, purpose: "learning-review" }],
    generation: { basis: "O200kBase", totals: measured, coverageComplete: false, models: [
      { ...measured, model, reasoningEffort: "high" },
      { ...measured, model: "unmeasured-model", reasoningEffort: "medium", averageTokensPerSecond: null },
    ] },
  }
  let failed = false
  using start = spyOn(globalThis, "setInterval")
  const { rendered, modal, setForegroundId, settle } = await renderStats(() => {
    if (failed) throw new Error("Statistics unavailable")
    return stats
  }, { width: 80, height: 72 })
  try {
    const frame = rendered.captureCharFrame()
    const lines = frame.split("\n")
    const labelLine = lines.findIndex((line) => line.includes(`${model} · high`))
    expect(labelLine).toBeGreaterThanOrEqual(0)
    expect(lines[labelLine + 1]).toContain("20.0 avg tok/s")
    const unmeasuredLine = lines.findIndex((line) => line.includes("unmeasured-model · medium"))
    expect(unmeasuredLine).toBeGreaterThanOrEqual(0)
    expect(lines[unmeasuredLine + 1]).toContain("Not measured")
    expect(frame).toContain("This session with its subagents and workflows")
    const readable = lines.map((line) => line.replace(/[│┃]/g, "").trim()).join(" ")
    expect(readable).toContain("2 measured requests · 1 unmeasured request · 1 excluded output block")
    expect(readable).toContain("Older requests may have no measurements.")
    expect(readable).toContain("O200kBase comparison tokens")
    // Totals: coverage beside the measured count, and unreported cache reads never read as zero.
    expect(readable).toContain("3 measured requests (1 partial) · 2 unmeasured")
    expect(readable).toContain("cache use unavailable")
    expect(readable).not.toContain("Cache writes")
    expect(readable).toContain("not billed tokens.")
    expect(frame).toContain("Money spent")
    expect(frame).toContain("Subscription value")
    expect(frame).toContain("Sent by Flywheel, included above")
    expect(frame).toContain("Titles, 1 request · $0.25")
    expect(frame).not.toContain("Refresh")
    expect(frame).not.toContain("As of")
    const refresh = start.mock.calls.find(call => call[1] === 2_000)?.[0]
    if (typeof refresh !== "function") throw new TypeError("Missing two-second Stats timer")
    failed = true
    refresh()
    await settle()
    const heldReading = rendered.captureCharFrame()
    expect(heldReading).toContain("Statistics unavailable")
    expect(heldReading).toContain("r retry")
    expect(heldReading).toContain("20.0 avg tok/s")
    failed = false
    modal.stack[0]?.onKey?.({ name: "r" })
    await settle()
    expect(rendered.captureCharFrame()).not.toContain("retry")
    modal.stack[0]?.onKey?.({ name: "m" })
    modal.stack[0]?.onKey?.({ name: "t" })
    await rendered.renderOnce()
    const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
    const held = descendants(rendered.renderer.root).filter(node => node instanceof TextRenderable && /measured-model|read  |avg tok|Titles/.test(node.plainText))
    expect(held.length).toBeGreaterThan(2)
    stats = { ...structuredClone(stats), ownRequests: stats.ownRequests.map(row => ({ ...row, attempts: 9 })), tools: stats.tools.map(tool => ({ ...tool, calls: 7 })), generation: { ...stats.generation, models: stats.generation.models.map(row => ({ ...row, averageTokensPerSecond: 30 })) } }
    modal.stack[0]?.onKey?.({ name: "r" })
    await settle()
    expect(held.every(node => descendants(rendered.renderer.root).includes(node))).toBe(true)
    expect(rendered.captureCharFrame()).toContain("7 calls")
    expect(rendered.captureCharFrame()).toContain("9 requests")
    stats = { ...stats, ownRequests: [] }
    modal.stack[0]?.onKey?.({ name: "r" })
    await settle()
    expect(rendered.captureCharFrame()).not.toContain("Sent by Flywheel")
    expect(rendered.captureCharFrame()).toContain("30.0 avg tok/s")
    rendered.resize(44, 40)
    await rendered.renderOnce()
    const narrow = rendered.captureCharFrame().split("\n")
    for (const label of ["Total", "This session", "Subagents and workflows"]) {
      const index = narrow.findIndex(line => line.includes(label) && !line.includes("with its"))
      const column = narrow[index]!.indexOf(label)
      expect(narrow[index + 1]!.indexOf("Money spent")).toBe(column + 2)
      expect(narrow[index + 2]!.indexOf("Subscription value")).toBe(column + 2)
    }
    failed = true
    setForegroundId("session-b")
    await settle()
    expect(rendered.captureCharFrame()).not.toContain("30.0 avg tok/s")
    expect(rowsOf(rendered.captureCharFrame()).map((line) => line.trim()).join(" ")).toContain("Could not read statistics: Statistics unavailable")
  } finally {
    modal.clear()
    rendered.renderer.destroy()
  }
})

/** A session whose every figure has a 7, whose names no other session has, and whose readings all miss something. */
function busySession(): UsageSessionStats {
  const summary = { attempts: 77, unmeasuredAttempts: 7, partialAttempts: 7, cacheComplete: false, tokens: { input: 7777, output: 777, cacheRead: 777, cacheWrite: 77, reasoning: 0, total: 9408 }, estimatedBilledUsd: 7.77, includedValueUsd: 7.07, priceUnavailable: true }
  const speed = { outputTokens: 777, durationMs: 7777, measuredRequests: 7, unmeasuredRequests: 7, measuredBlocks: 7, excludedBlocks: 7, averageTokensPerSecond: 77.7 }
  return {
    sessionId: "session-a", asOf: 7, partial: true, descendantCount: 7, direct: summary, descendants: summary, totals: summary,
    models: [{ ...summary, model: "first-model-with-a-long-name-7" }], ownRequests: [{ ...summary, purpose: "session-title" }],
    tools: [{ name: "first_tool", calls: 77, errors: 7, blocked: 7, cancelled: 7, interrupted: 7, stopped: 7 }],
    generation: { basis: "O200kBase", totals: speed, coverageComplete: false, models: [{ ...speed, model: "first-model-with-a-long-name-7", reasoningEffort: "high" }] },
  }
}

const rowsOf = (frame: string) => frame.split("\n").map((line) => line.replace(/[│╭╮╰╯─█▀▄]/g, "").trimEnd())
const nodesOf = (root: Renderable): Renderable[] => [root, ...root.getChildren().flatMap(nodesOf)]

/** The labels that read the same for every session. Nothing else is readable while another session stands in. */
const FIXED_LABELS = [
  "O200kBase comparison tokens for streamed text and tool arguments, not billed tokens.", SUBSCRIPTION_VALUE_NOTE, "Sent by Flywheel, included above",
  "Money spent", "Subscription value", "Total", "Requests", "Input", "Cache writes", "Output", "Tool calls", "Token speed", "Titles",
]
const MISSING_DATA = ["Some usage is missing.", "Some prices are unavailable.", "Price unavailable", "cache use unavailable", "· price unavailable", "7 unmeasured", "Some output could not be timed."]

it.each([[80, 60], [80, 20], [44, 30]])("moves no row when a read of its own fails, and says so once on a %sx%s screen", async (width, height) => {
  using start = spyOn(globalThis, "setInterval")
  let read: () => UsageSessionStats | Promise<UsageSessionStats> = busySession
  const { rendered, modal, settle } = await renderStats(() => read(), { width, height })
  try {
    const poll = start.mock.calls.find((call) => call[1] === 2_000)?.[0]
    if (typeof poll !== "function") throw new TypeError("Missing two-second Stats timer")
    for (let row = 0; row < 6; row++) modal.input({ name: "down" })
    await settle()
    const body = () => rowsOf(rendered.captureCharFrame()).slice(1)
    const border = () => rendered.captureCharFrame().split("\n").find((line) => line.includes("╭")) ?? ""
    const [before, texts] = [body(), nodesOf(rendered.renderer.root).filter((node) => node instanceof TextRenderable)]
    const later = Promise.withResolvers<UsageSessionStats>()
    read = () => later.promise
    poll()
    await settle()
    expect(border(), "a check of its own runs in silence").not.toContain("Updating")
    later.reject(new Error("runtime busy"))
    await settle()
    expect(body()).toEqual(before)
    expect(border()).toContain("runtime busy · r retry")
    const next = Promise.withResolvers<UsageSessionStats>()
    read = () => next.promise
    poll()
    await settle()
    expect(border(), "the mark holds through the next check").toContain("runtime busy · r retry")
    modal.input({ name: "r" })
    await settle()
    expect(border(), "the person's own try shows").toContain("Updating...")
    next.resolve(busySession())
    await settle()
    expect(body()).toEqual(before)
    expect(nodesOf(rendered.renderer.root).filter((node) => node instanceof TextRenderable)).toEqual(texts)
  } finally { modal.clear(); rendered.renderer.destroy() }
})

it.each([[80, 70], [80, 24], [44, 40]])("keeps the layout without one figure, name or missing-data statement of the session before, until the next one answers, on a %sx%s screen", async (width, height) => {
  using start = spyOn(globalThis, "setInterval")
  const answers: { readonly id: string; readonly answer: PromiseWithResolvers<UsageSessionStats> }[] = []
  let late = false
  const { rendered, modal, setForegroundId, settle } = await renderStats((id) => {
    if (!late) return busySession()
    const answer = Promise.withResolvers<UsageSessionStats>()
    answers.push({ id, answer })
    return answer.promise
  }, { width, height })
  try {
    modal.input({ name: "m" }); modal.input({ name: "t" })
    for (let row = 0; row < 4; row++) modal.input({ name: "down" })
    await settle()
    const list = nodesOf(rendered.renderer.root).find((node) => node instanceof ScrollBoxRenderable)
    if (!(list instanceof ScrollBoxRenderable)) throw new TypeError("Stats has no scroll box")
    const texts = () => nodesOf(rendered.renderer.root).filter((node) => node instanceof TextRenderable)
    const place = () => [list.scrollTop, list.scrollHeight, rendered.captureCharFrame().split("\n").findIndex((line) => line.includes("╰"))]
    const [shown, nodes, held] = [texts().map((node) => node.plainText).join("\n"), texts(), place()]
    expect(shown).toContain("77.7 avg tok/s")
    expect(shown).toContain("first_tool")
    for (const statement of MISSING_DATA) expect(shown).toContain(statement)
    const textOf = (text: string) => texts().find((node) => node.plainText === text)
    const muted = textOf(SUBSCRIPTION_VALUE_NOTE)
    const warnings = ["Some usage is missing.", "Some prices are unavailable.", "Price unavailable"].map(textOf)
    const colours = () => warnings.map((node) => node?.fg)
    const warned = colours()
    expect(warned).not.toContainEqual(muted?.fg)

    late = true
    setForegroundId("session-b")
    await settle()
    const words = () => texts().map((node) => node.plainText).join("\n")
    const readable = () => FIXED_LABELS.reduce((text, label) => text.replaceAll(label, ""), nodesOf(list).flatMap((node) => node instanceof TextRenderable ? [node.plainText] : []).join("\n"))
    expect(readable()).not.toMatch(/[\p{L}\p{N}]/u)
    expect(words()).toContain("Models (·)")
    expect(colours()).toEqual(warned.map(() => muted?.fg))
    expect(words()).toContain("Money spent")
    expect(place()).toEqual(held)
    expect(texts()).toEqual(nodes)
    expect(rendered.captureCharFrame()).toContain("Updating...")
    modal.input({ name: "m" })
    await settle()
    expect(place(), "a key waits for the next session").toEqual(held)

    // A second change drops the first answer.
    setForegroundId("session-c")
    await settle()
    answers.find(({ id }) => id === "session-b")?.answer.resolve(busySession())
    await settle()
    expect(readable()).not.toMatch(/[\p{L}\p{N}]/u)

    answers.find(({ id }) => id === "session-c")?.answer.reject(new Error("The session is gone."))
    await settle()
    expect(rowsOf(rendered.captureCharFrame()).map((line) => line.trim()).join(" ")).toContain("Could not read statistics: The session is gone.")
    expect(rendered.captureCharFrame()).toContain("Retry")
    expect(rendered.captureCharFrame()).not.toContain("Money spent")
    const poll = start.mock.calls.find((call) => call[1] === 2_000)?.[0]
    if (typeof poll !== "function") throw new TypeError("Missing two-second Stats timer")
    const failed = rendered.captureCharFrame()
    poll()
    await settle()
    expect(rendered.captureCharFrame(), "the reason stays while the timer reads again").toBe(failed)
    answers.at(-1)?.answer.reject(new Error("The session is gone."))
    await settle()
    late = false
    modal.input({ name: "r" })
    await settle()
    expect(words()).toContain("77.7 avg tok/s")
    for (const statement of MISSING_DATA.filter((text) => text !== "Price unavailable")) expect(words()).toContain(statement)
  } finally { modal.clear(); rendered.renderer.destroy() }
})

it("does not say of the next session that its token speed was not measured", async () => {
  const busy = busySession()
  const unmeasured = { ...busy, generation: { ...busy.generation, totals: { ...busy.generation.totals, measuredRequests: 0, averageTokensPerSecond: null }, models: [] } }
  const next = Promise.withResolvers<UsageSessionStats>()
  const { rendered, modal, setForegroundId, settle } = await renderStats((id) => id === "session-a" ? unmeasured : next.promise, { width: 80, height: 60 })
  try {
    expect(rendered.captureCharFrame()).toContain("Token speed not measured")
    setForegroundId("session-b")
    await settle()
    expect(rendered.captureCharFrame()).toContain("Token speed ··· ········")
    next.resolve(unmeasured)
    await settle()
    expect(rendered.captureCharFrame()).toContain("Token speed not measured")
  } finally { modal.clear(); rendered.renderer.destroy() }
})

it.each([[40, 24], [44, 24], [60, 24], [80, 24]])("keeps every key whole and the frame on a %sx%s screen (PI-INTERACTION-192)", async (width, height) => {
  const summary = { attempts: 1, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true, tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 150 }, estimatedBilledUsd: 0.25, includedValueUsd: 0, priceUnavailable: false }
  const stats: UsageSessionStats = {
    sessionId: "session-a", asOf: 1, partial: false, agent: true, descendantCount: 0, direct: summary, descendants: { ...summary, attempts: 0, estimatedBilledUsd: 0 }, totals: summary, models: [{ ...summary, model: "model" }], tools: [], ownRequests: [],
    generation: { basis: "O200kBase", totals: { outputTokens: 0, durationMs: 0, measuredRequests: 0, unmeasuredRequests: 0, measuredBlocks: 0, excludedBlocks: 0, averageTokensPerSecond: null }, coverageComplete: true, models: [] },
  }
  const { rendered, modal } = await renderStats(() => stats, { width, height })
  try {
    const frame = rendered.captureCharFrame()
    expect(frame).toContain("This agent with its subagents")
    expect(frame).not.toContain("Subagents and workflows")
    for (const shown of ["↑/↓ scroll", "pgup/pgdn page", "esc close", "All usage", "╰"]) expect(frame).toContain(shown)
  } finally {
    modal.clear()
    rendered.renderer.destroy()
  }
})
