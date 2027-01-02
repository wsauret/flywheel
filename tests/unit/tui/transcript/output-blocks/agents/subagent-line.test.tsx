/** @jsxImportSource @opentui/solid */
import { afterEach, expect, it, jest, spyOn } from "bun:test"
import { TextAttributes } from "@opentui/core"
import { testRender } from "../../../../../helpers/tui-render.js"
import { createSignal } from "solid-js"
import type { AgentGroupBlock } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import type { RuntimeSessionDetailView } from "../../../../../../src/protocol/session/session-detail-protocol-types.js"
import type { SubagentControls } from "../../../../../../src/tui/context/agent-cards/subagent-controls.js"
import { SubagentControlsProvider } from "../../../../../../src/tui/context/agent-cards/subagent-controls.js"
import { AgentGroupBlock as AgentBlock } from "../../../../../../src/tui/transcript/output-blocks/agents/agent-group-block.js"
import type { BackgroundIndexState } from "../../../../../../src/protocol/client/work/background-index.js"
import type { BackgroundWorkRow } from "../../../../../../src/protocol/session/background-index-protocol-types.js"
import { createNestedAgents, NestedAgentsProvider } from "../../../../../../src/tui/context/agent-cards/nested-agents.js"
import type { ChildCardStatus } from "../../../../../../src/protocol/client/work/session-controls.js"
import { ThemeProvider } from "../../../../../../src/tui/context/theme.js"
import { TickPoolProvider } from "../../../../../../src/tui/context/tick-pool-context.js"
import { RowWidthProvider } from "../../../../../../src/tui/context/transcript/row-width.js"
import { NavigationProvider } from "../../../../../../src/tui/context/navigation.js"
import { resolvedTheme } from "../../../components/composer/frame/prompt-border-fixtures.js"
import { viewerSurface } from "../../../child-viewer/_child-session-viewer-fixtures.js"
import { detailView } from "../../../../../helpers/runtime-views.js"
import { runtimeDispatch } from "../../../../../helpers/runtime-dispatch.js"
import type { FrontendMutation, SubagentSessionAction } from "../../../../../../src/protocol/runtime/app-service-types.js"

const renders: Awaited<ReturnType<typeof testRender>>[] = []
afterEach(() => { for (const render of renders.splice(0)) render.renderer.destroy() })
const base: AgentGroupBlock = {
  kind: "agentGroup", containerKind: "subagent", id: "child", toolUseId: "dispatch", status: "active",
  label: "Explorer", description: "Trace rendering", model: "model high", totalToolCount: 3, totalTokens: 900,
  duration: 7000, children: [], timestamp: 1, linkUri: "flywheel://session/child",
  activity: { name: "Read", detail: "src/file.ts" }, summary: "Fixed the issue",
}

/** The controls of a child whose held row admits `actions`. */
function heldChild(actions: readonly SubagentSessionAction[]): SubagentControls {
  const row = viewerSurface("subagent").summary()
  if (row?.kind !== "subagent") throw new Error("expected a subagent row")
  return {
    details: { retain: () => ({ release() {} }), view: () => detailView({ ...row, admittedActions: actions }) },
    client: { dispatch: runtimeDispatch({}) }, report: (message) => { throw new Error(message) },
  }
}

async function renderBlock(block: () => AgentGroupBlock, width = 100, controls?: SubagentControls, childStatus?: () => ChildCardStatus, open: (uri: string) => void = () => {}) {
  const render = await testRender(() => <TickPoolProvider><ThemeProvider mode="dark"><RowWidthProvider value={{ width: () => width, report() {} }}>
    <SubagentControlsProvider value={controls}><NavigationProvider value={open}>
      <AgentBlock block={block()} {...(childStatus === undefined ? {} : { childStatus })} processControls={{ status: () => undefined, onStop() {}, onDetach() {}, onStopChild() {} }} />
    </NavigationProvider></SubagentControlsProvider>
  </RowWidthProvider></ThemeProvider></TickPoolProvider>, { width, height: 8 })
  renders.push(render)
  await render.renderOnce()
  return render
}

/** The rows that hold text, without the spaces at their end. */
const rowsOf = (render: { captureCharFrame(): string }) => render.captureCharFrame().split("\n").map((row) => row.trimEnd()).filter((row) => row !== "")
const spanWith = (render: Awaited<ReturnType<typeof renderBlock>>, words: string) => render.captureSpans().lines.flatMap(({ spans }) => spans).find(({ text }) => text.includes(words))

