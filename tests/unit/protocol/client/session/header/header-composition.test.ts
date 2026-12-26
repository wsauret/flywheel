import { describe, expect, test } from "bun:test"
import { changeHeaderChoice, DEFAULT_HEADER } from "../../../../../../src/protocol/client/session/header/header-choice.js"
import { composeHeader, countThatFit, headerChoiceSummary, headerRowWords, type HeaderRow } from "../../../../../../src/protocol/client/session/header/header-composition.js"
import { headerStatistics, totalValueCopy } from "../../../../../../src/protocol/client/session/header/session-readings.js"
import { sessionHeaderTime } from "../../../../../../src/protocol/client/work/session-time.js"
import { defineProtocolModule, type HeaderViews } from "../../../../../../src/protocol/protocol-module.js"
import type { BudgetView } from "../../../../../../src/protocol/session/budget-protocol-types.js"

const used = { totalsLoading: false, tokens: 100, cost: 38.21875235, billedCost: 5.64677735, priceUnavailable: false, contextPercent: 9, contextPromptTokens: 64_800, averageGenerationTokensPerSecond: 18.24 } as const satisfies BudgetView
const unused = { ...used, cost: 0, billedCost: 0, contextPercent: 0, contextPromptTokens: 0, averageGenerationTokensPerSecond: undefined }

function views(source: Partial<Parameters<typeof headerStatistics>[0]> = {}, fields: Partial<HeaderViews> = {}): Omit<HeaderViews, "hostCommand"> {
  return {
    surface: "terminal", project: "app", directory: "/repo", branch: "main", read: () => undefined,
    statistics: headerStatistics({ budget: used, elapsedMs: 189_000, elapsedUpdating: false, compactionThreshold: 270_000, ...source }),
    ...fields,
  }
}

const compose = (choice: readonly string[], from = views(), enabled?: Parameters<typeof composeHeader>[0]["enabled"], editing = false) => composeHeader({ choice, enabled, views: from, editing })
const text = (rows: readonly HeaderRow[]) => rows.filter((row) => row.parts.length > 0).map((row) => row.parts.map((part) => part.text).join(" ")).join(" · ")
const row = (rows: readonly HeaderRow[], id: string) => {
  const found = rows.find((candidate) => candidate.id === id)
  if (found === undefined) throw new Error(`No header row ${id}`)
  return found
}

