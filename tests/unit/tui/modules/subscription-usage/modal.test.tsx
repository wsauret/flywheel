/** @jsxImportSource @opentui/solid */
import { currentHeld } from "../../../../helpers/current-held.js"
import { describe, expect, it, mock } from "bun:test"
import { Renderable, ScrollBoxRenderable, TextAttributes } from "@opentui/core"
import flywheelTheme from "../../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../../src/tui/context/theme/resolve.js"
const [{ testRender, clickControl }, { createComponent, mergeProps }, { createStore }, { ThemeProvider }, { UsageModal }, { createModalScrollController }, fixtures] = await Promise.all([import("../../../../helpers/tui-render.js"), import("solid-js/web"), import("solid-js/store"), import("../../../../../src/tui/context/theme.js"), import("../../../../../src/tui/modules/subscription-usage/modal.js"), import("../../../../../src/tui/components/modal/scroll/modal-scroll-controller.js"), import("../../usage-fixtures.js")])
type ModalProps = Parameters<typeof UsageModal>[0]
/** The view's props, with the highlight and the state of the reading as plain values. */
type Props = Omit<ModalProps, "shownView" | "body" | "selected"> & { selectedSourceId?: string; selectedModel?: string }
const noop = () => {}
const scrollControllers = () => ({ accounts: createModalScrollController(), spend: createModalScrollController(), history: createModalScrollController() })
const defaults: Props = { view: "accounts", accounts: fixtures.usageAccounts, loading: false, spendRange: "Month", historyRange: "24h", showDetailMetrics: false, selectedSourceId: "chatgpt:work", scrolls: scrollControllers(), onClose: noop, onRefresh: noop, onViewChange: noop, onSourceChange: noop, onSpendRangeChange: noop, onHistoryRangeChange: noop, onBeginReset: noop, onConfirmReset: noop, onCancelReset: noop }
const reviewing = { kind: "reviewing", sourceId: "chatgpt:work", authorityIncarnation: "authority", revision: 4, scope: { kind: "defaults" }, profileId: "profile", selected: { title: "Weekly reset" }, logicalKey: "key", modalGeneration: 1 } as const
const busy = { ...reviewing, kind: "busy" } as const
function accountsWithNoExpiry(): NonNullable<Props["accounts"]> {
  const source = fixtures.usageAccounts.sources[0]
  if (source?.kind !== "subscription") throw new Error("Expected the first Usage fixture to be a subscription")
  return { ...fixtures.usageAccounts, sources: [{ ...source, bankedResets: { availableCount: 1, credits: [{ expiresAtMs: null }] } }] }
}
async function renderUsage(overrides: Partial<Props> = {}, width = 120, height = 40) {
  const [props, setProps] = createStore<Props>({ ...defaults, ...overrides })
  const result = await testRender(() => createComponent(ThemeProvider, { mode: "dark", get children() { return createComponent(UsageModal, mergeProps(props, {
    get shownView() { return props.view },
    get body() { return currentHeld(props.view === "accounts" ? props.accounts : props.view === "spend" ? props.spend : props.history) },
    selected: () => ({ sourceId: props.selectedSourceId, model: props.selectedModel }),
  })) } }), { width, height })
  await result.renderOnce(); await Promise.resolve(); await result.renderOnce()
  return { result, setProps }
}
async function frame(overrides: Partial<Props> = {}, width = 120, height = 40): Promise<string> {
  const { result } = await renderUsage(overrides, width, height)
  try { return result.captureCharFrame() } finally { result.renderer.destroy() }
}
function target(result: Awaited<ReturnType<typeof testRender>>, text: string) {
  const lines = result.captureCharFrame().split("\n")
  const y = lines.findIndex((line) => line.includes(text))
  const x = y < 0 ? -1 : lines[y]?.indexOf(text) ?? -1
  if (x < 0 || y < 0) throw new Error(`Missing mouse target: ${text}`)
  return { x, y }
}
async function clickText(result: Awaited<ReturnType<typeof testRender>>, text: string): Promise<void> {
  const { x, y } = target(result, text)
  await result.mockMouse.click(x, y)
}
describe("Usage account browser", () => {
  it("moves the brackets without selecting a label and keeps the adjacent status copyable", async () => {
    const { result, setProps } = await renderUsage({
      history: fixtures.usageHistory, scrolls: scrollControllers(),
      onViewChange: view => setProps("view", view),
      onHistoryRangeChange: range => setProps("historyRange", range),
    })
    try {
      for (const label of ["History", "History", "7d", "Accounts"]) {
        const { x, y } = target(result, label)
        await clickControl(result, x + 1, y)
        const active = result.captureSpans().lines[y]?.spans.find(span => span.text.includes(`[${label}]`))
        expect(active?.fg.equals(resolveTheme(flywheelTheme, "dark").primary)).toBe(true)
        expect(active!.attributes & TextAttributes.BOLD).toBe(TextAttributes.BOLD)
      }
      const { x, y } = target(result, "As of")
      await result.mockMouse.pressDown(x, y)
      await result.mockMouse.moveTo(x + 5, y)
      await result.mockMouse.release(x + 5, y)
      expect(result.renderer.getSelection()?.getSelectedText()).toStartWith("As of")
    } finally { result.renderer.destroy() }
  })
  it.each([44, 120])("shows only available account actions across views at %s columns", async width => {
    const source = fixtures.usageAccounts.sources[0]!
    if (source.kind !== "subscription" || source.observation.state !== "supported") throw new Error("Expected a supported subscription")
    const detail = { ...fixtures.usageMetric("extra", "Extra", 0.2), detail: true as const }
    const accounts = { ...fixtures.usageAccounts, sources: [{ ...source, observation: { ...source.observation, metrics: [detail] } }, fixtures.usageAccounts.sources[2]!] }
    const onRefresh = mock(() => {})
    const { result, setProps } = await renderUsage({ accounts, history: fixtures.usageHistory, spend: structuredClone(fixtures.usageSpend), scrolls: scrollControllers(), onRefresh }, width, 24)
    try {
      const initial = result.captureCharFrame().split("\n")
      const bottom = initial.findIndex(line => line.includes("╰"))
      const start = initial.findIndex(line => line.includes("↑↓ account"))
      expect(start).toBeGreaterThan(0)
      const footer = async () => {
        await result.renderOnce()
        const lines = result.captureCharFrame().split("\n")
        expect(lines[bottom]).toContain("╰")
        return lines.slice(start, bottom).map(line => line.split("│")[1]?.trim()).filter(Boolean).join(" · ")
      }
      expect(await footer()).toBe("↑↓ account · pgup/pgdn scroll · c details · tab view · r refresh · esc close")
      setProps("selectedSourceId", "api:openai")
      expect(await footer()).toBe("↑↓ account · tab view · r refresh · esc close")
      const refresh = target(result, "r refresh")
      await clickControl(result, refresh.x, refresh.y)
      expect(onRefresh).toHaveBeenCalledTimes(1)
      setProps("selectedSourceId", "chatgpt:work")
      expect(await footer()).toBe("↑↓ account · pgup/pgdn scroll · c details · tab view · r refresh · esc close")
      setProps("view", "spend")
      expect(await footer()).toBe("↑↓ select · ←→ range · enter open account · tab view · r refresh · esc close")
      setProps("selectedSourceId", "legacy:inactive")
      setProps("spend", { ...fixtures.usageSpend, sources: fixtures.usageSpend.sources.filter(({ active }) => !active) })
      expect(await footer()).toBe("↑↓ select · ←→ range · tab view · r refresh · esc close")
      setProps("spend", { ...fixtures.usageSpend, sources: [] })
      expect(await footer()).toBe("←→ range · tab view · r refresh · esc close")
      setProps("view", "history")
      expect(await footer()).toBe("←→ range · tab view · r refresh · esc close")
    } finally { result.renderer.destroy() }
  })

  it("moves whole source names to a second line, and still scrolls to the end of the charts", async () => {
    const source = fixtures.usageHistory.sources[0]!
    const labels = ["ChatGPT Work", "SuperGrok", "Anthropic", "Vertex OpenAI", "Copilot", "DeepSeek", "OpenRouter"]
    const latest = Array.from({ length: 6 }, (_, index) => fixtures.usageMetric(`window_${index}`, `Window ${index}`, 0.5))
    const history = { ...fixtures.usageHistory, sources: labels.map((label) => ({ ...source, sourceId: label, label, latest, peak: latest })) }
    const scrolls = scrollControllers()
    const { result } = await renderUsage({ view: "history", history, scrolls, selectedSourceId: "ChatGPT Work" }, 80, 24)
    try {
      const lines = result.captureCharFrame().split("\n").map((line) => line.split("│")[1]?.trim() ?? "")
      const start = lines.indexOf("Source") + 1
      expect(lines.slice(start, start + 2).join("  ").split(/ {2,}/)).toEqual(["[ChatGPT Work]", ...labels.slice(1)])
      scrolls.history.scrollBy(1_000)
      await result.renderOnce()
      const scrolled = result.captureCharFrame().split("\n")
      const last = scrolled.findIndex((line) => line.includes("Window 5"))
      expect(last).toBeGreaterThan(0)
      // The chart's axis is the last line of the scrolled content.
      expect(scrolled[last + 2]).toMatch(/[A-Z][a-z]{2} \d+/)
      expect(scrolled.findIndex((line) => line.includes("←→ range"))).toBeGreaterThan(last + 2)
    } finally { result.renderer.destroy() }
  })

  it.each([[14, undefined], [18, "work@example.com"]])("keeps a chart line above the footer under two lines of sources at 80x%s", async (height, identity) => {
    const source = { ...fixtures.usageHistory.sources[0]!, ...(identity === undefined ? {} : { identity }) }
    const labels = ["ChatGPT Work", "SuperGrok", "Anthropic", "Vertex OpenAI", "Copilot", "DeepSeek", "OpenRouter"]
    const history = { ...fixtures.usageHistory, sources: labels.map((label) => ({ ...source, sourceId: label, label })) }
    const lines = (await frame({ view: "history", history, selectedSourceId: "ChatGPT Work" }, 80, height)).split("\n")
    const chart = lines.findIndex((line) => line.includes("5-hour limit"))
    expect(chart).toBeGreaterThan(lines.findIndex((line) => line.includes("OpenRouter")))
    expect(lines.findIndex((line) => line.includes("↑↓ account · ←→ range"))).toBeGreaterThan(chart)
  })

  it("shows all of a source name that is longer than the row", async () => {
    const source = fixtures.usageHistory.sources[0]!
    const label = "The account that the whole research team shares for its long evaluation runs every week"
    const text = (await frame({ view: "history", history: { ...fixtures.usageHistory, sources: [{ ...source, label }] } }, 80, 24)).replace(/[│\s]+/g, " ")
    expect(text).toContain(`[${label}]`)
  })

  it("cuts the domain of a long address before the name, clear of the scrollbar", async () => {
    const source = fixtures.usageAccounts.sources[0]
    if (source?.kind !== "subscription") throw new Error("Expected the first Usage fixture to be a subscription")
    const logins = ["long.account.name@example.com", "robin@example.com", "sam@example.com", "kim@example.com", "lee@example.com", "max@example.com"]
    const accounts = { ...fixtures.usageAccounts, sources: logins.map((identity, index) => ({ ...source, sourceId: `chatgpt:${index}`, label: `ChatGPT ${index + 1}`, identity })) }
    const { result } = await renderUsage({ accounts, selectedSourceId: "chatgpt:1" }, 120, 24)
    try {
      // One more column would show the domain's first letter under the scrollbar.
      expect(result.captureCharFrame()).toContain("long.account.name@...")
    } finally { result.renderer.destroy() }
  })
  it("shows a full window in the rail without coloring a partial one, and keeps a stale rail reading a warning", async () => {
    const source = fixtures.usageAccounts.sources[0]
    if (source?.kind !== "subscription" || source.observation.state !== "supported") throw new Error("Expected a supported subscription")
    const observation = { ...source.observation, metrics: [fixtures.usageMetric("primary_window", "5-hour limit", 1)] }
    const accounts = { ...fixtures.usageAccounts, sources: [{ ...source, observation }] }
    const { result, setProps } = await renderUsage({ accounts })
    const theme = resolveTheme(flywheelTheme, "dark")
    const span = (text: string) => result.captureSpans().lines.flatMap((line) => line.spans).find((part) => part.text.trim() === text)
    try {
      expect(span("100% used")?.fg.equals(theme.error)).toBe(true)
      setProps("accounts", { ...accounts, sources: [{
        ...source,
        observation: { ...observation, providerStatus: "exhausted", metrics: [
          fixtures.usageMetric("primary_window", "5-hour limit", 0.21),
          fixtures.usageMetric("secondary_window", "Weekly limit", 1, 1),
        ] },
      }] })
      await result.renderOnce()
      expect(span("100% used")?.fg.equals(theme.error)).toBe(true)
      expect(span("5-hour limit  21% used")?.fg.equals(theme.success)).toBe(true)
      expect(span("Weekly limit  100% used")?.fg.equals(theme.error)).toBe(true)
      setProps("accounts", { ...accounts, sources: [{ ...source, observation: { ...observation, providerStatus: "exhausted", state: "stale", message: "Provider data is stale" } }] })
      await result.renderOnce()
      expect(span("100% used")?.fg.equals(theme.warning)).toBe(true)
      expect(result.captureCharFrame()).toContain("Provider data is stale")
    } finally { result.renderer.destroy() }
  })
  it("shows a warned weekly window in the rail without coloring the 5-hour window", async () => {
    const source = fixtures.usageAccounts.sources[0]
    if (source?.kind !== "subscription" || source.observation.state !== "supported") throw new Error("Expected a supported subscription")
    const { result } = await renderUsage({ accounts: { ...fixtures.usageAccounts, sources: [{ ...source, observation: { ...source.observation, providerStatus: "warning", metrics: [
      { ...fixtures.usageMetric("rolling5h", "5-hour limit", 0.0001), providerStatus: "ok" },
      { ...fixtures.usageMetric("weekly7d", "Weekly limit", 0.8423, 1), providerStatus: "warning" },
    ] } }] } })
    const theme = resolveTheme(flywheelTheme, "dark")
    const span = (text: string) => result.captureSpans().lines.flatMap((line) => line.spans).find((part) => part.text.trim() === text)
    try {
      expect(span("84% used")?.fg.equals(theme.warning)).toBe(true)
      expect(span("5-hour limit  0% used")?.fg.equals(theme.success)).toBe(true)
    } finally { result.renderer.destroy() }
  })
  it("colors the full Flywheel count cap without changing the provider status", async () => {
    const source = fixtures.usageAccounts.sources[1]
    if (source?.kind !== "subscription" || source.observation.state !== "stale") throw new Error("Expected a retained subscription")
    const [metric] = source.observation.metrics
    if (metric?.used?.kind !== "count") throw new Error("Expected a count")
    const accounts = { ...fixtures.usageAccounts, sources: [{ ...source, observation: {
      ...source.observation, state: "supported" as const, providerStatus: "ok" as const,
      metrics: [{ ...metric, used: { ...metric.used, value: 3900 } }],
    } }] }
    const { result } = await renderUsage({ accounts, selectedSourceId: source.sourceId })
    const theme = resolveTheme(flywheelTheme, "dark")
    try {
      const spans = result.captureSpans().lines.flatMap((line) => line.spans)
      expect(spans.find((span) => span.text.trim() === "100% used")?.fg.equals(theme.error)).toBe(true)
      expect(spans.find((span) => span.text.includes("3,900 of 3,900 · 100% used"))?.fg.equals(theme.error)).toBe(true)
    } finally { result.renderer.destroy() }
  })
  it("uses a wide rail and ordered flat detail sections", async () => {
    const scrolls = scrollControllers()
    const { result, setProps } = await renderUsage({ scrolls })
    try {
      const rendered = result.captureCharFrame()
      const tabsLine = rendered.split("\n").find((line) => line.includes("[Accounts]  Spend  History"))!
      expect(tabsLine.lastIndexOf("│") - tabsLine.indexOf("│") + 1).toBe(98)
      expect(rendered).toContain("ChatGPT Work  work@example.com")
      expect(rendered).not.toContain("Provider allowance")
      expect(rendered.indexOf("5-hour limit")).toBeLessThan(rendered.indexOf("Banked reset"))
      expect(rendered.indexOf("Banked reset")).toBeLessThan(rendered.indexOf("This month"))
      const month = result.captureSpans().lines.find(line => line.spans.some(span => span.text.includes("This month")))
      expect((month?.spans.find(span => span.text.includes("This month"))?.attributes ?? 0) & TextAttributes.BOLD).toBe(TextAttributes.BOLD)
      const dates = month?.spans.find(span => span.text.includes("counted since"))
      expect((dates?.attributes ?? 0) & TextAttributes.BOLD).toBe(0)
      expect(dates?.fg.equals(resolveTheme(flywheelTheme, "dark").textMuted)).toBe(true)
      expect(rendered).toMatch(/Money spent +\$0\.00/)
      expect(rendered).toMatch(/Subscription value +~\$42\.00/)
      expect(rendered).toContain("Apply reset")
      scrolls.accounts.pageBy(1)
      await result.renderOnce()
      const scrolled = result.captureCharFrame()
      expect(scrolled).not.toContain("Current usage windows")
      expect(rendered).toContain("Through Flywheel: 950 tokens, ~$21.00 at API prices")
      expect(rendered.match(/5-hour limit/g)).toHaveLength(1)
      setProps("accounts", structuredClone(fixtures.usageAccounts))
      await result.renderOnce(); await Promise.resolve(); await result.renderOnce()
      expect(result.captureCharFrame()).toBe(scrolled)
    } finally { result.renderer.destroy() }
  })
  it.each([60, 80, 120])("fits long Spend labels and flags unselected prices at %s columns", async width => {
    const account = fixtures.usageSpend.sources[1]!
    const model = "long-model-name-that-extends-beyond-the-entire-table-and-must-not-wrap"
    const spend = { ...fixtures.usageSpend, sources: [{ ...account, label: "OpenAI API account", identity: "robin@example.com", models: [fixtures.usageModel(model, 500, 2.5, 0, true)] }] }
    const { result } = await renderUsage({ view: "spend", spend, scrolls: scrollControllers(), selectedSourceId: account.sourceId }, width)
    try {
      const rendered = result.captureCharFrame()
      expect(rendered).toMatch(/> Open.* · rob/)
      expect(rendered).toContain("    long-model")
      expect(rendered).not.toContain("must-not-wrap")
      const warnings = result.captureSpans().lines.flatMap(line => line.spans).filter(span => span.text.includes("Price unavailable"))
      expect(warnings).toHaveLength(3)
      expect(warnings.every(span => span.fg.equals(resolveTheme(flywheelTheme, "dark").warning))).toBe(true)
      expect(rendered).toContain("$2.50")
      expect(rendered).toContain("500")
    } finally { result.renderer.destroy() }
  })
  it.each([44, 60, 80, 100])("keeps Spend detail fixed as selection scrolls through models at %s columns", async width => {
    const { result, setProps } = await renderUsage({ view: "spend", spend: fixtures.usageSpend, scrolls: scrollControllers() }, width, 24)
    try {
      const before = result.captureCharFrame()
      expect(before).toContain("~$21.00")
      if (width < 80) expect(before).toContain("$0.00 spent · 2,100 tokens")
      else expect(before).toContain("Money spent")
      const detail = (screen: string) => screen.split("\n").findIndex(line => line.includes("input"))
      expect(before).toContain("[Month]")
      expect(before.replace(/[│\s]+/g, " ")).toContain("Some ended requests are not counted yet")
      expect(detail(before)).toBeGreaterThan(0)
      setProps({ selectedSourceId: "api:openai", selectedModel: "o3" })
      await result.renderOnce(); await result.renderOnce()
      const after = result.captureCharFrame()
      expect(after).toContain(">   o3")
      if (width < 80) expect(after).toMatch(/>   o3 +\$2\.50[^\n]*\n[^\n]* 500 tokens/)
      expect(after).toContain("30 cache writes")
      expect(after).toContain("[Month]")
      expect(after.replace(/[│\s]+/g, " ")).toContain("price unavailable")
      expect(detail(after)).toBe(detail(before))
      expect(after).toContain("esc close")
    } finally { result.renderer.destroy() }
  })
  it.each([54, 72])("fits both limits above the website capture boundary at %s columns", async width => {
    const source = fixtures.usageAccounts.sources[0]
    if (source?.kind !== "subscription" || source.observation.state !== "supported") throw new Error("Expected a supported subscription")
    const { bankedResets: _resets, ...account } = source
    const observation = { ...source.observation, metrics: [fixtures.usageMetric("primary_window", "5-hour limit", 0.1), fixtures.usageMetric("secondary_window", "Weekly limit", 0.5, 1)] }
    const rendered = await frame({ accounts: { ...fixtures.usageAccounts, sources: [{ ...account, observation }] } }, width, 34)
    expect(rendered).toContain("Weekly limit")
    expect(rendered.indexOf("This month")).toBeGreaterThan(rendered.indexOf("Weekly limit"))
  })
  it("shows partial month coverage without an unsettled-ledger warning", async () => {
    const source = fixtures.usageAccounts.sources[0]
    if (!source || source.activity.state !== "available") throw new Error("Expected activity fixture")
    const accounts = { ...fixtures.usageAccounts, sources: [{ ...source, activity: { ...source.activity, partial: true, incomplete: false, trackingStartMs: new Date(2026, 8, 5).getTime() } }] }
    const rendered = await frame({ accounts })
    expect(rendered).toContain("counted since Sep 5")
    expect(rendered).not.toContain("Some ended requests are not counted yet")
  })
  it("names an account window whose exact dates are unavailable", async () => {
    const source = fixtures.usageAccounts.sources[0]
    if (source?.kind !== "subscription") throw new Error("Expected subscription fixture")
    const accounts = { ...fixtures.usageAccounts, sources: [{ ...source, quotaAccounting: { state: "available", windows: [{ state: "window-unavailable", metricKey: "primary_window" }] } as const }] }
    expect(await frame({ accounts })).toContain("Window usage unavailable")
  })
  it("uses a bounded narrow account indicator without hiding detail", async () => {
    const { result, setProps } = await renderUsage({ onSourceChange: id => setProps("selectedSourceId", id) }, 36)
    try {
      const rendered = result.captureCharFrame()
      expect(rendered).toContain("1/4 ChatGPT Work")
      expect(rendered).toContain("↓ next")
      expect(rendered).toContain("5-hour limit")
      expect(rendered.split("\n").every((line) => line.length <= 36)).toBe(true)
      const next = target(result, "↓ next")
      await clickControl(result, next.x + 2, next.y)
      expect(result.captureCharFrame()).toContain("2/4")
      const previous = target(result, "↑")
      await clickControl(result, previous.x, previous.y)
      expect(result.captureCharFrame()).toContain("1/4 ChatGPT Work")
    } finally { result.renderer.destroy() }
  })
  it("reads a metered key's reported balance in its rail row, or that none is left", async () => {
    const metered = fixtures.usageAccounts.sources.find((source) => source.sourceId === "api:openai")
    if (metered?.kind !== "metered") throw new Error("Expected metered fixture")
    const funded = { ...metered, observation: { state: "supported" as const, providerStatus: "ok" as const, observedAtMs: 0, metrics: [], spendSources: [{ kind: "prepaid" as const, availability: "funded" as const, remaining: { kind: "money" as const, value: 20, currency: "USD", provenance: "provider" as const, precision: "exact" as const } }] } }
    const rail = (rendered: string) => rendered.split("\n").map((line) => line.slice(0, 32)).join("\n")
    expect(rail(await frame({ accounts: { ...fixtures.usageAccounts, sources: [funded] }, selectedSourceId: "api:openai" }))).toContain("$20.00 left")
    const empty = { ...funded, observation: { ...funded.observation, providerStatus: "exhausted" as const, spendSources: [{ kind: "prepaid" as const, availability: "empty" as const }] } }
    expect(rail(await frame({ accounts: { ...fixtures.usageAccounts, sources: [empty] }, selectedSourceId: "api:openai" }))).toContain("No balance left")
    const rendered = await frame({ selectedSourceId: "api:openai" })
    expect(rail(rendered)).toContain("Pay per use")
    expect(rendered).toMatch(/Money spent +\$4\.60/)
    expect(rendered).not.toContain("Current usage windows")
  })
  it("lists a metered key's balance in its detail, where a narrow layout without a rail still shows it", async () => {
    const metered = fixtures.usageAccounts.sources.find((source) => source.sourceId === "api:openai")
    if (metered?.kind !== "metered") throw new Error("Expected metered fixture")
    const balance = (value: number, currency: string) => ({ kind: "prepaid" as const, availability: "funded" as const, remaining: { kind: "money" as const, value, currency, provenance: "provider" as const, precision: "exact" as const } })
    const funded = { ...metered, observation: { state: "supported" as const, providerStatus: "ok" as const, observedAtMs: 0, metrics: [], spendSources: [balance(20, "USD"), balance(5, "CNY")] } }
    const narrow = await frame({ accounts: { ...fixtures.usageAccounts, sources: [funded] }, selectedSourceId: "api:openai" }, 50)
    expect(narrow).toContain("Prepaid balance")
    expect(narrow).toContain("$20.00 left")
    expect(narrow).toContain("CN¥5.00 left")
    expect(narrow).not.toContain("no provider quota")
    const stale = { ...funded, observation: { ...funded.observation, state: "stale" as const, message: "Balance from an earlier reading" } }
    const rendered = await frame({ accounts: { ...fixtures.usageAccounts, sources: [stale] }, selectedSourceId: "api:openai" })
    expect(rendered).toContain("Balance from an earlier reading")
    expect(rendered).toContain("$20.00 left")
  })
  it("lists reset expirations and identifies credits with no expiry", async () => {
    const source = fixtures.usageAccounts.sources[0]
    if (source?.kind !== "subscription") throw new Error("Expected subscription fixture")
    for (const count of [1, 5]) {
      const credits = Array.from({ length: count }, (_, index) => ({ title: "Full reset", expiresAtMs: new Date(2026, 9, 22 + 7 * index, 12).getTime() }))
      const accounts = { ...fixtures.usageAccounts, sources: [{ ...source, bankedResets: { availableCount: count, credits } }] }
      const rendered = await frame({ accounts })
      const lines = rendered.split("\n").filter((line) => line.includes("Full reset expires"))
      expect(lines).toHaveLength(count)
      expect(lines[0]).toContain(`${count > 1 ? "• " : ""}Full reset expires October 22, 2026`)
      if (count > 1) expect(lines[1]).toContain("• Full reset expires October 29, 2026")
      else expect(lines[0]).not.toContain("•")
      expect(rendered.match(/Apply reset/g)).toHaveLength(1)
      expect(rendered).not.toContain(`${count} available`)
    }
    expect(await frame({ accounts: accountsWithNoExpiry() })).toContain("does not expire")
  })
  it("keeps the reading and the whole tab switch beside every status, and warns only for a failed refresh", async () => {
    const asOf = new Date(fixtures.usageAccounts.asOf)
    const time = `${asOf.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${asOf.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`
    const tabs = "[Accounts]  Spend  History"
    const statusSpan = (result: Awaited<ReturnType<typeof renderUsage>>["result"]) => result.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes("As of"))
    const { result, setProps } = await renderUsage()
    try {
      expect(result.captureCharFrame().split("\n").find((line) => line.includes(tabs))).toContain(`As of ${time}`)
      setProps("failure", { kind: "delayed" }); await result.renderOnce()
      expect(result.captureCharFrame()).toContain(`As of ${time} · update delayed`)
      expect(statusSpan(result)?.fg.equals(resolveTheme(flywheelTheme, "dark").textMuted)).toBe(true)
      setProps("failure", { kind: "failed", cause: "provider check failed" }); await result.renderOnce()
      expect(result.captureCharFrame()).toContain(`As of ${time} · refresh failed`)
      expect(result.captureCharFrame()).toContain("5-hour limit")
      expect(result.captureCharFrame()).not.toContain("provider check failed")
      expect(statusSpan(result)?.fg.equals(resolveTheme(flywheelTheme, "dark").warning)).toBe(true)
    } finally { result.renderer.destroy() }
    const narrow = await frame({ failure: { kind: "failed", cause: "provider check failed" } }, 40)
    expect(narrow.split("\n").find((line) => line.includes(tabs))).toMatch(/\[Accounts\] {2}Spend {2}History +As o[^·]*\.\.\. +│$/)
  })
  it("dispatches both reset choices and disables close while applying the reset", async () => {
    const onConfirmReset = mock(noop); const onCancelReset = mock(noop); const onClose = mock(noop)
    const { result, setProps } = await renderUsage({ resetAttempt: reviewing, onConfirmReset, onCancelReset, onClose })
    try {
      expect(result.captureCharFrame()).not.toContain("5-hour limit")
      await clickText(result, "Keep reset")
      await clickText(result, "Apply reset")
      expect(onConfirmReset).toHaveBeenCalledTimes(1)
      expect(onCancelReset).toHaveBeenCalledTimes(1)
      setProps("resetAttempt", busy)
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("Applying reset...")
      const lines = result.captureCharFrame().split("\n")
      const y = lines.findIndex((line) => line.includes("Usage") && line.includes("x"))
      const x = y < 0 ? -1 : lines[y]?.lastIndexOf("x") ?? -1
      if (x < 0 || y < 0) throw new Error("Missing close affordance")
      await clickControl(result, x, y)
      expect(onClose).not.toHaveBeenCalled()
    } finally { result.renderer.destroy() }
  })
  it("shows only the selected account's reset outcome, metrics and sign-in guidance", async () => {
    const { result, setProps } = await renderUsage({ resetAttempt: { kind: "idle", outcome: { sourceId: "chatgpt:work", message: "Banked reset applied · usage refreshed", applied: true } } })
    try {
      expect(result.captureCharFrame()).toContain("5-hour limit")
      expect(result.captureCharFrame()).toContain("Banked reset applied")
      setProps("selectedSourceId", "copilot:personal")
      await result.renderOnce(); await Promise.resolve(); await result.renderOnce()
      expect(result.captureCharFrame()).not.toContain("Banked reset applied")
      expect(result.captureCharFrame()).toContain("Provider data is stale")
      expect(result.captureCharFrame()).toContain("AI Credits  70 of 3,900 used")
      expect(result.captureCharFrame()).toContain("Flywheel cap")
      expect(result.captureCharFrame()).toContain("2% used")
      setProps("selectedSourceId", "anthropic:old")
      await result.renderOnce(); await Promise.resolve(); await result.renderOnce()
      const rendered = result.captureCharFrame()
      const rail = rendered.split("\n").map((line) => line.slice(0, 32)).join("\n")
      expect(rail).toContain("Expired")
      expect(rendered).toContain("Sign in again")
    } finally { result.renderer.destroy() }
  })
  it("keeps clicked account rows in place and reveals offscreen selections", async () => {
    const source = fixtures.usageAccounts.sources[0]!
    const accounts = { ...fixtures.usageAccounts, sources: Array.from({ length: 20 }, (_, index) => ({ ...source, sourceId: `account:${index}`, label: `Account ${String(index).padStart(2, "0")}` })) }
    const { result, setProps } = await renderUsage({ accounts, selectedSourceId: "account:0", onSourceChange: (id) => setProps("selectedSourceId", id) }, 120, 24)
    const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
    try {
      const rail = descendants(result.renderer.root).find((node): node is ScrollBoxRenderable => node instanceof ScrollBoxRenderable)!
      rail.scrollTo(25)
      await result.renderOnce()
      const row = () => result.captureCharFrame().split("\n").findIndex((line) => line.slice(0, rail.x + rail.width).includes("Account 08"))
      const before = row()
      await clickText(result, "Account 08")
      await result.renderOnce()
      expect(rail.scrollTop).toBe(25)
      expect(row()).toBe(before)
      expect(result.captureCharFrame().split("\n")[before]).toContain("▌ Account 08")
      rail.scrollTo(29)
      await result.renderOnce()
      await clickText(result, "Account 10")
      await result.renderOnce()
      expect(rail.scrollTop).toBe(29)
      expect(result.captureCharFrame()).toContain("▌ Account 10")
      setProps("accounts", { ...accounts, sources: accounts.sources.map((account) => ({ ...account })) })
      await result.renderOnce()
      expect(rail.scrollTop).toBe(29)
      setProps("selectedSourceId", "account:12")
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("▌ Account 12")
      expect(rail.scrollTop).toBeGreaterThan(29)
      setProps("selectedSourceId", "account:5")
      await result.renderOnce()
      expect(result.captureCharFrame()).toContain("▌ Account 05")
      expect(rail.scrollTop).toBeLessThan(25)
    } finally { result.renderer.destroy() }
  })
  it("stacks metric fields whenever their rendered text cannot fit", async () => {
    const accounts = { ...fixtures.usageAccounts, asOf: fixtures.usageNow - 3 * 86_400_000 }
    for (const width of [60, 66]) {
      const rendered = await frame({ accounts }, width)
      const metricLine = rendered.split("\n").find((line) => line.includes("5-hour limit"))
      expect(metricLine).toBeDefined()
      expect(metricLine).not.toContain("Reset")
    }
  })
  it("keeps the stacked view below and split browser above the usable breakpoint", async () => {
    const stacked = await frame({}, 65)
    expect(stacked).toContain("1/4 ChatGPT Work")
    expect(stacked).not.toContain("▌ ChatGPT Work")
    const split = await frame({}, 66)
    expect(split).not.toContain("1/4 ChatGPT Work")
    expect(split).toContain("▌ ChatGPT Work")
  })
})

