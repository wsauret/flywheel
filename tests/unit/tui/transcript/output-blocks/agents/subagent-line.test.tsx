/** @jsxImportSource @opentui/solid */
import { afterEach, expect, it } from "bun:test"
import { TextAttributes } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { createSignal } from "solid-js"
import type { AgentGroupBlock } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import type { RuntimeSessionDetailView } from "../../../../../../src/protocol/session/session-detail-protocol-types.js"
import type { SubagentControls } from "../../../../../../src/tui/context/agent-cards/subagent-controls.js"
import { SubagentControlsProvider } from "../../../../../../src/tui/context/agent-cards/subagent-controls.js"
import { AgentGroupBlock as AgentBlock } from "../../../../../../src/tui/transcript/output-blocks/agents/agent-group-block.js"
import type { BackgroundIndexState, NestedAgentsFeed } from "../../../../../../src/protocol/client/work/background-index.js"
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

it("hangs the agents of a subagent under it at every depth, also when they arrive late, and opens them", async () => {
  const child = (id: string, status: BackgroundWorkRow["status"], startedAtMs: number, parentRowId?: string): BackgroundWorkRow => ({
    id, kind: "subagent", status, startedAtMs, title: `Goal of ${id}`, cardToolUseId: "dispatch", target: { kind: "session", sessionId: id }, ...(parentRowId === undefined ? {} : { parentRowId }),
  })
  const [index, setIndex] = createSignal<BackgroundIndexState>({ status: "loading" })
  const [block, setBlock] = createSignal<AgentGroupBlock>({ ...base, status: "partial" })
  let railReads = 0
  function countedFeed(): NestedAgentsFeed {
    const feed = createNestedAgents(index)
    return {
      get: feed.get,
      subscribe: (id, notify) => feed.subscribe(id, entries => notify(entries?.map(entry => ({
        ...entry, get rails() { railReads++; return entry.rails },
      })))),
    }
  }
  const opened: string[] = []
  const render = await testRender(() => <TickPoolProvider><ThemeProvider mode="dark"><RowWidthProvider value={{ width: () => 70, report() {} }}>
    <NestedAgentsProvider value={countedFeed()}><NavigationProvider value={(uri) => { opened.push(uri) }}>
      <AgentBlock block={block()} />
    </NavigationProvider></NestedAgentsProvider>
  </RowWidthProvider></ThemeProvider></TickPoolProvider>, { width: 70, height: 10 })
  renders.push(render)
  await render.renderOnce()
  const alone = rowsOf(render)
  expect(alone).toHaveLength(3)
  setIndex({ status: "ready", rows: [child("root", "partial", 1), { ...child("first", "running", 2, "root"), title: "Goal of **first**\nin two lines" }, child("deep", "waiting_on_parent", 3, "first"), { ...child("second", "completed", 4, "root"), durationMs: 65_000 }] })
  await render.renderOnce()
  const rows = rowsOf(render)
  expect(rows[0]).toBe(alone[0])
  expect(rows.slice(1)).toEqual([
    "│ └ ‖ Partial",
    "│ Fixed the issue",
    expect.stringMatching(/^├─ ● Goal of first +Running$/),
    expect.stringMatching(/^│ {2}└─ ○ Goal of deep +Waiting on parent$/),
    expect.stringMatching(/^└─ ✓ Goal of second +1m 5s$/),
  ])
  await render.mockMouse.click(rows[4]!.indexOf("deep"), 4)
  expect(opened).toEqual(["flywheel://session/deep"])
  expect(railReads).toBeGreaterThan(0)
  railReads = 0
  setBlock({ ...block(), duration: 8000 })
  await render.renderOnce()
  expect(rowsOf(render)[0]).toEndWith("8s")
  expect(railReads).toBe(0)
  setBlock({ ...block(), description: "Trace how a transcript row keeps its height across a reconnect", summary: "Fixed the height of the transcript and verified that the scroll position stays where the reader left it." })
  await render.renderOnce()
  const wrapped = rowsOf(render)
  expect(wrapped.slice(1, 5).map(row => row[0])).toEqual(["│", "│", "│", "│"])
  expect(wrapped.slice(5)).toEqual(rows.slice(3))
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
          activeSubagentCount: 0, activeBackgroundCommands: [], activeForegroundBashToolCallIds: [], processorHeldToolCallIds: [],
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
