/** @jsxImportSource @opentui/solid */

import { arriving } from "../../../../../src/protocol/runtime/reading.js"
import { currentHeld } from "../../../../helpers/current-held.js"
import { describe, expect, it, mock } from "bun:test"
import { testRender } from "@opentui/solid"
import { testRender as renderSized } from "../../../../helpers/tui-render.js"
import { TextRenderable, type Renderable } from "@opentui/core"
import { createRoot, createSignal, For, onCleanup } from "solid-js"
import type { RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { AttachedRuntimeClient, FrontendEvent } from "../../../../../src/protocol/runtime/app-service-types.js"
import { workspaceDomainCursor } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { moduleDomainReader } from "../../../../../src/protocol/client/modules/module-domain.js"
import { createSurfaceOpener } from "../../../../../src/protocol/client/commands/surface-presentation.js"
import { experimentViewDomain } from "../../../../../src/protocol/modules/experiments.js"
import type { PersistentMode } from "../../../../../src/protocol/modules/persistent-mode.js"
import { sideQuestionProtocol } from "../../../../../src/protocol/modules/side-question.js"
import { createSideQuestionSurface } from "../../../../../src/tui/modules/side-question/surface.js"
import { createRuntimeUiPatchSequencer } from "../../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import { createModalScrollController } from "../../../../../src/tui/components/modal/scroll/modal-scroll-controller.js"
import { createModalStack } from "../../../../../src/tui/components/modal-stack.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { createModuleDomainIntakes } from "../../../../../src/tui/hooks/state/domains/create-module-domain-intakes.js"
import { createModuleSlots, surfaceKeys } from "../../../../../src/tui/hooks/overlays/create-module-slots.js"
import { useStatusModal } from "../../../../../src/tui/hooks/overlays/modals/use-status-modal.js"
import { StatusModal } from "../../../../../src/tui/modals/status-modal.js"
import type { ModuleRow, ModuleRowAction } from "../../../../../src/protocol/protocol-module.js"
import { TUI_MODULES } from "../../../../../src/tui/modules.js"
import type { TuiModule, TuiNavigation, TuiComponentSurface } from "../../../../../src/tui/tui-module.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { runtimeQuery } from "../../../../helpers/runtime-dispatch.js"

const chatModes = new Map<string, PersistentMode>([["first", "on"], ["second", "off"], ["third", "auto"]])

/** The runtime snapshots for the slots under test. */
function fakeAppService() {
  const sequencer = createRuntimeUiPatchSequencer()
  const snapshotPosition = () => sequencer.snapshotPosition({ kind: "workspace", domains: ["output"] })
  const query = runtimeQuery({
    papercutCountSnapshot: async () => ({ papercuts: { undisposedCount: 0 }, snapshotPosition: snapshotPosition() }),
    definitionStalenessSnapshot: async () => ({ definitionStaleness: { overrides: [], diagnostics: [], reviewCount: 0 }, snapshotPosition: snapshotPosition() }),
    projectNotificationSnapshot: async () => ({ notifications: [], snapshotPosition: snapshotPosition() }),
    experimentViewSnapshot: async () => ({ experimentView: null, snapshotPosition: snapshotPosition() }),
    persistentSnapshot: ({ sessionId }) => ({ mode: chatModes.get(sessionId) ?? null, snapshotPosition: snapshotPosition() }),
    sideQuestionSnapshot: async () => ({ view: { revision: 1, exchanges: [] }, snapshotPosition: snapshotPosition() }),
    sideQuestionRequestSnapshot: async () => ({ view: { current: { id: "admitted", question: "Question", answer: "", state: "running" } }, snapshotPosition: snapshotPosition() }),
  })
  const lanes = fakeLanes()
  return {
    query,
    subscribe: () => () => {},
    onLane: lanes.onLane,
  } satisfies Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">
}

/** Kernel destinations no surface under test reaches. */
const NAVIGATE: TuiNavigation = { openSettings: async () => {}, openSurface: () => {}, navigateSession: () => {} }
const CLIPBOARD = { copy: async (_text: string) => "clipboard" as const }
/** The controller host values no surface under test reads. */
const HOST = { transcript: { openEntry: () => {}, openTarget: async () => {} }, sessionTitle: (id: string) => id, auth: () => arriving<never>(undefined), contextTokens: () => 0, projectRoot: () => "/scratch/project", runtimeOpensBrowser: true, appVersion: "0.0.0-test", settings: { configBoolean: () => undefined, updateConfigBoolean: async () => ({ ok: true } as const) } }
const CLIENT: Pick<AttachedRuntimeClient, "dispatch" | "query" | "onLane"> = { onLane: fakeLanes().onLane, query: async () => { throw new Error("no query in this test") }, dispatch: async () => { throw new Error("no mutation is dispatched in this test") } }

const SURFACE: TuiComponentSurface = {
  id: "synthetic-board",
  title: "Board",
  width: 60,
  controls: ["esc close"],
  load: async () => () => <text>the board</text>,
}

const THROWING_SURFACE: TuiComponentSurface = { ...SURFACE, id: "broken-board", load: async () => () => { throw new Error("board exploded") } }

/** A module no host names: one strip and one surface, registered by list membership alone. */
function syntheticModule(strip: TuiModule["strip"]): TuiModule {
  return { id: "development", strip, surfaces: [SURFACE, THROWING_SURFACE] }
}

function harness(modules: readonly TuiModule[], enabled: () => readonly TuiModule["id"][] | undefined = () => undefined) {
  const modal = createModalStack()
  const toasts: string[] = []
  const [foregroundId, setForegroundId] = createSignal<string | undefined>("chat-1")
  const built = createRoot((dispose) => {
    const service = fakeAppService()
    const intakes = createModuleDomainIntakes({ appService: service, hydration: service })
    const slots = createModuleSlots({ ...HOST, enabled, answering: () => true, modules, intakes, foregroundId, modal, client: CLIENT, clipboard: CLIPBOARD, navigate: NAVIGATE, showToast: (input) => {
      const options = typeof input === "function" ? input() : input
      if (options !== null) toasts.push(options.message)
    } })
    return { dispose, slots }
  })
  return { ...built, modal, toasts, setForegroundId }
}

describe("createModuleSlots", () => {
  it("shows the first inset that has a place, only while its module is on", () => {
    const [enabled, setEnabled] = createSignal<readonly TuiModule["id"][]>(["development", "mcp"])
    const [shows, setShows] = createSignal(false)
    const dismissed: string[] = []
    const inset = (name: string, shown: () => boolean) => ({
      place: () => shown() ? () => 3 : undefined, View: () => <text>{name}</text>, dismiss: () => { dismissed.push(name); return true },
    })
    const h = harness([{ id: "development", transcriptInset: () => inset("first", shows) }, { id: "mcp", transcriptInset: () => inset("second", () => true) }], enabled)
    try {
      const { transcriptInset } = h.slots
      expect(transcriptInset.dismiss()).toBe(true)
      setShows(true)
      expect(transcriptInset.dismiss()).toBe(true)
      expect(dismissed).toEqual(["second", "first"])
      setEnabled([])
      expect([transcriptInset.place(), transcriptInset.dismiss()]).toEqual([undefined, false])
    } finally { h.dispose() }
  })

  it("keeps Persistent mode out of the prompt bar across chat switches", async () => {
    const [foregroundId, switchChat] = createSignal("first")
    const built = createRoot((dispose) => {
      const service = fakeAppService()
      const intakes = createModuleDomainIntakes({ appService: service, hydration: service })
      const persistent = intakes["persistent-mode"]
      persistent.ensureMany([...chatModes.keys()])
      const slots = createModuleSlots({ ...HOST, answering: () => true, modules: [], intakes, foregroundId, enabled: () => ["persistent-mode"],
        modal: createModalStack(), client: CLIENT, clipboard: CLIPBOARD, navigate: NAVIGATE, showToast: () => {} })
      return { dispose, slots, persistent }
    })
    try {
      expect(built.slots.composerStatus()).toEqual([])
      await new Promise((resolve) => setTimeout(resolve, 0))
      for (const [id, mode] of chatModes) {
        switchChat(id)
        expect(built.persistent.view(id)).toBe(mode)
        expect(built.slots.composerStatus()).toEqual([])
      }
    } finally { built.dispose() }
  })

  it("renders a synthetic module's strip beside the composer and contains a strip that throws to one toast naming the module", async () => {
    const working = harness([syntheticModule((props) => <text>{`strip for ${props.sessionId}`}</text>)])
    const Strips = working.slots.Strips
    const rendered = await testRender(() => (
      <ThemeProvider mode="dark">
        <box flexDirection="column">
          <Strips sessionId="chat-1" width={() => 40} />
          <text>composer</text>
        </box>
      </ThemeProvider>
    ), { width: 40, height: 6 })
    try {
      await rendered.renderOnce()
      const frame = rendered.captureCharFrame()
      expect(frame).toContain("strip for chat-1")
      expect(frame).toContain("composer")
      expect(working.toasts).toEqual([])
    } finally {
      rendered.renderer.destroy()
      working.dispose()
    }

    const broken = harness([syntheticModule(() => { throw new Error("strip exploded") })])
    const BrokenStrips = broken.slots.Strips
    const contained = await testRender(() => (
      <ThemeProvider mode="dark">
        <box flexDirection="column">
          <BrokenStrips sessionId="chat-1" width={() => 40} />
          <text>composer</text>
        </box>
      </ThemeProvider>
    ), { width: 40, height: 6 })
    try {
      await contained.renderOnce()
      expect(contained.captureCharFrame().trim()).toBe("composer")
      expect(broken.toasts).toEqual(["The development module could not render its strip: strip exploded"])
    } finally {
      contained.renderer.destroy()
      broken.dispose()
    }
  })

  it("removes the strip of a module that turns off and shows it again when the module is on", async () => {
    const [enabled, setEnabled] = createSignal<readonly TuiModule["id"][]>(["development"])
    const h = harness([syntheticModule((props) => <text>{`strip for ${props.sessionId}`}</text>)], enabled)
    const Strips = h.slots.Strips
    const rendered = await testRender(() => (
      <ThemeProvider mode="dark">
        <box flexDirection="column">
          <Strips sessionId="chat-1" width={() => 40} />
          <text>composer</text>
        </box>
      </ThemeProvider>
    ), { width: 40, height: 6 })
    const frame = async () => { await rendered.renderOnce(); return rendered.captureCharFrame() }
    try {
      expect(await frame()).toContain("strip for chat-1")
      setEnabled([])
      expect((await frame()).trim()).toBe("composer")
      setEnabled(["development"])
      expect(await frame()).toMatch(/strip for chat-1\s+composer/)
    } finally {
      rendered.renderer.destroy()
      h.dispose()
    }
  })

  it("contains a surface that throws while rendering: one toast names the module and the modal leaves the stack", async () => {
    const h = harness([syntheticModule(undefined)])
    h.slots.surfaces.get("broken-board")?.()
    const entry = h.modal.stack[0]
    if (entry === undefined) throw new Error("the surface did not open")
    const element = entry.element
    const rendered = await testRender(() => <ThemeProvider mode="dark">{typeof element === "function" ? element() : element}</ThemeProvider>, { width: 80, height: 20 })
    try {
      await rendered.renderOnce()
      await Bun.sleep(0)
      await rendered.renderOnce()
      await Bun.sleep(0)
      expect(h.toasts).toEqual(["The development module could not render its Board: board exploded"])
      expect(h.modal.stack).toHaveLength(0)
    } finally {
      rendered.renderer.destroy()
      h.dispose()
    }
  })

  it("reads the foreground session domains and closes the surface when the foreground moves", async () => {
    let seen: { sessionId: string; view: unknown } | undefined
    const h = harness([{ id: "development", surfaces: [{ ...SURFACE, load: async () => (props) => { seen = { sessionId: props.sessionId, view: props.read(experimentViewDomain) }; return <text>ok</text> } }, THROWING_SURFACE] }])
    expect([...h.slots.surfaces.keys()]).toEqual(["synthetic-board", "broken-board"])
    h.slots.surfaces.get("synthetic-board")?.()
    const entry = h.modal.stack[0]
    if (entry === undefined) throw new Error("the surface did not open")
    const element = entry.element
    const rendered = await testRender(() => <ThemeProvider mode="dark">{typeof element === "function" ? element() : element}</ThemeProvider>, { width: 80, height: 20 })
    try {
      await rendered.renderOnce()
      await Bun.sleep(0)
      await rendered.renderOnce()
      expect(seen).toEqual({ sessionId: "chat-1", view: undefined })
      expect(rendered.captureCharFrame()).toContain("ok")
      expect(h.modal.stack).toHaveLength(1)
      h.setForegroundId("chat-2")
      expect(h.modal.stack).toHaveLength(0)

      h.setForegroundId(undefined)
      h.slots.surfaces.get("synthetic-board")?.()
      expect(h.modal.stack).toHaveLength(0)

      // Rows read through the same reader a surface receives: an empty registry view is an absent row.
      expect(h.slots.introRows()).toEqual([])
      await Bun.sleep(0)
      expect(createRoot((dispose) => { const ids = h.slots.followStatus(() => true).rows().map((row) => row.id); dispose(); return ids })).toEqual(["project-notifications"])
    } finally {
      rendered.renderer.destroy()
      h.dispose()
    }
  })
})

describe("surfaceKeys", () => {
  it("routes the shared vocabulary to scroll and close, after the surface's own handler", () => {
    const scrollBy = mock((rows: number) => { void rows })
    const pageBy = mock((direction: number) => { void direction })
    const scrollTo = mock((row: number) => { void row })
    const close = mock(() => {})
    const scroll = createModalScrollController()
    scroll.scrollBy = scrollBy
    scroll.pageBy = pageBy
    scroll.scrollTo = scrollTo
    const host = { read: moduleDomainReader(() => undefined), client: CLIENT, navigate: NAVIGATE, showToast: () => {}, scroll, close }
    const own = mock((event: { name: string }) => event.name === "x")
    const handle = surfaceKeys({ ...SURFACE, onKey: own }, host)

    for (const name of ["down", "j", "up", "k"]) handle({ name })
    for (const name of ["pagedown", "d", "pageup", "u"]) handle({ name })
    handle({ name: "g" })
    handle({ name: "g", shift: true, sequence: "G" })
    handle({ name: "x" })
    handle({ name: "q" })
    handle({ name: "escape" })

    expect(scrollBy.mock.calls.map(([rows]) => rows)).toEqual([1, 1, -1, -1])
    expect(pageBy.mock.calls.map(([direction]) => direction)).toEqual([1, 1, -1, -1])
    expect(scrollTo.mock.calls.map(([row]) => row)).toEqual([0, Number.MAX_SAFE_INTEGER])
    expect(own).toHaveBeenCalledTimes(13)
    expect(close).toHaveBeenCalledTimes(2)
  })
})

describe("controlled module surfaces", () => {
  it("checks retained presentation intent at controller load completion", async () => {
    for (const scenario of ["session", "modal", "newest", "global"] as const) {
      const loader = Promise.withResolvers<(host: import("../../../../../src/tui/tui-module.js").TuiControllerHost) => () => void>()
      const openedFor: (string | undefined)[] = []
      const h = harness([{ id: "development", surfaces: [{ id: "board", loadController: () => loader.promise }] }])
      let sessionId = "chat-1"
      let placement = 0
      const capture = createSurfaceOpener({
        sessionId: () => sessionId, placement: () => placement, surfaces: () => [h.modal.stack],
        openSurface: (id, isCurrent) => h.slots.surfaces.get(id)?.({ isCurrent }),
      })
      try {
        capture()("board", "chat-1")
        if (scenario === "session" || scenario === "newest" || scenario === "global") {
          sessionId = "chat-2"; placement++; h.setForegroundId(sessionId)
        }
        const newerModal = scenario === "modal" ? h.modal.replace(undefined) : undefined
        if (scenario === "newest") capture()("board", "chat-2")
        if (scenario === "global") capture()("board")
        loader.resolve((host) => () => { openedFor.push(host.foregroundId()); host.modal.replace(undefined) })
        await Promise.resolve(); await Promise.resolve()
        expect(openedFor).toEqual(scenario === "newest" || scenario === "global" ? ["chat-2"] : [])
        if (newerModal) expect(newerModal.isOpen()).toBe(true)
      } finally { h.dispose() }
    }
  })

  it("lets the latest direct opening replace a pending guarded request, checks cached guards, and answers the controller's acceptance", async () => {
    const loader = Promise.withResolvers<(host: import("../../../../../src/tui/tui-module.js").TuiControllerHost) => (argument?: string) => Promise<boolean>>()
    const opened = mock(async (argument?: string) => argument !== "refused")
    const h = harness([{ id: "development", surfaces: [{ id: "board", loadController: () => loader.promise }] }])
    try {
      const open = h.slots.surfaces.get("board")
      const replaced = open?.({ isCurrent: () => false })
      const first = open?.({ argument: "refused" })
      loader.resolve(() => opened)
      expect(await replaced).toBe(true)
      expect(await first).toBe(false)
      expect(opened).toHaveBeenCalledTimes(1)
      expect(await open?.({ isCurrent: () => false })).toBe(true)
      expect(opened).toHaveBeenCalledTimes(1)
      expect(await open?.()).toBe(true)
      expect(opened).toHaveBeenCalledTimes(2)
    } finally { h.dispose() }
  })

  it("withdraws admission without stopping a side request while its view remains cached", async () => {
    const [enabled, setEnabled] = createSignal<readonly TuiModule["id"][]>(["side-question"])
    const dispatch = mock(async () => { throw new Error("no mutation is dispatched in this test") })
    const modal = createModalStack()
    const service = fakeAppService()
    let cachedDuringRetirement = false
    const module: TuiModule = { id: "side-question", surfaces: [{ id: "side-question", loadController: async () => (host) => {
      onCleanup(() => { cachedDuringRetirement = !!host.read(sideQuestionProtocol.domains[0]) })
      return createSideQuestionSurface(host)
    } }] }
    const built = createRoot((dispose) => {
      const intakes = createModuleDomainIntakes({ appService: service, hydration: service })
      intakes["side-question"].ensure("parent")
      intakes["side-question-request"].ensure("parent")
      return { dispose, slots: createModuleSlots({ ...HOST, answering: () => true, modules: [module], intakes, foregroundId: () => "parent", modal, client: { ...CLIENT, dispatch }, clipboard: CLIPBOARD, navigate: NAVIGATE, showToast: () => {}, enabled }) }
    })
    try {
      await Promise.resolve(); await Promise.resolve()
      built.slots.surfaces.get("side-question")?.()
      await Promise.resolve(); await Promise.resolve()
      expect(modal.stack).toHaveLength(1)
      setEnabled([])
      expect(cachedDuringRetirement).toBe(true)
      expect(modal.stack).toHaveLength(0)
      expect(dispatch).not.toHaveBeenCalled()
      built.slots.surfaces.get("side-question")?.()
      expect(modal.stack).toHaveLength(0)
    } finally { built.dispose() }
  })

  it("loads on open, retains one keyboard owner, and releases it when the module turns off", async () => {
    const [enabled, setEnabled] = createSignal<readonly TuiModule["id"][] | undefined>()
    const opened = mock(() => {})
    const released = mock(() => {})
    const loadController = mock(async () => (host: import("../../../../../src/tui/tui-module.js").TuiControllerHost) => {
      expect(host.clipboard).toBe(CLIPBOARD)
      expect(host.navigate).toBe(NAVIGATE)
      onCleanup(released)
      return opened
    })
    const module: TuiModule = { id: "development", surfaces: [{ id: "board", loadController }] }
    const modal = createModalStack()
    const service = fakeAppService()
    const built = createRoot((dispose) => ({
      dispose,
      slots: createModuleSlots({ ...HOST, answering: () => true, modules: [module], intakes: createModuleDomainIntakes({ appService: service, hydration: service }), foregroundId: () => undefined, modal, client: CLIENT, clipboard: CLIPBOARD, navigate: NAVIGATE, showToast: () => {}, enabled }),
    }))
    try {
      expect(loadController).not.toHaveBeenCalled()
      built.slots.surfaces.get("board")?.()
      await Promise.resolve(); await Promise.resolve()
      expect(loadController).toHaveBeenCalledTimes(1)
      expect(opened).toHaveBeenCalledTimes(1)
      setEnabled(["development"])
      built.slots.surfaces.get("board")?.()
      expect(opened).toHaveBeenCalledTimes(2)
      setEnabled([])
      expect(released).toHaveBeenCalledTimes(1)
      built.slots.surfaces.get("board")?.()
      expect(opened).toHaveBeenCalledTimes(2)
    } finally { built.dispose() }
  })
})

const authOf = (id: string) => currentHeld<RuntimeAuthView>({ providers: [], warnings: [], profile: { id, displayName: id, source: "default", availableProfiles: [] }, subscriptionSpendConsent: { kind: "unavailable", profileId: id, message: "Flywheel could not read this profile's paid-use settings. Paid use is off until it can." } })

/** Status with the rows of two modules, whose reads the test answers. */
async function openStatus() {
  const [sessionId, setSessionId] = createSignal<string | undefined>("chat")
  const [profileId, setProfileId] = createSignal("personal")
  const [enabled, setEnabled] = createSignal<readonly TuiModule["id"][]>(["development", "mcp"])
  const reads: { readonly module: string; readonly sessionId: string | undefined; answer(rows: readonly ModuleRow[]): void; fail(message: string): void }[] = []
  const module = (id: "development" | "mcp"): TuiModule => ({ id, status: ({ foregroundId }) => {
    const request = Promise.withResolvers<readonly ModuleRow[]>()
    reads.push({ module: id, sessionId: foregroundId(), answer: request.resolve, fail: (message) => { request.reject(new Error(message)) } })
    return request.promise
  } })
  const lanes = fakeLanes()
  const modal = createModalStack()
  const service = fakeAppService()
  const copied: string[] = []
  const activated: ModuleRowAction[] = []
  let status!: ReturnType<typeof useStatusModal>
  function Host() {
    const slots = createModuleSlots({ ...HOST, answering: () => true, modules: [module("development"), module("mcp")], foregroundId: sessionId, enabled, modal,
      intakes: createModuleDomainIntakes({ appService: service, hydration: service }), client: { ...CLIENT, onLane: lanes.onLane }, clipboard: CLIPBOARD, navigate: NAVIGATE, showToast: () => {},
      auth: () => authOf(profileId()),
    })
    status = useStatusModal({
      modal, followModules: slots.followStatus, rows: () => [{ label: "Session", value: sessionId() ?? "none" }],
      renderModal: (rows, reading) => <StatusModal rows={rows()} reading={reading()} cursor={status.statusCursor()} onClose={() => {}} onRowClick={status.selectStatusRow} />,
      copy: async (text) => { copied.push(text); return "clipboard" }, activate: (action) => { activated.push(action) }, showToast: () => {},
    })
    return <For each={modal.stack}>{(entry) => typeof entry.element === "function" ? entry.element() : entry.element}</For>
  }
  const view = await renderSized(() => <ThemeProvider mode="dark"><Host /></ThemeProvider>, { width: 100, height: 24 })
  status.openStatusModal()
  /** Lets the answers land, and draws them. */
  const settle = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); await view.renderOnce(); return view.captureCharFrame() }
  const node = (label: string) => {
    const find = (from: Renderable): Renderable | undefined => from instanceof TextRenderable && from.plainText === label ? from : from.getChildren().map(find).find((found) => found !== undefined)
    return find(view.renderer.root)
  }
  return { reads, lanes, modal, status, copied, activated, setSessionId, setProfileId, setEnabled, settle, node, press: (name: string, ctrl = false) => { modal.input({ name, ctrl }) }, destroy: () => { view.renderer.destroy() } }
}