describe("header readings", () => {
  test("the default header reads the project, context, money spent, subscription value, time and token speed", () => {
    expect(text(compose(DEFAULT_HEADER).chosen)).toBe("app · 24% ctx · $5.65 · ~$32.57 · 3m 09s · 18 tok/s")
    expect(row(compose(DEFAULT_HEADER).chosen, "project")).toEqual({ id: "project", label: "Project", parts: [{ text: "app" }], words: "app" })
  })

  test("the web header, which names the project and the branch beside the session title, never shows their readings", () => {
    const { chosen } = compose(["project", "branch"], views({}, { surface: "webview" }), undefined, true)
    expect(chosen).toEqual([
      { id: "project", label: "Project", parts: [], words: "beside the session title, when there is room" },
      { id: "branch", label: "Branch", parts: [], words: "beside the session title, when there is room" },
    ])
  })

  test("readings follow the person's order, and the others keep catalog order with their current words", () => {
    const { chosen, others } = compose(["branch", "time"], views(), [])
    expect(chosen.map(({ label, words }) => [label, words])).toEqual([["Branch", "main"], ["Time", "3m 09s"]])
    expect(others.map(({ label, words }) => [label, words])).toEqual([["Context", "24%"], ["Money spent", "$5.65"], ["Subscription value", "~$32.57"], ["Total value", "~$38.22"], ["Token speed", "18 tok/s"], ["Project", "app"]])
    expect(compose([]).chosen).toEqual([])
  })

  test("an unknown or repeated id takes no place", () => {
    expect(compose(["time", "from-a-newer-build", "time", "context"]).chosen.map(({ id }) => id)).toEqual(["time", "context"])
  })

  test("a reading with nothing to say takes no room and says why", () => {
    const blank = compose([...DEFAULT_HEADER, "branch"], views({}, { statistics: undefined, branch: undefined })).chosen
    expect(text(blank)).toBe("app")
    expect(blank.map(({ words }) => words)).toEqual(["app", "nothing in context yet", "nothing spent yet", "nothing used yet", "no work yet", "not measured yet", "not on a branch"])
    expect(text(compose(DEFAULT_HEADER, views({ budget: unused, elapsedMs: 999 })).chosen)).toBe("app · 0% ctx")
  })

  test("an amount that rounds to no cent takes no room, and its row says that it is not zero", () => {
    const costs = ["money-spent", "subscription-value", "total-value"]
    const some = (cost: number, billedCost: number) => compose(costs, views({ budget: { ...used, cost, billedCost } })).chosen
    const small = some(0.004, 0.003)
    expect(text(small)).toBe("")
    expect(small.map(({ words }) => words)).toEqual(["less than a cent", "less than a cent", "less than a cent"])
    expect(text(some(5.65, 5.647))).toBe("$5.65 · ~$5.65")
  })

  test("while the person edits the header, a chosen reading with nothing to say shows a muted placeholder and keeps its reason", () => {
    const choice = [...DEFAULT_HEADER, "branch", "pull-request", "ci"].filter((id) => id !== "project")
    const empty = views({}, { statistics: undefined, branch: undefined })
    const { chosen } = compose(choice, empty, undefined, true)
    expect(text(chosen)).toBe("0% ctx · $0.00 · ~$0.00 · 00s · … tok/s · no branch · #… · ci …")
    expect(row(chosen, "money-spent")).toEqual({ id: "money-spent", label: "Money spent", parts: [{ text: "$0.00", tone: "muted" }], words: "nothing spent yet" })
    expect(chosen.flatMap(({ parts }) => parts.map(({ tone }) => tone))).toEqual(choice.map(() => "muted"))
    expect(chosen.map(({ words }) => words)).toEqual(compose(choice, empty).chosen.map(({ words }) => words))
    expect(headerRowWords(row(chosen, "time"), true)).toBe("no work yet")
    expect(headerRowWords(row(chosen, "time"), false)).toBe("no room at this width")
    expect(compose([], empty, undefined, true).others.filter(({ parts }) => parts.length > 0).map(({ id }) => id)).toEqual(["project"])
    expect(compose(DEFAULT_HEADER, views(), undefined, true)).toEqual(compose(DEFAULT_HEADER))
    expect(row(compose(["branch"], views({}, { surface: "webview" }), undefined, true).chosen, "branch").parts).toEqual([])
  })

  test("a placeholder never shows an unknown cost as zero, and a remark stands in for the placeholder of its own reading", () => {
    const loading = views({ budget: { totalsLoading: true } })
    expect(text(compose(DEFAULT_HEADER, loading, undefined, true).chosen)).toBe("app · … ctx · totals loading · ~$… · 3m 09s · … tok/s")
    const unpriced = views({ budget: { ...unused, priceUnavailable: true }, elapsedMs: 0 })
    expect(text(compose(DEFAULT_HEADER, unpriced, undefined, true).chosen)).toBe("app · 0% ctx · $… · price unavailable · 00s · … tok/s")
    expect(text(compose(["subscription-value", "money-spent"], unpriced, undefined, true).chosen)).toBe("~$… · price unavailable")
  })

  test("the header marks loading totals once and keeps the time that it knows", () => {
    const loading = views({ budget: { totalsLoading: true } })
    expect(text(compose(DEFAULT_HEADER, loading).chosen)).toBe("app · … ctx · totals loading · 3m 09s")
    for (const only of ["money-spent", "subscription-value"]) expect(text(compose([only], loading).chosen)).toBe("totals loading")
  })

  test("an incomplete price is stated once, after the last cost that the person chose", () => {
    const incomplete = views({ budget: { ...used, priceUnavailable: true } })
    expect(text(compose(DEFAULT_HEADER, incomplete).chosen)).toBe("app · 24% ctx · $5.65 · ~$32.57 · price unavailable · 3m 09s · 18 tok/s")
    expect(text(compose(["subscription-value", "money-spent"], incomplete).chosen)).toBe("~$32.57 · $5.65 · price unavailable")
    expect(text(compose(["money-spent"], incomplete).chosen)).toBe("$5.65 · price unavailable")
    expect(row(compose([], incomplete).others, "money-spent").words).toBe("$5.65, price unavailable")
  })

  test("recalculated totals keep their numbers and are marked once, on the first reading that shows one", () => {
    const updating = views({ budget: { ...used, totalsUpdating: true } })
    expect(text(compose(DEFAULT_HEADER, updating).chosen)).toBe("app · 24% ctx · totals updating · $5.65 · ~$32.57 · 3m 09s · 18 tok/s")
    const { others } = compose([], updating)
    expect(["context", "money-spent", "time", "token-speed"].map((id) => row(others, id))).toMatchObject([
      { words: "24%, totals updating", action: { kind: "context" } }, { words: "$5.65, totals updating" }, { words: "3m 09s" }, { words: "18 tok/s, totals updating" },
    ])
    expect(row(compose(["total-value"], updating).chosen, "total-value").action).toEqual({ kind: "total-value" })
    const unpriced = views({ budget: { ...used, totalsUpdating: true, priceUnavailable: true } })
    expect(text(compose(DEFAULT_HEADER, unpriced).chosen)).toBe("app · 24% ctx · totals updating · $5.65 · ~$32.57 · price unavailable · 3m 09s · 18 tok/s")
    expect(row(compose([], unpriced).others, "money-spent").words).toBe("$5.65, price unavailable, totals updating")
    expect(text(compose(["context"], updating).chosen)).toBe("24% ctx · totals updating")
    expect(text(compose(["money-spent", "context"], unpriced).chosen)).toBe("$5.65 · price unavailable · totals updating · 24% ctx")
    const zero = views({ budget: { ...unused, totalsUpdating: true }, elapsedMs: 0 })
    expect(text(compose(DEFAULT_HEADER, zero).chosen)).toBe("app · 0% ctx · totals updating")
    expect(text(compose(["money-spent", "subscription-value"], zero, undefined, true).chosen)).toBe("totals updating · ~$0.00")
    expect(row(compose([], zero).others, "money-spent").words).toBe("nothing spent yet, totals updating")
  })

  test("the time carries the updating mark only when it is a recorded one, and the speed whenever its totals do", () => {
    const shown = (choice: readonly string[], recorded: Parameters<typeof sessionHeaderTime>[0], budget: BudgetView = { ...used, totalsUpdating: true }) =>
      text(compose(choice, views({ budget, ...sessionHeaderTime(recorded, 60_000) })).chosen)
    const stopped = { lifecycleState: "inactive", durationMs: 189_000, totalsUpdating: true } as const
    expect(shown(["time"], stopped)).toBe("3m 09s · totals updating")
    expect(shown(["time"], { ...stopped, totalsUpdating: undefined })).toBe("3m 09s")
    expect(shown(["time"], { ...stopped, lifecycleState: "active" })).toBe("1m 00s")
    expect(shown(["time"], { lifecycleState: "inactive", totalsUpdating: true })).toBe("1m 00s")
    const opened = sessionHeaderTime({ ...stopped, lifecycleState: "active" }, undefined)
    expect(opened).toEqual({ elapsedMs: 189_000, elapsedUpdating: true })
    expect(shown(["token-speed"], stopped)).toBe("18 tok/s · totals updating")
    expect(shown(["token-speed"], stopped, used)).toBe("18 tok/s")
    expect(shown(["time", "token-speed", "context"], stopped)).toBe("3m 09s · totals updating · 18 tok/s · 24% ctx")
  })

  test("total value adds both amounts, and marks the sum as an estimate only when part of it is subscription value", () => {
    const total = (budget: Partial<typeof unused>, editing = false) => row(compose(["total-value"], views({ budget: { ...used, ...budget } }), [], editing).chosen, "total-value")
    const opens = { kind: "total-value" } as const
    expect(total({})).toEqual({ id: "total-value", label: "Total value", parts: [{ text: "~$38.22" }], words: "~$38.22", action: opens })
    expect(total({ cost: 5.64677735 })).toMatchObject({ parts: [{ text: "$5.65" }], action: opens })
    expect(total({ cost: 32.571975, billedCost: 0 })).toMatchObject({ parts: [{ text: "~$32.57" }], action: opens })
    expect(total(unused)).toEqual({ id: "total-value", label: "Total value", parts: [], words: "nothing used yet" })
    expect(total(unused, true).parts).toEqual([{ text: "$0.00", tone: "muted" }])
  })

  test("total value shares the remarks of the other costs, and opens nothing until its amounts are known", () => {
    const costs = ["money-spent", "subscription-value", "total-value"]
    const loading = views({ budget: { totalsLoading: true } })
    expect(text(compose(costs, loading).chosen)).toBe("totals loading")
    expect(text(compose(["total-value", "money-spent"], loading, undefined, true).chosen)).toBe("totals loading · $…")
    expect(row(compose(costs, loading).chosen, "total-value").action).toBeUndefined()
    const incomplete = views({ budget: { ...used, priceUnavailable: true } })
    expect(text(compose(costs, incomplete).chosen)).toBe("$5.65 · ~$32.57 · ~$38.22 · price unavailable")
    expect(row(compose(costs, incomplete).chosen, "total-value").action).toEqual({ kind: "total-value" })
    const unpriced = row(compose(["total-value"], views({ budget: { ...unused, priceUnavailable: true } })).chosen, "total-value")
    expect(unpriced).toEqual({ id: "total-value", label: "Total value", parts: [{ text: "price unavailable" }], words: "price unavailable" })
  })

  test("the breakdown of total value names both amounts, also a zero one, and says when a price is missing", () => {
    const copy = (budget: Partial<typeof unused>) => totalValueCopy(views({ budget: { ...used, ...budget } }).statistics)
    const meaning = "Subscription value is what that usage would cost at API prices."
    expect(copy({})).toEqual({
      title: "Total value", notes: [meaning],
      amounts: [{ label: "Money spent", amount: "$5.65" }, { label: "Subscription value", amount: "~$32.57" }],
    })
    expect(copy({ cost: 5.64677735 })?.amounts.map(({ amount }) => amount)).toEqual(["$5.65", "~$0.00"])
    expect(copy({ billedCost: 0 })?.amounts.map(({ amount }) => amount)).toEqual(["$0.00", "~$38.22"])
    const unpriced = totalValueCopy(views({ budget: { ...used, priceUnavailable: true } }).statistics)
    expect(unpriced?.notes).toEqual([meaning, "Some usage has no known price, so the real total can be higher."])
    expect(copy(unused)).toBeNull()
  })

  test("a session's recorded totals stand in until its live totals land", () => {
    const recorded = { totalsLoading: false, totalCost: 9.65, totalBilledCost: 0, priceUnavailable: false, contextPercent: 64, contextPromptTokens: 172_800 } as const
    expect(text(compose(DEFAULT_HEADER, views({ budget: undefined, row: recorded })).chosen)).toBe("app · 64% ctx · ~$9.65 · 3m 09s")
    expect(text(compose(DEFAULT_HEADER, views({ row: recorded })).chosen)).toContain("$5.65")
  })

  test("the updating mark follows the totals whose numbers show", () => {
    const recorded = { totalsLoading: false, totalCost: 9.65, totalBilledCost: 0, priceUnavailable: false, contextPercent: 64, contextPromptTokens: 172_800 } as const
    const shown = (source: Parameters<typeof views>[0]) => text(compose(["subscription-value"], views(source)).chosen)
    expect(shown({ row: { ...recorded, totalsUpdating: true } })).toBe("~$32.57")
    expect(shown({ budget: { ...used, totalsUpdating: true }, row: recorded })).toBe("~$32.57 · totals updating")
    expect(shown({ budget: undefined, row: { ...recorded, totalsUpdating: true } })).toBe("~$9.65 · totals updating")
    expect(shown({ budget: { ...used, totalsUpdating: true }, row: { totalsLoading: true } })).toBe("~$32.57 · totals updating")
  })

  test("known totals stay while the other source of them loads", () => {
    const recorded = { totalsLoading: false, totalCost: 9.65, totalBilledCost: 0, priceUnavailable: false, contextPercent: 64, contextPromptTokens: 172_800 } as const
    expect(text(compose(DEFAULT_HEADER, views({ row: { totalsLoading: true } })).chosen)).toBe("app · 24% ctx · $5.65 · ~$32.57 · 3m 09s · 18 tok/s")
    expect(text(compose(DEFAULT_HEADER, views({ budget: { totalsLoading: true }, row: recorded })).chosen)).toBe("app · 64% ctx · ~$9.65 · 3m 09s")
    expect(text(compose(DEFAULT_HEADER, views({ budget: undefined, row: { totalsLoading: true } })).chosen)).toBe("app · … ctx · totals loading · 3m 09s")
  })

  test("context measures against the published trigger, reads as a size with compaction off, and waits for the threshold", () => {
    const context = (source: Parameters<typeof views>[0]) => row(compose(["context"], views(source)).chosen, "context")
    expect(text([context({ budget: { ...used, contextPromptTokens: 85_000, compactionTriggerTokens: 170_000 } })])).toBe("50% ctx")
    expect(text([context({ budget: { ...used, contextPercent: 90, compactionTriggerTokens: 0 } })])).toBe("90% ctx")
    expect(context({ compactionThreshold: 0 })).toMatchObject({ parts: [{ text: "64.8k ctx" }], words: "64.8k tokens", action: { kind: "context" } })
    const waiting = context({ compactionThreshold: undefined })
    expect(waiting).toMatchObject({ parts: [{ text: "… ctx" }], words: "loading" })
    expect(waiting.action).toBeUndefined()
  })

  test("the web words for context are the share that its ring shows, also with compaction off", () => {
    const words = (source: Parameters<typeof views>[0]) => row(compose(["context"], views(source, { surface: "webview" })).chosen, "context").words
    expect(words({ compactionThreshold: 0 })).toBe("9%")
    expect(words({})).toBe("24%")
  })

  test("costs and speed open the statistics that an enabled module provides, and nothing without it", () => {
    const actions = (enabled: Parameters<typeof compose>[2]) => Object.fromEntries(compose([...DEFAULT_HEADER, "branch"], views(), enabled).chosen.map(({ id, action }) => [id, action]))
    const stats = { kind: "command", id: "stats" } as const
    const opened = { project: undefined, context: { kind: "context" }, "money-spent": stats, "subscription-value": stats, time: undefined, "token-speed": stats, branch: undefined } as const
    expect(actions(undefined)).toEqual(opened)
    expect(actions(["subscription-usage"])).toEqual(opened)
    expect(actions([])).toEqual({ ...opened, "money-spent": undefined, "subscription-value": undefined, "token-speed": undefined })
  })

  test("a module's readings join the catalog only while the module is on", () => {
    const module = defineProtocolModule({
      id: "development", domains: [],
      header: [{ id: "bench", label: "Bench", select: ({ directory }) => ({ parts: [{ text: "bench" }, { text: "✓", tone: "success" }], words: `passed in ${directory}`, action: { kind: "link", url: "https://example.com" } }) }],
    })
    const composed = (enabled: Parameters<typeof compose>[2]) => composeHeader({ choice: ["bench", "time"], enabled, modules: [module], views: views(), editing: false })
    expect(composed(["development"]).chosen[0]).toEqual({ id: "bench", label: "Bench", parts: [{ text: "bench" }, { text: "✓", tone: "success" }], words: "passed in /repo", action: { kind: "link", url: "https://example.com" } })
    expect(headerChoiceSummary({ choice: ["bench", "time"], enabled: ["development"], modules: [module] })).toBe("2 of 9 shown")
    expect(composed([]).chosen.map(({ id }) => id)).toEqual(["time"])
    expect(headerChoiceSummary({ choice: ["bench", "time"], enabled: [], modules: [module] })).toBe("1 of 8 shown")
  })

  test("the editor says when a chosen reading has no room, and a reading without text keeps its own reason", () => {
    const { chosen } = compose(["time", "branch"], views({}, { branch: undefined }))
    expect(chosen.map((entry) => headerRowWords(entry, false))).toEqual(["no room at this width", "not on a branch"])
    expect(chosen.map((entry) => headerRowWords(entry, true))).toEqual(["3m 09s", "not on a branch"])
  })
})