it.each([
  [{ status: "active" }, "●", "primary", "Read src/file.ts", undefined],
  [{ status: "queued" }, "○", "textMuted", "Queued", undefined],
  [{ status: "completed" }, "✓", "success", "Fixed the issue", undefined],
  [{ status: "partial" }, "‖", "textMuted", "Partial", "Fixed the issue"],
  [{ status: "error", failure: { title: "Failed", message: "Rate limited", guidance: "" } }, "✗", "error", "Failed", "Rate limited"],
  [{ status: "paused", pausedBy: "person" }, "‖", "textMuted", "Interrupted", "Interrupted by you"],
  [{ status: "paused", pausedBy: "agent" }, "‖", "textMuted", "Interrupted", "Interrupted by the parent"],
  [{ status: "paused", pausedBy: "runtime" }, "‖", "textMuted", "Interrupted", "Interrupted by Flywheel"],
  [{ status: "interrupted" }, "‖", "textMuted", "Interrupted", undefined],
  [{ status: "stopped" }, "–", "textMuted", "Canceled", undefined],
  [{ status: "cancelled" }, "–", "textMuted", "Canceled by the parent", undefined],
] as const)("shows %j as an identity above its state, with a quiet line only when it has more to say", async (state, mark, color, fact, quiet) => {
  const render = await renderBlock(() => ({ ...base, ...state }), 70)
  expect(rowsOf(render)).toEqual(["• Explorer · Trace rendering · model high · 7s", `  └ ${mark} ${fact}`, ...(quiet === undefined ? [] : [`  ${quiet}`])])
  const persona = spanWith(render, "Explorer")
  expect(persona?.fg.equals(resolvedTheme.accent)).toBe(true)
  expect((persona?.attributes ?? 0) & (TextAttributes.BOLD | TextAttributes.BLINK)).toBe(TextAttributes.BOLD)
  expect(spanWith(render, mark)?.fg.equals(resolvedTheme[color])).toBe(true)
  if (state.status === "active") {
    expect(spanWith(render, "Read")?.fg.equals(resolvedTheme.chatCodeType)).toBe(true)
    expect(spanWith(render, "src/file.ts")?.fg.equals(resolvedTheme.textSubtle)).toBe(true)
  }
})

it("shows the wait of an agent that still initializes, then leads its step with the quiet word of its environment", async () => {
  const [block, setBlock] = createSignal<AgentGroupBlock>({ ...base, duration: 0, activity: undefined })
  const [status, setStatus] = createSignal<ChildCardStatus>({ waitingOn: undefined, environmentWait: "Starting machine" })
  const render = await renderBlock(block, 70, undefined, status)
  expect(rowsOf(render)).toEqual(["• Explorer · Trace rendering · model high · 0s", "  └ ○ Starting machine"])
  setBlock(base)
  setStatus({ waitingOn: undefined, environmentLabel: "cloud" })
  await render.renderOnce()
  expect(rowsOf(render)[1]).toBe("  └ ● cloud · Read src/file.ts")
  expect(spanWith(render, "cloud")?.fg.equals(resolvedTheme.textMuted)).toBe(true)
  setStatus({ waitingOn: undefined })
  await render.renderOnce()
  expect(rowsOf(render)[1]).toBe("  └ ● Read src/file.ts")
})

it.each([48, 80])("wraps the stored model, effort and completed or partial result at %i columns", async width => {
  const description = "Trace how a transcript row keeps its height across a reconnect"
  const summary = "Fixed the height of the transcript and verified that the scroll position stays where the reader left it."
  const model = "long-serving-model-name medium"
  for (const status of ["completed", "partial"] as const) {
    const render = await renderBlock(() => ({ ...base, description, model, summary, status }), width)
    const state = status === "completed" ? "✓" : "‖ Partial"
    expect(rowsOf(render).map(row => row.trim()).join(" ")).toBe(`• Explorer · ${description} · ${model} · 7s └ ${state} ${summary}`)
  }
})

