/** @jsxImportSource @opentui/solid */

import { describe, expect, it } from "bun:test"
import { testRender } from "../../../helpers/tui-render.js"
import { TextRenderable, type Renderable } from "@opentui/core"
import { createRoot, createSignal } from "solid-js"
import { displayWidth } from "../../../../src/tui/terminal/text.js"
import type { AttachedRuntimeClient, FrontendEvent } from "../../../../src/protocol/runtime/app-service-types.js"
import { moduleDomainReader } from "../../../../src/protocol/client/modules/module-domain.js"
import type { FrontendExperimentRun, FrontendExperimentView } from "../../../../src/protocol/modules/experiments.js"
import { sessionDomainCursor } from "../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { createRuntimeUiPatchSequencer } from "../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import { modalCopyLimit } from "../../../../src/tui/components/modal/modal-copy.js"
import { createModalScrollController } from "../../../../src/tui/components/modal/scroll/modal-scroll-controller.js"
import { SPINNER_FRAMES } from "../../../../src/tui/components/activity/use-spinner-frame.js"
import { ThemeProvider } from "../../../../src/tui/context/theme.js"
import flywheelTheme from "../../../../src/protocol/settings/themes/flywheel.json" with { type: "json" }
import { resolveTheme } from "../../../../src/tui/context/theme/resolve.js"
import { TickPoolProvider } from "../../../../src/tui/context/tick-pool-context.js"
import { createModuleDomainIntakes } from "../../../../src/tui/hooks/state/domains/create-module-domain-intakes.js"
import { ExperimentDashboardModal } from "../../../../src/tui/modules/experiments/dashboard-modal.js"
import { experimentsTui } from "../../../../src/tui/modules/experiments/index.js"
import { ExperimentStrip } from "../../../../src/tui/modules/experiments/strip.js"
import { TUI_MODULES } from "../../../../src/tui/modules.js"
import type { DomainReader } from "../../../../src/protocol/protocol-module.js"
import { fakeLanes } from "../../../helpers/fake-lanes.js"
import { runtimeQuery } from "../../../helpers/runtime-dispatch.js"
import { moduleProtocolRows } from "../../../../src/orchestration/module-contract/module-catalog.js"
import { handed, NOTIFICATIONS, terminals, waitUntil } from "../shell/terminal/_terminal-shell-fixtures.js"

const theme = resolveTheme(flywheelTheme, "dark")

function run(overrides: Partial<FrontendExperimentRun> & { run: number }): FrontendExperimentRun {
  return { segment: 1, commit: "abc1234", metric: 100, metrics: {}, status: "keep", description: `run ${overrides.run}`, confidence: null, durationMs: 1000, label: null, proxyValue: null, ...overrides }
}

function view(overrides: Partial<FrontendExperimentView> = {}): FrontendExperimentView {
  return {
    name: "speedup",
    metric: { name: "time", unit: "ms" },
    secondaryMetrics: [],
    direction: "lower",
    segment: 1,
    baseline: null,
    baselineMeasured: false,
    best: null,
    confidence: null,
    noiseFloor: null,
    proxy: null,
    runCounts: { total: 0, kept: 0, discarded: 0, crashed: 0, checksFailed: 0 },
    runs: [],
    active: true,
    running: false,
    ...overrides,
  }
}

const historyView = view({
  baseline: 200,
  best: 180,
  confidence: 2.5,
  runCounts: { total: 3, kept: 2, discarded: 1, crashed: 0, checksFailed: 0 },
  runs: [
    run({ run: 1, segment: 0, metric: 250, commit: "0000000", description: "old baseline" }),
    run({ run: 2, metric: 200, commit: "aaaaaaa", description: "baseline" }),
    run({ run: 3, metric: 180, commit: "bbbbbbb", description: "faster loop" }),
    run({ run: 4, metric: 240, status: "discard", commit: "", description: "slower" }),
  ],
})

const experimentViewCursor = (sessionId: string) => sessionDomainCursor("experiment_view", sessionId)

interface InitialViews {
  [sessionId: string]: FrontendExperimentView | null
}

function fakeAppService(initial: InitialViews = {}) {
  const sequencer = createRuntimeUiPatchSequencer()
  const snapshots = new Map(Object.entries(initial))
  // Every registry domain subscribes on its own, so the fake fans out.
  const listeners = new Set<(event: FrontendEvent) => void>()
  const query = runtimeQuery({
    papercutCountSnapshot: async () => ({ papercuts: { undisposedCount: 0 }, snapshotPosition: sequencer.snapshotPosition({ kind: "cursor", cursor: { scope: "workspace", domain: "papercuts" } }) }),
    definitionStalenessSnapshot: async () => ({ definitionStaleness: { overrides: [], diagnostics: [], reviewCount: 0 }, snapshotPosition: sequencer.snapshotPosition({ kind: "cursor", cursor: { scope: "workspace", domain: "definitionStaleness" } }) }),
    projectNotificationSnapshot: async () => ({ notifications: [], snapshotPosition: sequencer.snapshotPosition({ kind: "cursor", cursor: { scope: "workspace", domain: "project_notifications" } }) }),
    experimentViewSnapshot: async (request) => ({
      experimentView: snapshots.get(request.sessionId) ?? null,
      snapshotPosition: sequencer.snapshotPosition({ kind: "cursor", cursor: experimentViewCursor(request.sessionId) }),
    }),
  })
  const lanes = fakeLanes()
  const service = {
    query,
    subscribe: (l: (event: FrontendEvent) => void) => {
      listeners.add(l)
      return () => { listeners.delete(l) }
    },
    onLane: lanes.onLane,
  } satisfies Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">
  return {
    service,
    live: (sessionId: string, next: FrontendExperimentView | null) => {
      const payload = next ? { kind: "experiment_view.updated" as const, experimentView: next } : { kind: "experiment_view.removed" as const }
      const patch = sequencer.publish({ cursor: experimentViewCursor(sessionId), payload })
      for (const listener of listeners) listener({ type: "patch", patch })
    },
  }
}

