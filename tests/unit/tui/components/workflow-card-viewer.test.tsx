/** @jsxImportSource @opentui/solid */
import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { createSignal } from "solid-js"
import { workflowInspection } from "../modules/_workflow-inspection-fixtures.js"
import { testRender } from "../../../helpers/tui-render.js"
import { createWorkflowCardViewerInput, WorkflowCardViewer, type WorkflowCardViewerProps } from "../../../../src/tui/modules/workflows/card-viewer.js"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import { TickPoolProvider } from "../../../../src/tui/context/tick-pool-context.js"
import type { FrontendMutation, WorkflowDefinitionDrift, WorkflowSessionAction } from "../../../../src/protocol/runtime/app-service-types.js"
import type { RoleAssignmentView } from "../../../../src/protocol/auth/role-protocol-types.js"
import type { WorkflowAgentTarget } from "../../../../src/protocol/client/work/workflow/workflow-agent.js"
import type { LoadedWorkflowView, WorkflowAgentLive } from "../../../../src/protocol/session/workflow-view-protocol-types.js"
import { attemptOf, stage } from "../../workflows/vm/_map-fixtures.js"
import { drive, frontendView, items, mapBindings, mapControl, mapOutcome, startNext, wideBindings, wideControl } from "../../workflows/vm/_tree-fixtures.js"
import { currentHeld } from "../../../helpers/current-held.js"
import { hold, READING, type Held } from "../../../../src/protocol/runtime/reading.js"
import { workflowDetail } from "../../../helpers/runtime-views.js"
import { resolvedTheme, sameColor } from "./composer/frame/prompt-border-fixtures.js"
import { runtimeDispatch } from "../../../helpers/runtime-dispatch.js"

const renders: Awaited<ReturnType<typeof testRender>>[] = []
afterEach(() => { for (const render of renders.splice(0)) render.renderer.destroy() })

/** A map run whose item a failed in implement, and whose item b runs
 *  implement now. */
function mapRun(): LoadedWorkflowView {
  const control = startNext(drive(mapControl(), mapOutcome(items("a", "b", "c"), new Set([attemptOf(stage(1, 1))])), (committed) => committed.attempts.some(({ state }) => state._tag === "failed")))
  return { ...frontendView(control, mapBindings), name: "Probe each surface" }
}

async function renderCard(view: LoadedWorkflowView, row: { readonly admittedActions?: readonly WorkflowSessionAction[]; readonly definitionDrift?: WorkflowDefinitionDrift; readonly totalTokens?: number; readonly totalCost?: number; readonly streamingStartedAt?: number } = {}, props: Partial<WorkflowCardViewerProps> = {}, width = 120) {
  const detail = workflowDetail({
    admittedActions: row.admittedActions?.flatMap((action) => action === "session.send" ? ["workflow.send" as const] : action === "background.terminate" ? ["workflow.stop" as const] : action === "session.delete" ? ["workflow.delete" as const] : [action]) ?? ["workflow.interrupt", "workflow.stop"],
    ...(row.definitionDrift ? { definitionDrift: row.definitionDrift } : {}), durationMs: 80_000,
    streamingStartedAt: row.streamingStartedAt ?? null,
    totals: { totalCost: row.totalCost ?? 0, totalBilledCost: row.totalCost ?? 0, priceUnavailable: false, totalInputTokens: row.totalTokens ?? 0, totalOutputTokens: 0 },
  })
  const input = createWorkflowCardViewerInput()
  const events: (string | WorkflowAgentTarget)[] = []
  const dispatched: FrontendMutation[] = []
  const [shown, setView] = createSignal(view)
  const render = await testRender(() => <ThemeProvider mode="dark"><TickPoolProvider>
    <WorkflowCardViewer workflowId="child" inspectWorkflow={() => workflowInspection({ detail: () => detail, view: shown, live: () => [] })} input={input} active={() => true}
      roleView={() => undefined}
      models={{ pendingLabel: () => READING }} onOpenModels={(agentNodeId) => events.push(`models:${agentNodeId ?? ""}`)}
      appService={{ dispatch: runtimeDispatch({ "workflow.restart": async (command) => { dispatched.push(command); return { ok: true } } }) }}
      returnsTo={() => "Fanout-fail"}
      onClose={() => events.push("close")} onOpenAgent={(target) => events.push(target)} showToast={() => {}} confirmCancel={async () => true} {...props} />
  </TickPoolProvider></ThemeProvider>, { width, height: 36 })
  renders.push(render)
  await render.flush()
  await render.flush()
  const key = async (name: string) => { input.onKey({ name }); await render.flush() }
  const selected = () => render.captureCharFrame().split("\n").find((line) => line.includes("> ")) ?? ""
  return { render: Object.assign(render, { input: async (event: Parameters<typeof input.onKey>[0]) => { input.onKey(event); await render.flush() } }), events, dispatched, key, selected, setView, frame: () => render.captureCharFrame() }
}