it("puts the controls right after the identity under the pointer without moving the row", async () => {
  const render = await renderBlock(() => ({ ...base, status: "error", failure: { title: "Failed", message: "Rate limited", guidance: "" }, linkUri: "flywheel://session/child" }), 100, heldChild(["subagent.resume", "background.terminate"]))
  const rest = rowsOf(render)
  expect(rest).toEqual(["• Explorer · Trace rendering · model high · 7s", "  └ ✗ Failed", "  Rate limited"])
  await render.mockMouse.moveTo(5, 0)
  await render.renderOnce()
  expect(rowsOf(render)).toEqual([expect.stringMatching(/ · 7s\s{2,3}Resume\s{2,4}Cancel$/), rest[1], rest[2]])
  expect(spanWith(render, "Trace rendering")?.fg.equals(resolvedTheme.textBright)).toBe(true)
  await render.mockMouse.moveTo(5, 5)
  await render.renderOnce()
  expect(rowsOf(render)).toEqual(rest)
})

it("puts the controls on the identity line also where it is full, without moving the row", async () => {
  const opened: string[] = []
  const render = await renderBlock(() => base, 50, heldChild(["subagent.interrupt", "background.terminate"]), undefined, (uri) => opened.push(uri))
  const rest = rowsOf(render)
  await render.mockMouse.moveTo(5, 0)
  await render.renderOnce()
  const rows = rowsOf(render)
  expect(rows).toEqual([expect.stringMatching(/^• Explorer · Trace.*Interrupt\s+Cancel$/), rest[1]])
  await render.mockMouse.click(rows[0]!.indexOf("Cancel"), 0)
  expect(opened).toEqual([])
})

const child = (id: string, status: BackgroundWorkRow["status"], startedAtMs: number, fields: Partial<BackgroundWorkRow> = {}): BackgroundWorkRow => ({
  id, kind: "subagent", status, startedAtMs, title: `Goal of ${id}`, cardToolUseId: "dispatch", parentRowId: "root", target: { kind: "session", sessionId: id }, ...fields,
})
const ROOT: BackgroundWorkRow = { id: "root", kind: "subagent", title: "Root", status: "running", startedAtMs: 1, cardToolUseId: "dispatch" }
const FLASH = { persona: "Explorer", model: "kimi-k3.2-flash", effort: "low" }
const ASTRA = { model: "gpt-6.3-astra", effort: "medium" }

/** A subagent's block with the background index of its chat. */
async function renderFamily(initial: AgentGroupBlock, rows: readonly BackgroundWorkRow[], width: number) {
  const [index, setIndex] = createSignal<BackgroundIndexState>({ status: "ready", rows: [ROOT, ...rows] })
  const [block, setBlock] = createSignal(initial)
  const opened: string[] = []
  const render = await testRender(() => <TickPoolProvider><ThemeProvider mode="dark"><RowWidthProvider value={{ width: () => width, report() {} }}>
    <NestedAgentsProvider value={createNestedAgents(index)}><NavigationProvider value={(uri) => { opened.push(uri) }}>
      <AgentBlock block={block()} childStatus={() => ({ waitingOn: undefined, environmentLabel: "cloud" })} />
    </NavigationProvider></NestedAgentsProvider>
  </RowWidthProvider></ThemeProvider></TickPoolProvider>, { width, height: 32 })
  renders.push(render)
  await render.renderOnce()
  return { render, opened, setBlock, block, publish: (next: readonly BackgroundWorkRow[]) => setIndex({ status: "ready", rows: [ROOT, ...next] }) }
}

const MIXED = [
  child("callers", "completed", 2, { ...FLASH, title: "Find every caller of the reconnect timer in the relay and the phone host", durationMs: 260_000 }),
  child("retry", "completed", 3, { persona: "Advisor", model: "claude-opus-5.6", effort: "low", title: "Compare three retry schedules", durationMs: 187_000 }),
  child("limit", "waiting_on_parent", 4, { ...ASTRA, persona: "Implementer", title: "Limit the retry delay and retry at once after a wake" }),
  child("tests", "completed", 5, { ...FLASH, parentRowId: "limit", title: "List the tests that wait on the old delay", durationMs: 72_000 }),
  child("windows", "failed", 6, { ...ASTRA, persona: "General", title: "Reproduce the sleep bug on Windows", durationMs: 41_000 }),
  child("draft", "completed", 7, { ...FLASH, title: "Check how the phone keeps its draft", durationMs: 36_000 }),
]