const spend = (value: string): readonly ModuleRow[] => [{ id: "month", label: "Usage", value, action: { kind: "surface", id: "usage" } }]
const SERVERS: readonly ModuleRow[] = [{ id: "servers", label: "Servers", value: "2 ready" }]
const lineCount = (frame: string) => frame.split("\n").filter((line) => line.trim()).length

describe("module rows of an open Status", () => {
  it("holds the rows of the last session until the next one answers, and lets no action use them meanwhile", async () => {
    const t = await openStatus()
    try {
      t.reads[0]?.answer(spend("$3.00")); t.reads[1]?.answer(SERVERS)
      const before = await t.settle()
      expect(before).toContain("$3.00")
      t.press("down"); t.press("down")
      const usage = t.node("Usage")
      expect(t.status.statusCursor()).toBe(1)

      t.setSessionId("second")
      const held = await t.settle()
      expect(held).toContain("$3.00")
      expect(held).toContain("2 ready")
      expect(held).toContain(" Updating... ")
      expect([lineCount(held), t.status.statusCursor(), t.node("Usage")]).toEqual([lineCount(before), 1, usage])
      expect(t.reads.slice(2).map(({ module, sessionId }) => [module, sessionId])).toEqual([["development", "second"], ["mcp", "second"]])
      t.press("c"); t.press("return"); t.status.selectStatusRow(1); t.status.selectStatusRow(2)
      await t.settle()
      expect([t.copied, t.activated, t.modal.stack.length, t.status.statusCursor()]).toEqual([[], [], 1, 1])
      // The kernel's own rows are of the new session at once.
      t.press("up"); t.press("c"); t.press("down")
      await t.settle()
      expect(t.copied).toEqual(["second"])

      t.setProfileId("work")
      t.reads[2]?.answer(spend("$999.00"))
      expect(await t.settle()).toContain("$3.00")
      t.reads[4]?.answer(spend("$7.00")); t.reads[5]?.answer(SERVERS.map((row) => ({ ...row })))
      const after = await t.settle()
      expect(after).toContain("$7.00")
      expect(after).not.toContain("Updating")
      expect(t.node("Usage")).toBe(usage)
      t.press("return")
      expect(t.activated).toEqual([{ kind: "surface", id: "usage" }])
    } finally { t.destroy() }
  })

  it("drops the rows of a disabled module at once, keeps those of the others, and reads a newly enabled one", async () => {
    const t = await openStatus()
    try {
      t.reads[0]?.answer(spend("$3.00")); t.reads[1]?.answer(SERVERS)
      await t.settle()
      t.setEnabled(["development"])
      const one = await t.settle()
      expect(one).toContain("$3.00")
      expect(one).not.toContain("2 ready")
      t.setEnabled(["development", "mcp"])
      const again = await t.settle()
      expect(again).toContain("$3.00")
      expect(t.reads.at(-1)?.module).toBe("mcp")
      t.reads.at(-1)?.answer(SERVERS)
      expect(await t.settle()).toContain("2 ready")
    } finally { t.destroy() }
  })

  it("removes only the rows of a module that cannot be read for the next session, and reads that module again", async () => {
    const t = await openStatus()
    try {
      t.reads[0]?.answer(spend("$3.00")); t.reads[1]?.answer(SERVERS)
      await t.settle()
      t.setSessionId("second")
      t.reads[2]?.fail("no ledger"); t.reads[3]?.answer(SERVERS)
      const failed = await t.settle()
      expect(failed).not.toContain("$3.00")
      expect(failed).toContain("2 ready")
      expect(failed).toContain("Could not read the development status: no ledger · ctrl+r retry")
      t.press("r", true)
      expect(t.reads.slice(4).map(({ module }) => module)).toEqual(["development"])
      t.reads[4]?.answer(spend("$7.00"))
      const read = await t.settle()
      expect(read).toContain("$7.00")
      expect(read).not.toContain("Could not read")
    } finally { t.destroy() }
  })

  it("reads nothing while Status is closed, and opens without the rows of another session", async () => {
    const t = await openStatus()
    try {
      t.reads[0]?.answer(spend("$3.00")); t.reads[1]?.answer(SERVERS)
      await t.settle()
      t.press("escape")
      t.setSessionId("second"); t.setProfileId("work"); t.lanes.open()
      await t.settle()
      expect(t.reads).toHaveLength(2)
      t.status.openStatusModal()
      expect(await t.settle()).not.toContain("$3.00")
      expect(t.reads).toHaveLength(4)
    } finally { t.destroy() }
  })

  it("asks for the definition files again each time Status opens, so a file written since the last read shows", async () => {
    const empty = { overrides: [], diagnostics: [], reviewCount: 0 }
    const written = { ...empty, overrides: [{ family: "system-prompt", id: "system-prompt", layer: "user", path: "/home/me/.flywheel/system-prompt.md", status: "current", snapshotAvailable: true }] } as const
    const service = fakeAppService()
    const listeners = new Set<(event: FrontendEvent) => void>()
    const intakeService = { ...service, subscribe: (listener: (event: FrontendEvent) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } }
    // The runtime reads the files for the query and publishes the report that changed.
    const query = runtimeQuery({ definitionStalenessSnapshot: async () => {
      for (const listener of listeners) listener({ type: "patch", patch: { cursor: workspaceDomainCursor("definitionStaleness"), position: 1, prevPosition: 0, payload: { kind: "definitionStaleness.changed", definitionStaleness: written } } })
      return { definitionStaleness: written, snapshotPosition: 1 }
    } })
    const [open, setOpen] = createSignal(false)
    const built = createRoot((dispose) => ({ dispose, status: createModuleSlots({ ...HOST, auth: () => authOf("personal"), answering: () => true,
      modules: TUI_MODULES.filter(({ id }) => id === "definition-overrides"), intakes: createModuleDomainIntakes({ appService: intakeService, hydration: intakeService }), foregroundId: () => "chat", enabled: () => ["definition-overrides"],
      modal: createModalStack(), client: { ...CLIENT, query }, clipboard: CLIPBOARD, navigate: NAVIGATE, showToast: () => {},
    }).followStatus(open) }))
    const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
    try {
      await tick()
      expect(built.status.rows()).toEqual([])
      setOpen(true)
      await tick()
      expect(built.status.rows()).toEqual([{
        id: "definition-overrides", label: "Definitions", value: "1 overridden",
        hint: "/home/me/.flywheel/system-prompt.md replaces the opening text of subagents, workflow agents, and unattended runs. A session with a person does not use it.",
      }])
    } finally { built.dispose() }
  })
})
