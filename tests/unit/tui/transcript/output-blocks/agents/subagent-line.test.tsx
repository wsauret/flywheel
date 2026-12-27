/** @jsxImportSource @opentui/solid */
import { afterEach, expect, it } from "bun:test"
import { testRender } from "@opentui/solid"
import { TextAttributes } from "@opentui/core"
import { createSignal } from "solid-js"
import type { AgentGroupBlock } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import type { RuntimeSessionDetailView } from "../../../../../../src/protocol/session/session-detail-protocol-types.js"
import type { SubagentControls } from "../../../../../../src/tui/context/agent-cards/subagent-controls.js"
import { SubagentControlsProvider } from "../../../../../../src/tui/context/agent-cards/subagent-controls.js"
import { AgentGroupBlock as AgentBlock } from "../../../../../../src/tui/transcript/output-blocks/agents/agent-group-block.js"
import type { ChildCardStatus } from "../../../../../../src/protocol/client/work/session-controls.js"
import { ThemeProvider } from "../../../../../../src/tui/context/theme.js"
import { TickPoolProvider } from "../../../../../../src/tui/context/tick-pool-context.js"
import { RowWidthProvider } from "../../../../../../src/tui/context/transcript/row-width.js"
import { NavigationProvider } from "../../../../../../src/tui/context/navigation.js"
import { resolvedTheme } from "../../../components/composer/frame/prompt-border-fixtures.js"
import { viewerSurface } from "../../../child-viewer/_child-session-viewer-fixtures.js"
import { runtimeDispatch } from "../../../../../helpers/runtime-dispatch.js"
import type { FrontendMutation } from "../../../../../../src/protocol/runtime/app-service-types.js"

const renders: Awaited<ReturnType<typeof testRender>>[] = []
afterEach(() => { for (const render of renders.splice(0)) render.renderer.destroy() })
const base: AgentGroupBlock = {
  kind: "agentGroup", containerKind: "subagent", id: "child", toolUseId: "dispatch", status: "active",
  label: "Explorer", description: "Trace rendering", model: "model high", totalToolCount: 3, totalTokens: 900,
  duration: 7000, children: [], timestamp: 1, linkUri: "flywheel://session/child",
  activity: { name: "Read", detail: "src/file.ts" }, summary: "Fixed the issue",
}

async function renderBlock(block: () => AgentGroupBlock, width = 100, controls?: SubagentControls, childStatus?: () => ChildCardStatus) {
  const render = await testRender(() => <TickPoolProvider><ThemeProvider mode="dark"><RowWidthProvider value={{ width: () => width, report() {} }}>
    <SubagentControlsProvider value={controls}><NavigationProvider value={() => {}}>
      <AgentBlock block={block()} {...(childStatus === undefined ? {} : { childStatus })} processControls={{ status: () => undefined, onStop() {}, onDetach() {}, onStopChild() {} }} />
    </NavigationProvider></SubagentControlsProvider>
  </RowWidthProvider></ThemeProvider></TickPoolProvider>, { width, height: 8 })
  renders.push(render)
  await render.renderOnce()
  return render
}

it.each([
  ["active", "●", "primary"], ["completed", "✓", "success"], ["partial", "◐", "warning"],
  ["error", "✗", "error"], ["paused", "‖", "warning"], ["interrupted", "‖", "warning"],
  ["stopped", "–", "textMuted"], ["cancelled", "–", "textMuted"], ["queued", "○", "textMuted"],
] as const)("shows the %s line with its status color and keeps time only in the header", async (status, glyph, color) => {
  const block: AgentGroupBlock = status === "error"
    ? { ...base, status, failure: { title: "Failed", message: "Rate limited", guidance: "" } }
    : status === "paused" ? { ...base, status, pausedBy: "person" }
    : status === "interrupted" ? { ...base, status, children: [{
      kind: "tool", id: "read", name: "read", action: "file_read", presentation: base.activity!, status: "pending", timestamp: 1,
    }] } : { ...base, status }
  const render = await renderBlock(() => block, 70)
  const rows = render.captureCharFrame().split("\n")
  const header = rows.find((row) => row.includes("Explorer")) ?? ""
  const line = rows.find((row) => row.includes(`└ ${glyph}`)) ?? ""
  expect(header).toContain("model high · 7s")
  expect(line).not.toContain("7s")
  const capturedSpans = render.captureSpans().lines.flatMap(({ spans }) => spans)
  expect(capturedSpans.find(({ text }) => text === glyph)?.fg.equals(resolvedTheme[color])).toBe(true)
  expect(capturedSpans.find(({ text }) => text.includes(" · 7s"))?.fg.equals(resolvedTheme.textSubtle)).toBe(true)
  if (status === "stopped") expect(line.trim()).toBe("└ – Canceled")
  if (status === "cancelled") expect(line.trim()).toBe("└ – Canceled by the parent")
  if (status === "interrupted") {
    expect(line.trim()).toBe("└ ‖ Interrupted")
    expect(render.captureCharFrame()).not.toMatch(/Read|src\/file\.ts/)
    const persona = capturedSpans.find(({ text }) => text.includes("Explorer"))
    expect(persona).toBeDefined()
    expect(persona!.attributes & TextAttributes.STRIKETHROUGH).toBe(0)
  }
  if (status === "partial") expect(line).toContain("Partial: Fixed the issue")
  if (status === "active") {
    expect(capturedSpans.find(({ text }) => text === "Read")?.fg.equals(resolvedTheme.chatCodeType)).toBe(true)
    expect(capturedSpans.find(({ text }) => text.includes("src/file.ts"))?.fg.equals(resolvedTheme.text)).toBe(true)
  }
})