it("groups the agents under a subagent by type and model, hangs each level from its parent's mark, and ends the times at one edge", async () => {
  const { render, opened } = await renderFamily(base, MIXED, 100)
  expect(rowsOf(render)).toEqual([
    "• Explorer · Trace rendering · model high · 7s",
    "  └ ● cloud · 1 agent working · 4 done · 1 failed",
    "    ├ 2 Explorer agents · kimi-k3.2-flash low",
    "    │ ├ ✓ Find every caller of the reconnect timer in the relay and the phone host            4m 20s",
    "    │ └ ✓ Check how the phone keeps its draft                                                    36s",
    "    ├ ✓ Advisor · Compare three retry schedules · claude-opus-5.6 low                          3m 7s",
    "    ├ ○ Implementer · Limit the retry delay and retry at … · gpt-6.3-astra medium  Waiting on parent",
    "    │ └ ✓ Explorer · List the tests that wait on the old delay · kimi-k3.2-flash low          1m 12s",
    "    └ ✗ General · Reproduce the sleep bug on Windows · gpt-6.3-astra medium             Failed · 41s",
  ])
  expect(spanWith(render, "1 failed")?.fg.equals(resolvedTheme.error)).toBe(true)
  expect(spanWith(render, "Failed")?.fg.equals(resolvedTheme.error)).toBe(true)
  const persona = spanWith(render, "Advisor")
  expect(persona?.fg.equals(resolvedTheme.accent)).toBe(true)
  expect((persona?.attributes ?? 0) & TextAttributes.BOLD).toBe(TextAttributes.BOLD)
  // A group has no session, and a row opens its own.
  await render.mockMouse.click(10, 2)
  expect(opened).toEqual([])
  await render.mockMouse.click(10, 7)
  expect(opened).toEqual(["flywheel://session/tests"])
})

it("gives the model its own line in a narrow terminal, and cuts only the name", async () => {
  const { render } = await renderFamily(base, MIXED, 60)
  expect(rowsOf(render).slice(1)).toEqual([
    "  └ ● cloud · 1 agent working · 4 done · 1 failed",
    "    ├ 2 Explorer agents · kimi-k3.2-flash low",
    "    │ ├ ✓ Find every caller of the reconnect timer …  4m 20s",
    "    │ └ ✓ Check how the phone keeps its draft            36s",
    "    ├ ✓ Advisor · Compare three retry schedules        3m 7s",
    "    │   claude-opus-5.6 low",
    "    ├ ○ Implementer · Limit the retry de…  Waiting on parent",
    "    │ │ gpt-6.3-astra medium",
    "    │ └ ✓ Explorer · List the tests that wait on th…  1m 12s",
    "    │     kimi-k3.2-flash low",
    "    └ ✗ General · Reproduce the sleep bug on …  Failed · 41s",
    "        gpt-6.3-astra medium",
  ])
})

it("keeps every row in place when the agents and then the subagent end, with the rail unbroken past wrapped and quiet lines", async () => {
  const twenty = (status: BackgroundWorkRow["status"]) => Array.from({ length: 20 }, (_, at) => child(`read-${at}`, status, at + 2, { ...FLASH, ...(status === "completed" ? { durationMs: 60_000 + at * 1000 } : { activeTime: { recordedMs: 60_000 + at * 1000 } }) }))
  const { render, setBlock, publish } = await renderFamily(base, twenty("running"), 60)
  const running = rowsOf(render)
  expect(running).toHaveLength(23)
  expect(running[1]).toBe("  └ ● cloud · 20 agents working")
  expect(running[2]).toBe("    └ 20 Explorer agents · kimi-k3.2-flash low")
  publish(twenty("completed"))
  await render.renderOnce()
  expect(rowsOf(render)[1]).toBe("  └ ● cloud · Read src/file.ts")
  expect(rowsOf(render).slice(2)).toEqual(running.slice(2).map((row) => row.replace("●", "✓")))
  setBlock({ ...base, status: "completed", summary: "Fixed the height of the transcript and verified that the scroll position stays." })
  await render.renderOnce()
  const ended = rowsOf(render)
  expect(ended.slice(1, 4)).toEqual(["  └ ✓ Fixed the height of the transcript and verified that", "    │ the scroll position stays.", running[2]!])
  expect(ended.slice(3)).toEqual(running.slice(2).map((row) => row.replace("●", "✓")))
  setBlock({ ...base, status: "error", failure: { title: "Failed", message: "Rate limited", guidance: "" } })
  await render.renderOnce()
  expect(rowsOf(render).slice(1, 4)).toEqual(["  └ ✗ Failed", "    │ Rate limited", running[2]!])
})