test.each([
  [[5, 5, 5], 15, 3],
  [[5, 5, 5], 14, 2],
  [[5, 20, 1], 10, 1],
  [[5], 4, 0],
  [[], 0, 0],
])("widths %j in %d cells show the first %d", (widths, room, shown) => {
  expect(countThatFit(widths, room)).toBe(shown)
})

test("an edit keeps ids that this build does not know, in their place among their neighbors", () => {
  const choice = ["context", "newer", "time", "branch"]
  expect(changeHeaderChoice(choice, { kind: "add", id: "money-spent" })).toEqual([...choice, "money-spent"])
  expect(changeHeaderChoice(choice, { kind: "remove", id: "time" })).toEqual(["context", "newer", "branch"])
  expect(changeHeaderChoice(choice, { kind: "move", id: "branch", before: "time" })).toEqual(["context", "newer", "branch", "time"])
  expect(changeHeaderChoice(choice, { kind: "move", id: "context", before: null })).toEqual(["newer", "time", "branch", "context"])
  const reset = changeHeaderChoice([...choice, "ci"], { kind: "reset" })
  expect(reset).toEqual([...DEFAULT_HEADER, "newer"])
  expect(changeHeaderChoice(reset, { kind: "reset" })).toBe(reset)
  for (const stale of [{ kind: "add", id: "time" }, { kind: "remove", id: "gone" }, { kind: "move", id: "time", before: "branch" }, { kind: "move", id: "gone", before: null }, { kind: "move", id: "time", before: "gone" }] as const) {
    expect(changeHeaderChoice(choice, stale)).toBe(choice)
  }
})