/** A reader that answers the experiment domain from one accessor, the way the
 *  slot host's reader answers it from the session's intake. */
function readerOf(current: () => FrontendExperimentView | undefined): DomainReader {
  return moduleDomainReader((domain) => (domain.domain === "experiment_view" ? current() : undefined))
}

async function renderStrip(current: () => FrontendExperimentView | undefined) {
  const width = 100
  const rendered = await testRender(() => (
    <ThemeProvider mode="dark">
      <TickPoolProvider>
        <ExperimentStrip sessionId="chat-1" read={readerOf(current)} width={() => width} openSurface={() => {}} />
      </TickPoolProvider>
    </ThemeProvider>
  ), { width, height: 20 })
  await rendered.renderOnce()
  return rendered
}

describe("experiments terminal home", () => {
  it("registers one strip and the dashboard surface through the registry", () => {
    expect(TUI_MODULES).toContain(experimentsTui)
    expect(experimentsTui.strip).toBe(ExperimentStrip)
    expect(experimentsTui.surfaces.map((surface) => surface.id)).toEqual(["experiment-dashboard"])
    const [surface] = experimentsTui.surfaces
    for (const key of ["↑↓", "j/k", "pageup/pagedown", "u/d", "g/shift+g", "esc close", "q"]) expect(surface.controls[0]).toContain(key)
    expect(displayWidth(surface.controls[0])).toBeLessThanOrEqual(modalCopyLimit(surface.width))
  })
})

describe("experiment_view module intake", () => {
  it("seeds from the snapshot, applies ordered patches, and deletes the row on removal", async () => {
    await createRoot(async (dispose) => {
      const fake = fakeAppService({ "chat-1": view({ name: "seeded" }) })
      const cache = createModuleDomainIntakes({ appService: fake.service, hydration: fake.service }).experiment_view
      cache.ensure("chat-1")
      await Bun.sleep(0)
      expect(cache.view("chat-1")?.name).toBe("seeded")
      fake.live("chat-1", view({ name: "patched", running: true }))
      expect(cache.view("chat-1")?.name).toBe("patched")
      expect(cache.view("chat-1")?.running).toBe(true)
      fake.live("chat-1", null)
      expect(cache.view("chat-1")).toBeUndefined()
      expect(cache.view("chat-2")).toBeUndefined()
      dispose()
    })
  })
})

describe("ExperimentStrip", () => {
  it("shows the latest runs and updates confidence without replacing the rendered lines", async () => {
    const [current, setCurrent] = createSignal(historyView)
    const rendered = await renderStrip(current)
    const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
    const lines = () => descendants(rendered.renderer.root).filter((node) => node instanceof TextRenderable)
    try {
      const held = lines()
      const frame = rendered.captureCharFrame()
      expect(frame).toContain("(conf: 2.5×)")
      expect(frame).toContain("bbbbbbb")
      expect(frame).not.toContain("(old)")
      expect(frame).toContain("… 1 earlier run")
      const spans = rendered.captureSpans().lines.flatMap((line) => line.spans)
      expect(spans.find((span) => span.text.includes("bbbbbbb"))?.fg.equals(theme.accent)).toBe(true)
      setCurrent(structuredClone(historyView))
      await rendered.renderOnce()
      expect(lines().every((line, index) => line === held[index])).toBe(true)
      setCurrent({ ...historyView, confidence: 3.5 })
      await rendered.renderOnce()
      expect(lines().every((line, index) => line === held[index])).toBe(true)
      expect(rendered.captureCharFrame()).toContain("3.5×")
      expect(rendered.captureSpans().lines.flatMap((line) => line.spans).find((span) => span.text.includes("conf:"))?.fg.equals(theme.success)).toBe(true)
    } finally {
      rendered.renderer.destroy()
    }
  })

  it("renders nothing without a view and a stable title row with a reserved spinner cell", async () => {
    const [current, setCurrent] = createSignal<FrontendExperimentView | undefined>(undefined)
    const rendered = await renderStrip(current)
    try {
      expect(rendered.captureCharFrame().trim()).toBe("")

      setCurrent(view())
      await rendered.renderOnce()
      const idle = rendered.captureCharFrame().split("\n")
      // Two-cell indent, the reserved spinner cell, one space, then the title.
      expect(idle[0]).toMatch(/^ {4}Experiment · speedup/)
      expect(idle[0]).toContain("Dashboard")
      expect(idle[1]?.trimEnd()).toBe("  No experiments yet.")

      setCurrent(view({ running: true }))
      await rendered.renderOnce()
      const running = rendered.captureCharFrame().split("\n")
      expect(SPINNER_FRAMES).toContain(running[0]!.charAt(2))
      expect(running[0]!.indexOf("Experiment")).toBe(idle[0]!.indexOf("Experiment"))

      setCurrent(undefined)
      await rendered.renderOnce()
      expect(rendered.captureCharFrame().trim()).toBe("")
    } finally {
      rendered.renderer.destroy()
    }
  })
})