it("counts the time of a working agent and draws no other row again", async () => {
  jest.useFakeTimers({ now: 1_000_000 })
  // The process-wide count of fake timers also holds what earlier tests left behind, so the test counts the clocks that start here.
  using clocks = spyOn(globalThis, "setInterval")
  try {
    let reads = 0
    const settled = new Proxy(child("done", "completed", 2, { ...FLASH, durationMs: 9_000 }), { get: (target, key: keyof BackgroundWorkRow) => { if (key === "title") reads += 1; return target[key] } })
    const { render, publish } = await renderFamily(base, [settled, child("works", "running", 3, { ...FLASH, activeTime: { recordedMs: 127_000, openedAtMs: 999_000 } })], 60)
    expect(rowsOf(render).slice(3)).toEqual(["      ├ ✓ Goal of done                     9s", "      └ ● Goal of works                 2m 8s"])
    jest.advanceTimersByTime(2_000)
    await render.renderOnce()
    expect(rowsOf(render)[4]).toBe("      └ ● Goal of works                2m 10s")
    publish([settled, child("works", "completed", 3, { ...FLASH, durationMs: 130_000 })])
    await render.renderOnce()
    expect(rowsOf(render)[4]).toBe("      └ ✓ Goal of works                2m 10s")
    expect(clocks.mock.calls.filter(([, ms]) => ms === 1_000)).toHaveLength(1)
    reads = 0
    jest.advanceTimersByTime(5_000)
    await render.renderOnce()
    expect(reads).toBe(0)
  } finally { jest.useRealTimers() }
})

it("shows the agents that arrive late under a subagent, and a workflow in its own words", async () => {
  const { render, publish } = await renderFamily({ ...base, status: "partial" }, [], 70)
  const alone = rowsOf(render)
  expect(alone).toEqual(["• Explorer · Trace rendering · model high · 7s", "  └ ‖ Partial", "  Fixed the issue"])
  publish([child("old", "completed", 2, { title: "Goal of **old**\nin two lines" }), child("flow", "running", 3, { kind: "workflow", title: "Review the change" })])
  await render.renderOnce()
  expect(rowsOf(render)).toEqual([
    alone[0]!, "  └ ‖ cloud · 1 agent working · 1 done", "    │ Fixed the issue",
    "    ├ ✓ Goal of old      Completed", "    └ ● Review the change  Running",
  ])
})

