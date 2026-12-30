import { describe, expect, it } from "bun:test"
import { batch, createRoot, createSignal } from "solid-js"
import type { SessionRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import type { GithubStatusView } from "../../../../../src/protocol/modules/github-status.js"
import type { BudgetView } from "../../../../../src/protocol/session/budget-protocol-types.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { chatRow, countedClient, headerDisplay, headerSettings, readingsText, readyBudget } from "../../header-fixtures.js"

const loadingRow: SessionRow = {
  id: "session-1", kind: "chat", title: "Historical chat", executionCwd: "/project", lifecycleState: "inactive", notices: [],
  inputMode: { kind: "chat" }, lastUpdated: "2026-09-05T06:58:52.057Z", totalsLoading: true,
}

/** Runs `body` under a Solid owner and disposes it, also when an assertion fails. */
async function owned(body: () => void | Promise<void>): Promise<void> {
  await createRoot(async (dispose) => { try { await body() } finally { dispose() } })
}

describe("header readings", () => {
  it("shows the default readings in the person's order", () => owned(() => {
    const header = headerDisplay({ signals: {
      budgetView: () => readyBudget({ cost: 0.97, billedCost: 0.74, averageGenerationTokensPerSecond: 101.2 }), elapsed: () => 190_000,
    } })
    expect(readingsText(header.drawn())).toBe("project · 24% ctx · $0.74 · ~$0.23 · 3m 10s · 101 tok/s")
  }))

  it("measures context against the trigger that the runtime published, and else against the person's threshold", () => owned(() => {
    const [threshold, setThreshold] = createSignal(270_000)
    const [budget, setBudget] = createSignal<BudgetView>(readyBudget({ contextPercent: 43, contextPromptTokens: 85_000, compactionTriggerTokens: 170_000 }))
    const header = headerDisplay({ signals: { budgetView: budget, display: { get compactionThreshold() { return threshold() } } } })
    expect(readingsText(header.drawn())).toBe("project · 50% ctx")
    expect(header.contextCopy()).toMatchObject({ reading: "85,000 tokens used.", detail: "This session compacts by itself at 170,000 tokens." })
    setThreshold(0)
    expect(readingsText(header.drawn())).toBe("project · 43% ctx")
    expect(header.contextCopy()).toMatchObject({ reading: "85,000 tokens used, 43% of the model's window.", detail: "Automatic compaction is off." })

    setBudget(readyBudget({ contextPercent: 95, contextPromptTokens: 258_700 }))
    expect(readingsText(header.drawn())).toBe("project · 95% ctx")
    expect(header.contextCopy()).toMatchObject({ reading: "258,700 tokens used, 95% of the model's window.", detail: "Automatic compaction is off." })
    setThreshold(350_000)
    expect(readingsText(header.drawn())).toBe("project · 74% ctx")

    setBudget(readyBudget({ contextPercent: 90, contextPromptTokens: 900_000, compactionTriggerTokens: 0 }))
    expect(readingsText(header.drawn())).toBe("project · 90% ctx")
    expect(header.contextCopy()).toMatchObject({ reading: "900,000 tokens used, 90% of the model's window.", detail: "This session compacts by itself when the window is full." })
  }))

  it("keeps the time and the context slot while no totals are known, then shows the first that are", () => owned(() => {
    const [budget, setBudget] = createSignal<BudgetView>({ totalsLoading: true })
    const header = headerDisplay({ signals: { budgetView: budget, foregroundSummary: () => loadingRow, elapsed: () => 60_000 } })
    expect(readingsText(header.drawn())).toBe("project · … ctx · totals loading · 1m 00s")
    expect(header.contextCopy()).toBeNull()
    setBudget(readyBudget({ cost: 1, billedCost: 1, averageGenerationTokensPerSecond: 18.24 }))
    expect(readingsText(header.drawn())).toBe("project · 24% ctx · $1.00 · 1m 00s · 18 tok/s")
  }))

  it("reads a stopped session from its row, and a running one from its live time", () => owned(() => {
    const [row, setRow] = createSignal<SessionRow>(chatRow({ lifecycleState: "inactive", durationMs: 12_345_000, contextPercent: 64, contextPromptTokens: 172_800, totalCost: 9.65 }))
    const header = headerDisplay({ signals: { budgetView: () => undefined, foregroundSummary: row, elapsed: () => 60_000 } })
    expect(readingsText(header.drawn())).toBe("project · 64% ctx · ~$9.65 · 3h 25m 45s")
    setRow(chatRow({ durationMs: 120_000 }))
    expect(readingsText(header.drawn())).toBe("project · 0% ctx · 1m 00s")
  }))

  it("keeps the updating mark at every width that shows a number it is about", () => owned(() => {
    const [columns, setColumns] = createSignal(158)
    const budget = readyBudget({ cost: 2, billedCost: 1, averageGenerationTokensPerSecond: 18.24, totalsUpdating: true })
    const row = chatRow({ lifecycleState: "inactive", durationMs: 60_000, totalsUpdating: true })
    const header = headerDisplay({ columns, signals: { budgetView: () => budget, foregroundSummary: () => row } })
    const shown = new Set<string>()
    for (let width = 158; width > 0; width--) {
      setColumns(width)
      shown.add(readingsText(header.drawn()))
    }
    expect([...shown]).toEqual([
      "project · 24% ctx · totals updating · $1.00 · ~$1.00 · 1m 00s · 18 tok/s", "project · 24% ctx · totals updating · $1.00 · ~$1.00 · 1m 00s",
      "project · 24% ctx · totals updating · $1.00 · ~$1.00", "project · 24% ctx · totals updating · $1.00", "project · 24% ctx · totals updating", "project", "",
    ])
  }))

  it("says once that a price is unavailable, after both costs", () => owned(() => {
    const header = headerDisplay({ signals: { budgetView: () => readyBudget({ contextPercent: 0, contextPromptTokens: 0, cost: 38.21875235, billedCost: 5.64677735, priceUnavailable: true }) } })
    expect(readingsText(header.drawn())).toBe("project · 0% ctx · $5.65 · ~$32.57 · price unavailable")
  }))

  it("shows another session's readings by the same choice, and no time while its totals load", () => owned(() => {
    const header = headerDisplay({ settings: headerSettings({ choice: ["time", "money-spent", "context"] }).settings })
    const child = { sessionId: () => "child", summary: () => null, elapsed: () => 65_000 }
    expect(readingsText(header.readingsOf({ ...child, budget: () => readyBudget({ cost: 1, billedCost: 1 }) }))).toBe("1m 05s · $1.00 · 24% ctx")
    const loading = { ...child, budget: () => ({ totalsLoading: true }) as const }
    expect(readingsText(header.readingsOf(loading))).toBe("totals loading · … ctx")
    header.setEditing(true)
    expect(readingsText(header.drawn())).toBe("00s · $0.00 · 24% ctx")
    expect(readingsText(header.readingsOf(loading)), "the editor previews the header, not the viewer").toBe("totals loading · … ctx")
  }))

  it("keeps the last header while the configuration is not published", () => owned(() => {
    const { settings, setSaved } = headerSettings({ choice: ["context"], tabs: 3 })
    const header = headerDisplay({ settings })
    setSaved(undefined)
    expect(readingsText(header.drawn())).toBe("24% ctx")
    expect(header.keptTabs()).toBe(3)
  }))
})

describe("header readings of a module", () => {
  it("come from the module's published view, for the directory and the branch of the chat in front", () => owned(async () => {
    const status: GithubStatusView = { directories: { "/project": { branch: "feature", reading: {
      kind: "commit", pullRequest: { number: 5401, state: "open", review: "approved", url: "https://github.com/acme/repo/pull/5401" }, checks: { state: "running", count: 1, total: 3 },
    } } } }
    const client = { ...countedClient().client, query: runtimeQuery({ githubStatusSnapshot: () => ({ status, snapshotPosition: 1 }) }) }
    const [branch, setBranch] = createSignal("feature")
    const header = headerDisplay({ client, settings: headerSettings({ choice: ["pull-request", "ci", "from-a-newer-build"] }).settings, signals: { branch } })
    expect(header.drawn()).toEqual([])
    await Bun.sleep(0)
    expect(readingsText(header.drawn())).toBe("#5401 ✓ · ci ●")
    expect(header.drawn()[0]?.action).toEqual({ kind: "link", url: "https://github.com/acme/repo/pull/5401" })
    setBranch("next")
    expect(header.drawn()).toEqual([])
    expect(header.chosen().map(({ words }) => words)).toEqual(["asking GitHub", "asking GitHub"])
  }))
})

describe("header readings across a restart of the service", () => {
  it("keep the last reading, muted, until GitHub answers the new service, and drop it for another branch", () => owned(async () => {
    const reading = (number: number) => ({ kind: "commit", pullRequest: { number, state: "open", review: "approved" }, checks: { state: "passed", count: 1, total: 1 } } as const)
    const lanes = fakeLanes()
    const answers: GithubStatusView[] = [
      { directories: { "/project": { branch: "feature", reading: reading(1) } } },
      { directories: {} },
      { directories: { "/project": { branch: "feature", reading: { kind: "empty", reason: "failed" } } } },
      { directories: { "/project": { branch: "feature", reading: reading(2) } } },
      { directories: {} },
      null,
    ]
    const client = { ...countedClient().client, ...lanes.client, query: runtimeQuery({ githubStatusSnapshot: () => ({ status: answers.shift() ?? null, snapshotPosition: 1 }) }) }
    const [branch, setBranch] = createSignal("feature")
    const header = headerDisplay({ client, settings: headerSettings({ choice: ["pull-request", "ci"] }).settings, signals: { branch } })
    const tones = () => header.drawn().flatMap(({ parts }) => parts.map(({ tone }) => tone))
    await Bun.sleep(0)
    expect([readingsText(header.drawn()), tones()]).toEqual(["#1 ✓ · ci ✓", [undefined, "success", undefined, "success"]])
    // First the new service has not asked GitHub yet, and then its first request failed.
    for (const words of ["updating", "GitHub did not answer"]) {
      lanes.open()
      await Bun.sleep(0)
      expect([readingsText(header.drawn()), tones()]).toEqual(["#1 ✓ · ci ✓", ["muted", "muted", "muted", "muted"]])
      expect(header.drawn().map((row) => row.words)).toEqual([`#1 approved, ${words}`, `passed, ${words}`])
    }
    lanes.open()
    await Bun.sleep(0)
    expect([readingsText(header.drawn()), tones()]).toEqual(["#2 ✓ · ci ✓", [undefined, "success", undefined, "success"]])
    lanes.open()
    await Bun.sleep(0)
    setBranch("next")
    expect(header.drawn()).toEqual([])
    setBranch("feature")
    lanes.open()
    await Bun.sleep(0)
    expect(header.drawn()).toEqual([])
  }))

  it("dims the last known branch in its place and says that it is updating, until the new service reads it", () => owned(() => {
    const [branch, setBranch] = createSignal("feature")
    const [branchUpdating, setBranchUpdating] = createSignal(true)
    const header = headerDisplay({ settings: headerSettings({ choice: ["branch"] }).settings, signals: { branch, branchUpdating } })
    expect(header.drawn()).toEqual([{ id: "branch", label: "Branch", parts: [{ text: "feature", tone: "muted" }], words: "feature, updating" }])
    batch(() => { setBranch("next"); setBranchUpdating(false) })
    expect(header.drawn()).toEqual([{ id: "branch", label: "Branch", parts: [{ text: "next" }], words: "next" }])
  }))
})

describe("header edits", () => {
  it("shows an edit before its save lands, so a second quick edit builds on it", () => owned(async () => {
    const { settings, saved } = headerSettings({ choice: ["context", "newer", "time", "branch"] })
    const gate = Promise.withResolvers<void>()
    const header = headerDisplay({ settings: { ...settings, changeHeader: async (change) => { await gate.promise; return settings.changeHeader(change) } } })
    const ids = () => header.chosen().map(({ id }) => id)
    const left = (id: string) => header.save(header.move(id, ids().filter((other) => other !== id), ids().indexOf(id) - 1))
    const saves = [left("branch"), left("branch")]
    expect(ids()).toEqual(["branch", "context", "time"])
    expect(header.saving()).toBe(true)
    gate.resolve()
    await Promise.all(saves)
    expect(header.saving()).toBe(false)
    // The id that this build does not know keeps its place among its neighbors.
    expect(saved()?.choice).toEqual(["branch", "context", "newer", "time"])
  }))

  it("returns to the saved value and says why when a save is refused", () => owned(async () => {
    const toasts: string[] = []
    const header = headerDisplay({
      settings: { ...headerSettings().settings, updateHeaderTabs: async () => ({ ok: false, error: new Error("The configuration is busy. Try again.") }) },
      showToast: ({ message }) => { toasts.push(message) },
    })
    const save = header.save({ kind: "tabs", count: 4 })
    expect(header.keptTabs()).toBe(4)
    await save
    expect(header.keptTabs()).toBe(1)
    expect(toasts).toEqual(["Header update failed: The configuration is busy. Try again."])
  }))

  it("puts a reading behind the last one on screen, not behind the chosen readings that have nothing to say", () => owned(() => {
    const { settings } = headerSettings({ choice: ["context", "branch", "time"] })
    const header = headerDisplay({ settings })
    expect(header.drawn().map(({ id }) => id)).toEqual(["context", "branch"])
    expect(header.move("context", ["branch"], 1)).toEqual({ kind: "move", id: "context", before: "time" })
  }))
})

describe("header work", () => {
  it("starts no request while it ticks, changes, or is dragged", () => owned(() => {
    const { client, requests } = countedClient()
    const [elapsed, setElapsed] = createSignal(1000)
    const [budget, setBudget] = createSignal<BudgetView>(readyBudget())
    const [columns, setColumns] = createSignal(158)
    const header = headerDisplay({ client, columns, signals: { elapsed, budgetView: budget }, settings: headerSettings({ choice: ["time", "context", "money-spent", "branch"] }).settings })
    header.drawn()
    const atMount = requests()
    for (let second = 2; second < 60; second++) {
      setElapsed(second * 1000)
      setBudget(readyBudget({ cost: second, billedCost: second }))
      setColumns(80 + second)
      header.preview(header.move("time", ["context", "money-spent"], second % 3))
      expect(header.drawn().length).toBeGreaterThan(0)
    }
    expect(requests()).toBe(atMount)
  }))
})