it("shows the wait of an agent that still initializes, then leads its line with the quiet word of its environment", async () => {
  const [block, setBlock] = createSignal<AgentGroupBlock>({ ...base, duration: 0, activity: undefined })
  const [status, setStatus] = createSignal<ChildCardStatus>({ waitingOn: undefined, environmentWait: "Starting machine" })
  const render = await renderBlock(block, 70, undefined, status)
  expect(render.captureCharFrame()).toMatch(/Initializing\.\.\.[^]*└ ○ Starting machine/)
  setBlock(base)
  setStatus({ waitingOn: undefined, environmentLabel: "cloud" })
  await render.renderOnce()
  expect(render.captureCharFrame()).toContain("└ ● cloud · Read src/file.ts")
  const spans = render.captureSpans().lines.flatMap((line) => line.spans)
  expect(spans.find(({ text }) => text.includes("cloud"))?.fg.equals(resolvedTheme.textMuted)).toBe(true)
  setStatus({ waitingOn: undefined })
  await render.renderOnce()
  expect(render.captureCharFrame()).toContain("└ ● Read src/file.ts")
})

it("drops the model before cutting the goal, keeping time and controls", async () => {
  for (const [width, model, goal] of [
    [80, true, true], [65, true, true], [52, false, true], [44, false, false],
  ] as const) {
    const [block, setBlock] = createSignal(base)
    const render = await renderBlock(block, width)
    const header = render.captureCharFrame().split("\n").find((row) => row.includes("Explorer")) ?? ""
    expect(header).not.toContain("tokens")
    expect(header).not.toContain("operations")
    expect(header.includes("model high")).toBe(model)
    expect(header.includes("Trace rendering")).toBe(goal)
    for (const text of ["Explorer", "Trace", " · 7s", "↗ Open", "Cancel"]) expect(header).toContain(text)
    if (!goal) expect(header).toContain("… · 7s")
    const spans = render.captureSpans().lines[0]!.spans
    expect(spans.find(({ text }) => text.includes("Trace"))?.fg.equals(resolvedTheme.text)).toBe(true)
    if (model) expect(spans.find(({ text }) => text.includes("model high"))?.fg.equals(resolvedTheme.textSubtle)).toBe(true)
    if (width === 80) expect(header).toContain("Explorer · Trace rendering · model high · 7s")
    if (width === 65) {
      setBlock({ ...base, model: "longer model medium" })
      await render.renderOnce()
      expect(render.captureCharFrame()).toContain("Explorer · Trace rendering · 7s")
    }
  }
})

