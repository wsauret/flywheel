/** @jsxImportSource @opentui/solid */
import { READING } from "../../../../../src/protocol/client/runtime/reading/reading.js"
import { expect, it, spyOn } from "bun:test"
import { TextRenderable, type Renderable } from "@opentui/core"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import type { UsageSessionStats } from "../../../../../src/protocol/modules/subscription-usage.js"
const [{ testRender }, { createComponent, createSignal }, { ThemeProvider }, { createStatsSurface }, { createModalStack }] = await Promise.all([
  import("../../../../helpers/tui-render.js"), import("solid-js"), import("../../../../../src/tui/context/theme.js"),
  import("../../../../../src/tui/modules/subscription-usage/stats-surface.js"), import("../../../../../src/tui/components/modal-stack.js"),
])

async function renderStats(read: () => UsageSessionStats, size: { width: number; height: number }) {
  const [foregroundId, setForegroundId] = createSignal("session-a")
  const query = runtimeQuery({ "usage.stats": async ({ sessionId }) => ({ ...read(), sessionId }) })
  const modal = createModalStack()
  function Surface() {
    createStatsSurface({
      modal, client: { query, dispatch: runtimeDispatch({}) }, onLane: fakeLanes().onLane,
      foregroundId, contextTokens: () => 0, auth: () => READING, projectRoot: () => "/scratch", runtimeOpensBrowser: true, appVersion: "0.0.0-test", enabled: () => true,
      read: () => undefined, clipboard: { copy: async () => "clipboard" }, navigate: { openSettings: async () => {}, openSurface: () => {}, navigateSession: () => {} }, showToast: () => {},
    })()
    const entry = modal.stack[0]
    if (!entry) throw new Error("Stats did not open")
    return typeof entry.element === "function" ? entry.element() : entry.element
  }
  const rendered = await testRender(() => createComponent(ThemeProvider, {
    mode: "dark", get children() { return createComponent(Surface, {}) },
  }), size)
  await rendered.renderOnce()
  await Promise.resolve()
  await rendered.renderOnce()
  return { rendered, modal, setForegroundId }
}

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
  const { rendered, modal, setForegroundId } = await renderStats(() => {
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
    await Promise.resolve(); await rendered.renderOnce()
    const heldReading = rendered.captureCharFrame()
    expect(heldReading).toContain("Statistics unavailable")
    expect(heldReading).toContain(new Date(stats.asOf).toLocaleTimeString())
    expect(heldReading).toContain("Retry")
    expect(heldReading).toContain("20.0 avg tok/s")
    failed = false
    modal.stack[0]?.onKey?.({ name: "r" })
    await Promise.resolve(); await rendered.renderOnce()
    expect(rendered.captureCharFrame()).not.toContain("Retry")
    modal.stack[0]?.onKey?.({ name: "m" })
    modal.stack[0]?.onKey?.({ name: "t" })
    await rendered.renderOnce()
    const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
    const held = descendants(rendered.renderer.root).filter(node => node instanceof TextRenderable && /measured-model|read  |avg tok|Titles/.test(node.plainText))
    expect(held.length).toBeGreaterThan(2)
    stats = { ...structuredClone(stats), ownRequests: stats.ownRequests.map(row => ({ ...row, attempts: 9 })), tools: stats.tools.map(tool => ({ ...tool, calls: 7 })), generation: { ...stats.generation, models: stats.generation.models.map(row => ({ ...row, averageTokensPerSecond: 30 })) } }
    modal.stack[0]?.onKey?.({ name: "r" })
    await Promise.resolve()
    await rendered.renderOnce()
    expect(held.every(node => descendants(rendered.renderer.root).includes(node))).toBe(true)
    expect(rendered.captureCharFrame()).toContain("7 calls")
    expect(rendered.captureCharFrame()).toContain("9 requests")
    stats = { ...stats, ownRequests: [] }
    modal.stack[0]?.onKey?.({ name: "r" })
    await Promise.resolve()
    await rendered.renderOnce()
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
    await Promise.resolve(); await rendered.renderOnce()
    expect(rendered.captureCharFrame()).not.toContain("30.0 avg tok/s")
    expect(rendered.captureCharFrame()).not.toContain("Last reading")
  } finally {
    modal.clear()
    rendered.renderer.destroy()
  }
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