describe("workflow full-size card", () => {
  it("skips section headings in both directions and keeps the chosen agent through a refresh", async () => {
    const run = mapRun()
    const nodes = run.tree.nodes.map(node => node.kind === "phase" && ["implement", "tail"].includes(node.phaseId) ? { ...node, section: node.phaseId === "implement" ? "work" : "finish" } : node)
    const view = { ...run, tree: { ...run.tree, nodes } }
    const { key, selected, frame, setView, render, events } = await renderCard(view)
    const rows = frame().split("\n")
    const heading = rows.findIndex(row => /\bwork\b/.test(row))
    expect(heading).toBeGreaterThan(0)
    expect(selected()).toContain(">   ● implement")
    await render.mockMouse.click(rows[heading]!.indexOf("work"), heading)
    expect(events).toEqual([])
    await key("up")
    expect(selected()).toContain("> ✓ plan")
    await key("down")
    expect(selected()).toContain(">   ● implement")
    await key("down")
    setView({ ...view, tree: { ...view.tree, nodes: [...nodes] } })
    await render.flush()
    expect(selected()).toContain(">     ├ ✗ Item a")
    expect(frame().match(/\b(?:work|finish)\b/g)).toHaveLength(2)
    await key("left")
    expect(selected()).toContain(">   ● implement")
  })

  it("names the model that serves each agent, and follows a changed reading", async () => {
    const role = (model: string): RoleAssignmentView => ({
      assignments: { chat: { model: "wrong-chat", effort: "low" } },
      serving: { slot: { kind: "role", roleId: "brief.work.at.worker" }, selection: { model, effort: "high" } },
    })
    const loaded = frontendView(drive(wideControl(3), () => ({ handoff: { summary: "done" } })), wideBindings)
    const view = { ...loaded, attempts: loaded.attempts.map((attempt) => ({ ...attempt, sessionId: `session-${attempt.id}` })) }
    const edited = view.attempts[0]!.sessionId
    const [model, setModel] = createSignal("shared-model")
    const { render, frame, key } = await renderCard(view, {}, { roleView: (sessionId) => role(sessionId === edited ? model() : "shared-model") }, 200)
    await key("home")
    await key("right")
    expect(frame()).toContain("shared-model high")
    expect(frame()).not.toContain("wrong-chat")
    setModel("edited-model")
    await render.flush()
    expect(frame()).toContain("edited-model high")
    expect(frame()).toContain("shared-model high")
  })

  it("shows a model once on the phase only when every reading agrees", async () => {
    const loaded = frontendView(drive(wideControl(8), () => ({ handoff: { summary: "Finished the probe" } })), wideBindings)
    // Every agent but the first of the phase holds a session.
    const view = (all: boolean) => ({ ...loaded, attempts: loaded.attempts.map((attempt, index) => all || index > 0 ? { ...attempt, sessionId: `session-${attempt.id}` } : attempt) })
    const serving: RoleAssignmentView = { assignments: {}, serving: { slot: { kind: "role", roleId: "brief.work.at.worker" }, selection: { model: "same-model", effort: "high" } } }
    const { render, frame, key, setView } = await renderCard(view(false), {}, { roleView: () => serving }, 200)
    await key("home")
    await key("right")
    const agentLines = () => frame().split("\n").filter((line) => /[├└] ✓ Target \d/.test(line))
    const columns = () => agentLines().map((line) => line.indexOf("Finished the probe"))
    const before = columns()
    expect(before).toHaveLength(8)
    expect(agentLines().filter((line) => line.includes("same-model high"))).toHaveLength(7)
    setView(view(true))
    await render.flush()
    expect(new Set(columns()).size).toBe(1)
    expect(agentLines().every((line) => !line.includes("same-model high"))).toBe(true)
    expect(frame()).toMatch(/implement .*same-model high/)
  })

  it("keeps the whole time of each agent beside the scroll bar", async () => {
    const view = frontendView(drive(wideControl(40), () => ({ handoff: { summary: "done" } })), wideBindings)
    const attempts = view.attempts.map((attempt) => ({ ...attempt, startedAt: 1, completedAt: 12_001 }))
    const live = attempts.map(({ id }) => ({ attemptId: id, sessionId: `session-${id}`, duration: 12_000, revision: 1 }))
    const { frame, key } = await renderCard({ ...view, attempts }, {}, { inspectWorkflow: () => workflowInspection({ detail: () => workflowDetail({}), view: () => ({ ...view, attempts }), live: () => live }) }, 80)
    await key("home")
    await key("right")
    const agents = frame().split("\n").filter((line) => /✓ Target/.test(line))
    expect(agents.length).toBeGreaterThan(10)
    expect(agents.some((line) => /[█▀▄]/.test(line))).toBe(true)
    for (const line of agents) expect(line).toContain(" 12s ")
  })

  it("does not name a model for a row that has no session", async () => {
    let reads = 0
    const { frame } = await renderCard(mapRun(), {}, { roleView: () => { reads++; return { assignments: {}, serving: { slot: { kind: "role", roleId: "chat" }, selection: { model: "unbound-model", effort: "high" } } } } })
    expect(reads).toBe(0)
    expect(frame()).not.toContain("unbound-model")
  })
  it("advances duration without repinning a wheel-scrolled reader on equal views, agent updates, or a TickPool tick", async () => {
    const start = Date.now()
    const clock = spyOn(Date, "now").mockReturnValue(start)
    const intervals = spyOn(globalThis, "setInterval")
    try {
      const view = frontendView(startNext(wideControl(40)), wideBindings)
      let reads = 0
      const { render, frame, key, setView } = await renderCard(view, { streamingStartedAt: start }, { models: { pendingLabel: () => { reads++; return READING } } })
      const tick = intervals.mock.calls.find(([, delay]) => delay === 1000)?.[0]
      if (typeof tick !== "function") throw new TypeError("TickPool did not subscribe")
      for (let index = 0; index < 12; index++) { await render.mockMouse.scroll(10, 15, "down"); await render.flush() }
      const visible = () => frame().split("\n").flatMap((text, y) => /[├└] [○●] Target \d/.test(text) ? [{ key: text.match(/Target \d+/)?.[0], y }] : [])[0]
      const anchor = visible()
      expect(anchor).toBeDefined()
      expect(frame()).not.toContain("> ● implement")
      setView({ ...view, attempts: view.attempts.map((attempt) => ({ ...attempt })) })
      await render.flush()
      expect(visible()).toEqual(anchor)
      setView({ ...view, attempts: view.attempts.map((attempt) => ({ ...attempt, toolUses: (attempt.toolUses ?? 0) + 1 })) })
      await render.flush()
      expect(visible()).toEqual(anchor)
      expect(reads).toBeGreaterThan(0)
      reads = 0
      clock.mockReturnValue(start + 1000)
      tick()
      await render.flush()
      expect(reads).toBe(0)
      expect(frame()).toContain("1m 21s")
      expect(visible()).toEqual(anchor)
      await key("home")
      expect(frame()).toContain("> ● implement")
    } finally { clock.mockRestore(); intervals.mockRestore() }
  })
  it("advances the header's time only on a tick, so an interrupt stops it at the cut and not when the stored detail arrives", async () => {
    const start = Date.now()
    const clock = spyOn(Date, "now").mockReturnValue(start)
    const intervals = spyOn(globalThis, "setInterval")
    try {
      const view = mapRun()
      const running = view.attempts.find(({ status }) => status === "running")
      if (!running) throw new Error("The map run holds a running agent")
      const agent = { attemptId: running.id, sessionId: "running-agent", operations: 1, duration: 0, revision: 1 }
      const [detail, setDetail] = createSignal(workflowDetail({ admittedActions: ["workflow.interrupt"], durationMs: 80_000, streamingStartedAt: start }))
      const [live, setLive] = createSignal<readonly WorkflowAgentLive[]>([agent])
      const { render, frame } = await renderCard(view, {}, { inspectWorkflow: () => workflowInspection({ detail, view: () => view, live }) })
      const tick = intervals.mock.calls.find(([, delay]) => delay === 1000)?.[0]
      if (typeof tick !== "function") throw new TypeError("TickPool did not subscribe")
      const republish = async () => { setDetail((current) => ({ ...current })); await render.flush() }
      clock.mockReturnValue(start + 5000)
      await republish()
      expect(frame()).toMatch(/Probe each surface · 1m 20s/)
      tick()
      await render.flush()
      expect(frame()).toMatch(/Probe each surface · 1m 25s/)
      setLive([{ ...agent, interruptedAt: start + 5000 }])
      await render.flush()
      expect(frame()).toMatch(/Interrupted · 1m 25s/)
      clock.mockReturnValue(start + 14_000)
      await republish()
      tick()
      await render.flush()
      expect(frame()).toMatch(/Interrupted · 1m 25s/)
      setDetail((current) => ({ ...current, durationMs: 85_000, streamingStartedAt: null }))
      await render.flush()
      expect(frame()).toMatch(/Interrupted · 1m 25s/)
    } finally { clock.mockRestore(); intervals.mockRestore() }
  })
  it("names the pair that an agent that has not started starts with, and opens the run's model settings at it (PI-INTERACTION-170)", async () => {
    const view = mapRun()
    // Item c of implement waits for its turn.
    const waiting = view.tree.nodes.filter((node) => node.kind === "agent" && node.label === "Implement")[2]
    if (waiting?.kind !== "agent") throw new Error("the run has no agent that waits")
    const asked: string[] = []
    const { frame, key, selected, events } = await renderCard(view, {}, { models: { pendingLabel: (run, definitionId) => {
      if (definitionId !== waiting.definitionId || !run) return READING
      asked.push(run.workflowId)
      return { kind: "ready", value: "chosen-model low" }
    } } })
    expect(asked).toContain("child")
    expect(frame()).toMatch(/└ ○ Item c\s+chosen-model low/)
    for (let i = 0; i < 3; i++) await key("down")
    expect(selected()).toMatch(/> +└ ○ Item c/)
    await key("return")
    expect(events.at(-1)).toBe(`models:${waiting.id}`)
  })

  it("shows the workflow outline and opens the run's settings from its Models control", async () => {
    const { frame, render, events } = await renderCard(mapRun())
    // The run's name that its view carries names it, as its inline card
    // does, and not the session's generated title.
    expect(frame()).toMatch(/‹ Fanout-fail\s+⚙ Probe each surface[^\n]*Interrupt\s+Cancel\s+x/)
    expect(frame()).not.toContain("Run Workflow With Supplied Input")
    // A phase's name and an agent's name read in the colours they have on the inline card and in the agent view.
    const span = (text: string) => render.captureSpans().lines.flatMap((line) => line.spans).find((candidate) => candidate.text === text)
    expect(sameColor(span("implement")!.fg, resolvedTheme.phaseName)).toBe(true)
    expect(sameColor(span("Item c")!.fg, resolvedTheme.agentName)).toBe(true)
    expect(frame()).toMatch(/✓ plan[\s\S]*implement[\s\S]*├ ✗ Item a[\s\S]*├ ● Item b[\s\S]*└ ○ Item c[\s\S]*review[\s\S]*tail/)
    expect(frame()).toMatch(/done · 1 running · 1 failed/)
    expect(frame()).toContain("↑↓ select · enter open · m models · → expand · ← fold · esc back")
    const rows = frame().split("\n")
    const y = rows.findIndex((line) => line.includes("Models"))
    expect(y).toBeGreaterThanOrEqual(0)
    await render.mockMouse.click(rows[y]!.indexOf("Models") + 1, y)
    await render.flush()
    expect(events).toEqual(["models:"])
  })

  it("moves the selection with Up and Down, opens an agent with Enter, folds and expands a phase, and goes back to the chat", async () => {
    const { key, selected, events } = await renderCard(mapRun())
    // The selection starts on the phase that runs.
    expect(selected()).toMatch(/> ● implement/)
    await key("down")
    expect(selected()).toMatch(/> +├ ✗ Item a/)
    // A settled agent opens pinned.
    await key("return")
    await key("down")
    // A running agent opens following its item.
    await key("return")
    expect(events).toEqual([{ agentNodeId: stage(1, 1), follow: false }, { agentNodeId: stage(2, 1), follow: true }])
    // Left moves from an agent to its phase, then folds it, then goes back.
    await key("left")
    expect(selected()).toMatch(/> ● implement/)
    await key("left")
    expect(selected()).toMatch(/> ● implement ▸/)
    await key("right")
    expect(selected()).toMatch(/> ● implement ▾/)
    await key("up")
    expect(selected()).toMatch(/> ✓ plan/)
    // Enter on a phase of one agent opens its agent.
    await key("return")
    expect(events.at(-1)).toEqual({ agentNodeId: "mapped:node:1", follow: false })
    await key("left")
    await key("escape")
    expect(events.slice(-2)).toEqual(["close", "close"])
  })

  it.each(["return", "left", "click"])("moves the selection to the phase when the phase of a selected agent ends and folds, and the next %s only confirms it", async (first) => {
    const after = (completed: number): LoadedWorkflowView => ({
      ...frontendView(startNext(drive(wideControl(3), () => ({ handoff: { summary: "done" } }), ({ attempts }) => attempts.filter(({ state }) => state._tag === "completed").length >= completed)), wideBindings),
      name: "Survey",
    })
    const { key, selected, events, setView, render, frame } = await renderCard(after(0))
    for (let step = 0; step < 12 && !selected().includes("Target 2"); step++) await key("down")
    expect(selected()).toContain("Target 2")
    let completed = 0
    while (completed < 5 && selected().includes("Target 2")) { setView(after(++completed)); await render.flush() }
    expect(frame()).toContain("implement ▸")
    expect(selected()).toMatch(/> +✓ implement ▸/)
    const lines = frame().split("\n")
    const y = lines.findIndex((line) => line.includes("implement ▸"))
    if (first !== "click") await key(first)
    else { await render.mockMouse.click(lines[y]!.indexOf("implement"), y); await render.flush() }
    expect(events).toEqual([])
    expect(selected()).toMatch(/> +✓ implement ▸/)
    await key("return")
    expect(selected()).toMatch(/> +✓ implement ▾/)
  })

  it("shows the phase that takes the selection when its long list of agents folds above the viewport", async () => {
    const count = 45
    const implemented = (least: number) => (control: ReturnType<typeof wideControl>) => drive(control, () => ({ handoff: { summary: "done" } }), ({ attempts }) =>
      attempts.filter(({ id, state }) => /:item:\d+:phase:1:/.test(id) && state._tag === "completed").length >= least)
    const viewOf = (control: ReturnType<typeof wideControl>): LoadedWorkflowView => ({ ...frontendView(startNext(control), wideBindings), name: "Survey" })
    const nearly = implemented(count - 1)(wideControl(count))
    const { key, selected, setView, render } = await renderCard(viewOf(nearly))
    while (!selected().includes("Target 40 ")) await key("down")
    expect(render.captureCharFrame()).not.toContain("implement")
    setView(viewOf(implemented(count)(nearly)))
    await render.flush()
    expect(selected()).toMatch(/> +✓ implement ▸/)
  })

  it("keeps the chosen line in view when a phase above it starts and lists more agents than fit", async () => {
    const planned = wideControl(45)
    const viewOf = (control: ReturnType<typeof wideControl>): LoadedWorkflowView => ({ ...frontendView(control, wideBindings), name: "Survey" })
    const { key, selected, setView, render, frame } = await renderCard(viewOf(planned))
    await key("end")
    expect(selected()).toMatch(/> +\S+ tail/)
    // The key's own reveal ends one frame after it.
    await render.renderOnce()
    await render.renderOnce()
    setView(viewOf(startNext(planned)))
    await render.flush()
    expect(frame().match(/Target \d+/g)?.length).toBeGreaterThan(10)
    expect(selected()).toMatch(/> +\S+ tail/)
  })

  it("keeps its lines and its selection when a newer plan cannot be read, says why without a new row, and reads again on Retry", async () => {
    const view = mapRun()
    const [plan, setPlan] = createSignal<Held<LoadedWorkflowView | null>>(currentHeld<LoadedWorkflowView | null>(view))
    let retries = 0
    const { key, selected, frame, render, events } = await renderCard(view, {}, { inspectWorkflow: () => workflowInspection({ detail: () => workflowDetail(), view: () => view, live: () => [], plan, retryPlan: () => { retries++ } }) })
    await key("down")
    const before = frame()
    expect(selected()).toContain("Item a")
    const failed = { kind: "failed", cause: "Its saved progress cannot be read." } as const
    setPlan(hold(plan(), "wanted", failed))
    await render.flush()
    const [border, ...rows] = frame().split("\n")
    expect(border).toContain("Not updated: Its saved progress cannot be read. · ctrl+r retry")
    expect(rows).toEqual(before.split("\n").slice(1))
    await render.input({ name: "r", ctrl: true })
    expect(retries).toBe(1)
    setPlan(currentHeld<LoadedWorkflowView | null>(view))
    await render.flush()
    expect(frame()).toBe(before)

    setPlan({ ...failed, scope: "wanted" })
    await render.flush()
    expect(frame()).toContain("Could not read this workflow's plan: Its saved progress cannot be read.")
    expect(frame()).toContain("Retry ctrl+r")
    expect(events).toEqual([])
  })

  it("starts the words of a late, a failed and an absent plan at one place", async () => {
    const [plan, setPlan] = createSignal<Held<LoadedWorkflowView | null>>(currentHeld<LoadedWorkflowView | null>(undefined))
    const { frame, render } = await renderCard(mapRun(), {}, { inspectWorkflow: () => workflowInspection({ detail: () => workflowDetail(), view: () => undefined, live: () => [], plan }) })
    const place = (words: string) => {
      const lines = frame().split("\n")
      const y = lines.findIndex((line) => line.includes(words))
      return { x: lines[y]?.indexOf(words), y }
    }
    const late = place("Loading this workflow's plan...")
    expect(late.y).toBeGreaterThan(0)
    setPlan({ kind: "failed", cause: "disk broke", scope: "wanted" })
    await render.flush()
    expect(place("Could not read this workflow's plan: disk broke")).toEqual(late)
    setPlan(currentHeld<LoadedWorkflowView | null>(null))
    await render.flush()
    expect(place("This workflow's plan is unavailable.")).toEqual(late)
  })

  it("keeps the highlight of a control under a still pointer in every frame while the run changes", async () => {
    const view = mapRun()
    const { render, setView, frame } = await renderCard(view)
    const lines = frame().split("\n")
    const y = lines.findIndex((line) => line.includes("Interrupt"))
    await render.mockMouse.moveTo(lines[y]!.indexOf("Interrupt") + 2, y)
    await render.flush()
    const background = () => render.captureSpans().lines[y]?.spans.find(({ text }) => text.includes("Interrupt"))?.bg.toString()
    const highlighted = background()
    const painted: (string | undefined)[] = []
    render.renderer.on("frame", () => { painted.push(background()) })
    setView({ ...view, tree: { ...view.tree, nodes: [...view.tree.nodes] } })
    await render.flush()
    expect(painted.length).toBeGreaterThan(0)
    expect(new Set(painted)).toEqual(new Set([highlighted]))
    await render.mockMouse.moveTo(1, 30)
    await render.flush()
    expect(background()).not.toBe(highlighted)
  })

  it("hovers and opens a line only from its text, never from the blank after it", async () => {
    const { render, events, frame } = await renderCard(mapRun())
    const rows = frame().split("\n")
    const y = rows.findIndex((line) => /├ ✗ Item a +summary is required/.test(line))
    const x = rows[y]!.indexOf("✗ Item a") + 2
    const blank = rows[y]!.indexOf("required") + "required".length + 4
    // A hovered line underlines its name.
    const nameAttributes = () => {
      let column = 0
      return render.captureSpans().lines[y]!.spans.find((span) => (column += span.width) > x)!.attributes
    }
    const idle = nameAttributes()
    await render.mockMouse.moveTo(x, y)
    await render.flush()
    expect(nameAttributes()).not.toBe(idle)
    await render.mockMouse.moveTo(blank, y)
    await render.flush()
    expect(nameAttributes()).toBe(idle)
    await render.mockMouse.click(blank, y)
    expect(events).toEqual([])
    await render.mockMouse.click(x, y)
    expect(events).toEqual([{ agentNodeId: stage(1, 1), follow: false }])
  })

  it("says why a workflow whose definition changed cannot continue, and offers Resume", async () => {
    const paused = { ...mapRun(), state: "paused" as const }
    const { frame } = await renderCard(paused, {
      admittedActions: ["workflow.resume", "session.delete"],
      definitionDrift: { workflowDefinitionId: "implement", changes: [{ component: "graph" }, { component: "persona", id: "reviewer" }] },
    })
    const text = frame().split("\n").map((row) => row.replace(/^[│\s]+|[│\s]+$/g, "")).join(" ").replace(/\s+/g, " ")
    expect(text).toContain("The implement workflow cannot continue because its definition changed after it started. These parts changed: the order of its phases; persona reviewer. Restore them, then press Resume, or start a new workflow.")
    expect(frame()).toMatch(/Cannot continue[^\n]*Resume/)
  })

  it("wraps keys at 40 columns and uses the full frame when widened (PI-INTERACTION-192)", async () => {
    const { frame, render } = await renderCard(mapRun(), {}, {}, 40)
    expect(render.renderer.listenerCount("resize")).toBe(1)
    expect(frame()).toContain("↑↓ select · enter open")
    expect(frame()).toContain("m models · → expand · ← fold")
    expect(frame()).toContain("╰")
    render.resize(200, 36)
    await render.flush()
    const rows = frame().split("\n")
    // A phase's count stands in the last columns of the frame, before the
    // columns of the time and the scroll bar, and not at a fixed column in the middle of it.
    for (const text of ["● implement", "○ review"]) {
      const row = rows.find((candidate) => candidate.includes(text)) ?? ""
      expect({ text, count: row.indexOf("0/3") + 3 }).toEqual({ text, count: 188 })
    }
  })

  it.each([["failed", "Failed", "error"], ["paused", "Interrupted", "warning"], ["completed", "Completed", "primary"]] as const)("gives the word of a %s run its own colour in the title", async (state, word, color) => {
    const { render } = await renderCard({ ...mapRun(), state })
    const title = render.captureSpans().lines[2]!.spans
    expect(sameColor(title.find(({ text }) => text.includes(word))!.fg, resolvedTheme[color])).toBe(true)
    for (const part of ["⚙ Probe", "1m 20s"]) expect(sameColor(title.find(({ text }) => text.includes(part))!.fg, resolvedTheme.primary)).toBe(true)
  })

  it("omits tokens, keeps cost when it fits, and preserves the name, state, time, and controls", async () => {
    const paused = { ...mapRun(), state: "paused" as const }
    const { frame, render } = await renderCard(paused, { admittedActions: ["workflow.resume", "session.delete"], totalTokens: 18_000, totalCost: 12.34 })
    expect(frame()).toMatch(/⚙ Probe each surface · Interrupted · 1m 20s · \$12\.34\s+Resume/)
    expect(frame()).not.toContain("tokens")
    render.resize(84, 36)
    await render.flush()
    expect(frame()).toMatch(/⚙ Probe each surface · Interrupted · 1m 20s\s+Resume\s+x/)
    expect(frame()).not.toContain("tok")
  })

  it("shortens a long name before it drops the state or the time", async () => {
    const paused = { ...mapRun(), state: "paused" as const }
    const { frame } = await renderCard({ ...paused, name: "Run workflow with supplied surfaces and files for every reviewer" }, { admittedActions: ["workflow.resume", "session.delete"], totalTokens: 18_000 }, {}, 100)
    expect(frame()).toMatch(/⚙ Run workflow with supplied[^\n]*… · Interrupted · 1m 20s\s+Resume\s+x/)
  })

  it("keeps a long way back whole while the header has room, and cuts the longer of it and the name first once the header is full, so a 60-column header keeps the state and the time beside Resume and Cancel", async () => {
    const paused = { ...mapRun(), state: "paused" as const }
    const chat = "Investigate the flaky login tests on the CI runners"
    const wide = await renderCard(paused, { admittedActions: ["workflow.resume", "session.delete"] }, { returnsTo: () => chat }, 160)
    expect(wide.frame()).toContain(`‹ ${chat}  ⚙ Probe each surface · Interrupted · 1m 20s`)
    wide.render.resize(100, 36)
    await wide.render.flush()
    expect(wide.frame()).toMatch(/‹ Investigate the flaky login tests…\s+⚙ Probe each surface · Interrupted · 1m 20s\s+Resume\s+x/)
    const { frame } = await renderCard({ ...paused, name: "Run workflow with supplied surfaces and files for every reviewer" }, { admittedActions: ["workflow.resume", "background.terminate", "session.delete"], totalTokens: 18_000 }, {}, 60)
    expect(frame()).toMatch(/‹ F…\s+⚙ \S+ · Interrupted · 1m 20s\s+Resume\s+Cancel\s+x/)
  })

  it.each(["failed", "held", "held and failed"] as const)("offers Resume beside the Interrupt of the running agents while other agents are %s, says what an interrupt holds, and resumes the workflow", async (others) => {
    const run = mapRun()
    const view = { ...run, state: "running" as const, ...(others !== "held" ? {} : { tree: { ...run.tree, nodes: run.tree.nodes.map((node) => node.disposition === "failed" ? { ...node, disposition: "pending" as const } : node) } }) }
    const running = view.attempts.find(({ status }) => status === "running")
    if (!running) throw new Error("The map run holds a running agent")
    const dispatched: FrontendMutation[] = []
    const { frame, render } = await renderCard(view, { admittedActions: ["workflow.interrupt", "workflow.resume", "session.delete"] }, {
      appService: { dispatch: runtimeDispatch({ "workflow.resume": async (command) => { dispatched.push(command); return { ok: true } } }) },
      inspectWorkflow: () => workflowInspection({ detail: () => workflowDetail({ admittedActions: ["workflow.interrupt", "workflow.resume", "workflow.delete"], ...(others === "failed" ? {} : { startsHeld: true as const }) }), view: () => view, live: () => [{ attemptId: running.id, sessionId: "running-agent", operations: 1, duration: 0, revision: 1 }] }),
    }, 120)
    const notices = frame().match(/! An interrupt holds[^│\n]*/g)?.map((notice) => notice.trimEnd()) ?? []
    expect(notices).toEqual(others === "failed" ? [] : [`! An interrupt holds the agents still to start. Resume starts them${others === "held" ? "" : " and runs failed agents again"}.`])
    const rows = frame().split("\n")
    const y = rows.findIndex((row) => row.includes(" Interrupt ") && row.includes(" Resume "))
    expect(y).toBeGreaterThanOrEqual(0)
    await render.mockMouse.pressDown(rows[y]!.indexOf(" Resume ") + 2, y)
    await render.mockMouse.release(rows[y]!.indexOf(" Resume ") + 2, y)
    await render.flush()
    expect(dispatched).toEqual([{ type: "workflow.resume", workflowId: "child" }])
  })

  it("cancels the workflow only after the person confirms it", async () => {
    const dispatched: FrontendMutation[] = []
    const answers = [false, true]
    const asked: string[] = []
    const { frame, render } = await renderCard({ ...mapRun(), state: "paused" }, { admittedActions: ["workflow.resume", "background.terminate", "session.delete"] }, {
      appService: { dispatch: runtimeDispatch({ "workflow.stop": async (command) => { dispatched.push(command); return { ok: true } } }) },
      confirmCancel: async (name) => { asked.push(name); return answers.shift() ?? false },
    })
    const press = async () => {
      const rows = frame().split("\n")
      const y = rows.findIndex((row) => row.includes(" Cancel "))
      await render.mockMouse.pressDown(rows[y]!.indexOf(" Cancel ") + 2, y)
      await render.mockMouse.release(rows[y]!.indexOf(" Cancel ") + 2, y)
      await render.flush()
    }
    await press()
    expect(asked).toHaveLength(1)
    expect(dispatched).toEqual([])
    await press()
    expect(asked).toHaveLength(2)
    expect(dispatched).toEqual([{ type: "workflow.stop", workflowId: "child" }])
  })

  it("offers Restart for saved progress that cannot run, and runs it", async () => {
    const { frame, dispatched, render } = await renderCard({ ...mapRun(), state: "paused" }, { admittedActions: ["workflow.restart", "session.delete"] })
    expect(frame()).toContain("Restart runs it again from its recorded request.")
    const rows = frame().split("\n")
    const y = rows.findIndex((row) => row.includes(" Restart "))
    await render.mockMouse.pressDown(rows[y]!.indexOf(" Restart ") + 2, y)
    await render.mockMouse.release(rows[y]!.indexOf(" Restart ") + 2, y)
    await render.flush()
    expect(dispatched).toEqual([{ type: "workflow.restart", workflowId: "child" }])
  })
})