it("highlights the persona and Open control while the card is hovered", async () => {
  const render = await renderBlock(() => base)
  const headerSpans = () => render.captureSpans().lines[0]!.spans
  expect(headerSpans().find(({ text }) => text === "Explorer")?.fg.equals(resolvedTheme.text)).toBe(true)
  expect(headerSpans().find(({ text }) => text.includes("↗ Open"))?.fg.equals(resolvedTheme.primary)).toBe(true)
  await render.mockMouse.moveTo(5, 0)
  await render.renderOnce()
  const hovered = headerSpans()
  expect(hovered.find(({ text }) => text === "Explorer")?.fg.equals(resolvedTheme.textBright)).toBe(true)
  expect(hovered.find(({ text }) => text === "Explorer")?.bg.equals(resolvedTheme.backgroundElement)).toBe(true)
  const open = hovered.find(({ text }) => text.includes("↗ Open"))
  expect(open?.fg.equals(resolvedTheme.primaryBright)).toBe(true)
  expect((open?.attributes ?? 0) & TextAttributes.BOLD).toBe(TextAttributes.BOLD)
  const cancel = () => headerSpans().find(({ text }) => text.includes("Cancel"))!
  expect(cancel().bg.equals(resolvedTheme.warning)).toBe(false)
  await render.mockMouse.moveTo(render.captureCharFrame().indexOf("Cancel") - 1, 0)
  await render.renderOnce()
  expect(cancel().bg.equals(resolvedTheme.warning)).toBe(true)
  expect(headerSpans().find(({ text }) => text.includes("↗ Open"))?.fg.equals(resolvedTheme.primary)).toBe(true)
  expect(headerSpans().find(({ text }) => text === "Explorer")?.bg.equals(resolvedTheme.backgroundElement)).toBe(false)
  await render.mockMouse.moveTo(5, 1)
  await render.renderOnce()
  expect(cancel().bg.equals(resolvedTheme.warning)).toBe(false)
  expect(headerSpans().find(({ text }) => text.includes("↗ Open"))?.fg.equals(resolvedTheme.primaryBright)).toBe(true)
})

it("dispatches admitted Interrupt and person Resume, preserving the held detail across line updates", async () => {
  const [block, setBlock] = createSignal<AgentGroupBlock>(base)
  const original = viewerSurface("subagent").summary()!
  if (original.kind !== "subagent") throw new Error("expected a subagent row")
  const [row, setRow] = createSignal({ ...original, admittedActions: ["subagent.interrupt", "subagent.resume"] as const })
  const dispatched: unknown[] = []
  const answered = async (mutation: FrontendMutation) => { dispatched.push(mutation); return { ok: true as const } }
  let retains = 0
  let releases = 0
  const render = await renderBlock(block, 100, {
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
    const rows = render.captureCharFrame().split("\n")
    const y = rows.findIndex((line) => line.includes(label))
    expect(y).toBeGreaterThanOrEqual(0)
    const span = (name: string) => render.captureSpans().lines[y]!.spans.find(({ text }) => text.includes(name))!
    expect(span(label).bg.equals(resolvedTheme.primary)).toBe(false)
    expect(span(label).fg.equals(resolvedTheme.primaryBright)).toBe(true)
    if (label === "Interrupt") expect(span(label).bg.equals(span("Cancel").bg)).toBe(false)
    await render.mockMouse.moveTo(rows[y]!.indexOf(label), y)
    await render.renderOnce()
    expect(span(label).bg.equals(resolvedTheme.primary)).toBe(true)
    expect(span("↗ Open").fg.equals(resolvedTheme.primary)).toBe(true)
    if (label === "Interrupt") expect(span("Cancel").bg.equals(resolvedTheme.warning)).toBe(false)
    await render.mockMouse.click(rows[y]!.indexOf(label) + 1, y)
  }
  await click("Interrupt")
  setBlock({ ...base, activity: { name: "Tested", detail: "rendering" }, totalTokens: 901 })
  await render.renderOnce()
  expect(retains).toBe(1)
  expect(releases).toBe(0)
  setBlock({ ...base, status: "paused", pausedBy: "person" })
  setRow({ ...row(), admittedActions: ["subagent.interrupt", "subagent.resume"] as const })
  await render.renderOnce()
  expect(render.captureCharFrame()).toContain("Interrupted by you")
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

it("offers a forked chat's copy no control and no reading of the child, and Open only while the child exists", async () => {
  const [block, setBlock] = createSignal<AgentGroupBlock>({ ...base, status: "interrupted", copied: true })
  const render = await renderBlock(block, 100, {
    details: { retain: () => { throw new Error("The copy read the child") }, view: () => undefined },
    client: { dispatch: runtimeDispatch({}) }, report: (message) => { throw new Error(message) },
  })
  expect(render.captureCharFrame()).toContain("Explorer · Trace rendering · model high · 7s")
  expect(render.captureCharFrame()).toContain("↗ Open")
  expect(render.captureCharFrame()).not.toMatch(/Resume|Cancel/)
  const { linkUri: _linkUri, ...gone } = block()
  setBlock(gone)
  await render.renderOnce()
  expect(render.captureCharFrame().trimEnd().split("\n").map((row) => row.trim())).toEqual(["• Explorer · Trace rendering · model high · 7s", "└ ‖ Interrupted"])
})