it("dispatches admitted Interrupt and person Resume, preserving the held detail across line updates", async () => {
  const [block, setBlock] = createSignal<AgentGroupBlock>(base)
  const original = viewerSurface("subagent").summary()!
  if (original.kind !== "subagent") throw new Error("expected a subagent row")
  const [row, setRow] = createSignal({ ...original, admittedActions: ["subagent.interrupt", "subagent.resume"] as const })
  const dispatched: unknown[] = []
  const answered = async (mutation: FrontendMutation) => { dispatched.push(mutation); return { ok: true as const } }
  const [model, setModel] = createSignal("current")
  let retains = 0
  let releases = 0
  const render = await renderBlock(block, 100, {
    roleView: () => ({ assignments: {}, serving: { slot: { kind: "role", roleId: "chat" }, selection: { model: model(), effort: "low" } } }),
    details: {
      retain: () => { retains++; return { release: () => { releases++ } } },
      view: (): RuntimeSessionDetailView => ({
        id: "child", source: "durable", kind: "subagent", conversationId: "conversation", budget: null, row: row(),
        status: {
          activity: "idle", activityStartedAt: 0, settledOutputPosition: null, connectionState: "connected",
          workingChildCount: 0, activeBackgroundCommands: [], activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [],
          waitingOnBackgroundWork: false, startedAt: 0, streamingStartedAt: null,
          accumulatedActiveMs: 0, compactionStartedAt: null, replyWaits: [],
        },
      }),
    },
    // Answers only the subagent controls.
    client: { dispatch: runtimeDispatch({ "subagent.interrupt": answered, "subagent.resume": answered }) },
    report: (message) => { throw new Error(message) },
  })
  const click = async (label: string) => {
    const y = 0
    await render.mockMouse.moveTo(3, y)
    await render.renderOnce()
    const rows = render.captureCharFrame().split("\n")
    expect(rows[y]).toContain(label)
    const span = (name: string) => render.captureSpans().lines[y]!.spans.find(({ text }) => text.includes(name))!
    expect(span(label).bg.equals(resolvedTheme.primary)).toBe(false)
    expect(span(label).fg.equals(resolvedTheme.primaryBright)).toBe(true)
    if (label === "Interrupt") expect(span(label).bg.equals(span("Cancel").bg)).toBe(false)
    await render.mockMouse.moveTo(rows[y]!.indexOf(label), y)
    await render.renderOnce()
    expect(span(label).bg.equals(resolvedTheme.primary)).toBe(true)
    // The control, not the line, is what a press here would use.
    expect(spanWith(render, "Trace rendering")!.fg.equals(resolvedTheme.text)).toBe(true)
    if (label === "Interrupt") expect(span("Cancel").bg.equals(resolvedTheme.warning)).toBe(false)
    await render.mockMouse.click(rows[y]!.indexOf(label) + 1, y)
  }
  expect(rowsOf(render)[0]).toContain("current low")
  setModel("next")
  await render.renderOnce()
  expect(rowsOf(render)[0]).toContain("next low")
  await click("Interrupt")
  setBlock({ ...base, activity: { name: "Tested", detail: "rendering" }, totalTokens: 901 })
  await render.renderOnce()
  expect(retains).toBe(1)
  expect(releases).toBe(0)
  setBlock({ ...base, status: "paused", pausedBy: "person" })
  setRow({ ...row(), admittedActions: ["subagent.interrupt", "subagent.resume"] as const })
  await render.renderOnce()
  expect(render.captureCharFrame()).toMatch(/└ ‖ Interrupted[^]*\n {2}Interrupted by you/)
  expect(render.captureCharFrame()).not.toContain("Cancel")
  await click("Resume")
  expect(dispatched).toEqual([{ type: "subagent.interrupt", sessionId: "child" }, { type: "subagent.resume", sessionId: "child" }])
  setBlock({ ...base, status: "completed" })
  await render.renderOnce()
  expect(releases).toBe(1)
  expect(render.captureCharFrame()).not.toContain("Resume")
  render.renderer.destroy()
  renders.pop()
  expect(releases).toBe(1)
})

it("leaves the controls on the later Resume only", async () => {
  const render = await renderBlock(() => ({ ...base, status: "interrupted", interruption: "resumed" }), 100, {
    ...heldChild(["subagent.resume", "background.terminate"]),
    roleView: () => { throw new Error("The prior run read the current model") },
  })
  await render.mockMouse.moveTo(5, 0)
  await render.renderOnce()
  expect(rowsOf(render)).toEqual(["• Explorer · Trace rendering · model high · 7s", "  └ ‖ Interrupted", "  Resumed"])
})

it("offers a forked chat's copy no control and no reading of the child, and opens it only while the child exists", async () => {
  const [block, setBlock] = createSignal<AgentGroupBlock>({ ...base, status: "interrupted", copied: true })
  const opened: string[] = []
  const render = await renderBlock(block, 100, {
    details: { retain: () => { throw new Error("The copy read the child") }, view: () => undefined },
    client: { dispatch: runtimeDispatch({}) }, report: (message) => { throw new Error(message) },
  }, undefined, (uri) => { opened.push(uri) })
  await render.mockMouse.click(5, 0)
  await render.renderOnce()
  expect(rowsOf(render)).toEqual(["• Explorer · Trace rendering · model high · 7s", "  └ ‖ Interrupted"])
  const { linkUri: _linkUri, ...gone } = block()
  setBlock(gone)
  await render.renderOnce()
  await render.mockMouse.click(5, 0)
  await render.renderOnce()
  expect(rowsOf(render)).toEqual(["• Explorer · Trace rendering · model high · 7s", "  └ ‖ Interrupted"])
  expect(opened).toEqual(["flywheel://session/child"])
})