const [{ createUsageSurface }, { createModalStack }, { createSignal, For }, { runtimeDispatch, runtimeQuery }] = await Promise.all([import("../../../../../src/tui/modules/subscription-usage/surface.js"), import("../../../../../src/tui/components/modal-stack.js"), import("solid-js"), import("../../../../helpers/runtime-dispatch.js")])
describe("Usage selection through new readings", () => {
  const base = fixtures.usageAccounts.sources[0]!
  const accountsOf = (ids: readonly string[]) => ({ ...fixtures.usageAccounts, sources: ids.map((sourceId) => ({ ...base, sourceId, label: `Account ${sourceId}` })) })
  const names = Array.from({ length: 20 }, (_, index) => `n${index}.`)

  async function open(initial: readonly string[]) {
    const modal = createModalStack()
    const [ids, setIds] = createSignal(initial)
    const applied: string[] = []
    const host = {
      modal, showToast: () => {}, foregroundId: () => undefined, auth: () => currentHeld(fixtures.usageAuth("profile")), onLane: () => () => {},
      client: {
        query: runtimeQuery({ "usage.accounts": async () => accountsOf(ids()), "usage.metadata": async () => ({ ...fixtures.usageOpenResult.usage, kind: "usage.metadata" }) }),
        dispatch: runtimeDispatch({ "usage.open": async () => fixtures.usageOpenResult, "usage.refresh": async () => fixtures.usageRefreshResult, "usage.apply_reset": async ({ sourceId }) => { applied.push(sourceId); return { kind: "reset" } } }),
      },
    }
    createUsageSurface(host)()
    const result = await testRender(() => createComponent(ThemeProvider, { mode: "dark", get children() {
      return createComponent(For, { get each() { return modal.stack.slice(-1) }, children: (entry: (typeof modal.stack)[number]) => typeof entry.element === "function" ? entry.element() : entry.element })
    } }), { width: 120, height: 24 })
    const settle = async () => { await new Promise<void>((resolve) => { setImmediate(resolve) }); await result.renderOnce(); await result.renderOnce() }
    await settle(); await settle()
    const rail = () => result.captureCharFrame().split("\n").map((line) => line.slice(0, 37)).filter((line) => /Account n\d/.test(line)).map((line) => line.replace(/[│\s]+/g, " ").trim())
    return {
      result, modal, applied, rail, settle,
      refresh: async (next: readonly string[]) => { setIds(next); modal.input({ name: "r" }); await settle() },
      [Symbol.dispose]() { modal.clear(); result.renderer.destroy() },
    }
  }

  it("holds the place in the account rail when a new reading keeps the selected account", async () => {
    using usage = await open(names)
    for (let step = 0; step < 20; step++) await usage.result.mockMouse.scroll(20, 10, "down")
    await usage.settle()
    const place = usage.rail()
    expect(place.join("\n")).not.toContain("n0.")
    await usage.refresh([...names])
    expect(usage.rail()).toEqual(place)
  })

  it("selects the neighbour of an account that left, and asks about its banked reset on the second key only", async () => {
    using usage = await open(["n0.", "n1.", "n2."])
    usage.modal.input({ name: "down" })
    await usage.refresh(["n0.", "n2."])
    expect(usage.rail().find((line) => line.includes("▌"))).toContain("n2.")
    usage.modal.input({ name: "return" })
    await usage.settle()
    expect(usage.result.captureCharFrame()).not.toContain("Keep reset")
    usage.modal.input({ name: "return" })
    await usage.settle()
    expect(usage.result.captureCharFrame()).toContain("Keep reset")
    usage.modal.input({ name: "return" })
    await usage.settle()
    expect(usage.applied).toEqual(["n2."])
  })
})