describe("ExperimentDashboardModal", () => {
  it("renders every run with the declared footer, dims old rows, and states the empty session", async () => {
    const [surface] = experimentsTui.surfaces
    const scroll = createModalScrollController()
    const [current, setCurrent] = createSignal<FrontendExperimentView>()
    const rendered = await testRender(() => (
      <ThemeProvider mode="dark">
        <ExperimentDashboardModal sessionId="chat-1" read={readerOf(current)} client={{ dispatch: async () => { throw new Error("no mutation is dispatched in this test") } }} navigate={{ openSettings: async () => {}, openSurface: () => {}, navigateSession: () => {} }} showToast={() => {}} scroll={scroll} width={surface.width} controls={surface.controls} onClose={() => {}} />
      </ThemeProvider>
    ), { width: 120, height: 30 })
    try {
      await rendered.renderOnce()
      expect(rendered.captureCharFrame()).toContain("This session has no experiment.")
      setCurrent(historyView)
      await rendered.renderOnce()
      const frame = rendered.captureCharFrame()
      expect(frame).toContain("Experiment · speedup")
      expect(frame).toContain("Best kept #2–4  ▁██")
      expect(frame).toContain("(old)")
      expect(frame).toContain("bbbbbbb")
      expect(frame).toContain(surface.controls[0])
      const spans = rendered.captureSpans().lines.flatMap((line) => line.spans)
      const old = spans.find((span) => span.text.includes("(old)"))
      expect(old?.fg.equals(theme.textSubtle)).toBe(true)
      const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
      const lines = () => descendants(rendered.renderer.root).filter(node => node instanceof TextRenderable)
      const held = lines()
      setCurrent(structuredClone(historyView))
      await rendered.renderOnce()
      expect(lines().length).toBe(held.length)
      expect(lines().every((line, index) => line === held[index])).toBe(true)
      setCurrent({ ...historyView, confidence: 3.5 })
      await rendered.renderOnce()
      expect(lines().every((line, index) => line === held[index])).toBe(true)
      expect(rendered.captureCharFrame()).toContain("3.5×")
      expect(rendered.captureSpans().lines.flatMap(line => line.spans).find(span => span.text.includes("conf:"))?.fg.equals(theme.success)).toBe(true)

      const proxied = { ...historyView, noiseFloor: 4, proxy: { inversions: 1, suspect: true }, runs: historyView.runs.map((r) => r.segment === 1 ? { ...r, label: "gain" as const, proxyValue: 12 } : r) }
      setCurrent(proxied)
      await rendered.renderOnce()
      const proxiedFrame = rendered.captureCharFrame()
      expect(proxiedFrame).toContain("Noise floor: 4ms  Proxy: 1 inversion  ⚠ suspect")
      expect(proxiedFrame).toMatch(/proxy +status +label/)
      expect(proxiedFrame).toMatch(/180ms +12 +keep +gain +faster loop/)
      expect(rendered.captureSpans().lines.flatMap(line => line.spans).find(span => span.text.includes("suspect"))?.fg.equals(theme.warning)).toBe(true)
    } finally {
      rendered.renderer.destroy()
    }
  })
})

describe("ExperimentStrip above the prompt", () => {
  const terminal = terminals()

  it.each([6, 12])("yields its rows to a draft of %i lines on an 80x24 screen, the lowest first", async (count) => {
    const text = Array.from({ length: count }, (_, index) => `draft line ${index + 1}.`).join("\n")
    const t = await terminal(({ alpha }) => {
      const modules = ["experiments"] as const
      alpha.queries.moduleSnapshot = () => ({ capabilities: { ...NOTIFICATIONS, capabilities: modules, moduleIds: modules, modules: moduleProtocolRows(modules) }, snapshotPosition: 0 })
      alpha.queries.experimentViewSnapshot = async () => ({ experimentView: { ...historyView, running: true }, snapshotPosition: 0 })
    }, { ...handed, places: handed.places.map((place) => ({ ...place, drafts: { same: { text, pastes: [], attachments: [], caret: text.length } } })) })
    await waitUntil(t, "Experiment · speedup")
    t.resize(80, 24)
    await t.settle()
    for (let line = 1; line <= count; line++) expect(t.screen()).toContain(`draft line ${line}.`)
    expect(t.screen()).toContain("ctrl+s sessions")
    expect(t.screen()).toContain("Experiment · speedup")
  })
})
