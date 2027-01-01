/** @jsxImportSource @opentui/solid */

import { afterEach, describe, expect, test } from "bun:test"
import { ScrollBoxRenderable, TextRenderable, type Renderable } from "@opentui/core"
import { createSignal, Show } from "solid-js"
import { roleSlot } from "../../../../../src/orchestration/config/models/role-selection.js"
import { authStatusCursor, type RuntimeAuthStatusScope, type RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { ModelAssignmentRow, ModelOptionRow } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import { SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import type { FrontendEvent, FrontendMutation } from "../../../../../src/protocol/runtime/app-service-types.js"
import { createOverlayLayers } from "../../../../../src/tui/components/modal-stack.js"
import { ThemeProvider } from "../../../../../src/tui/context/theme.js"
import { useModelModal } from "../../../../../src/tui/hooks/overlays/modals/model/use-model-modal.js"
import { ModelModal } from "../../../../../src/tui/modals/model/model-modal.js"
import { fakeLanes } from "../../../../helpers/fake-lanes.js"
import { runtimeDispatch, runtimeQuery } from "../../../../helpers/runtime-dispatch.js"
import { testRender } from "../../../../helpers/tui-render.js"
import { fakeRow } from "./_model-modal-fixtures"

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const descendants = (node: Renderable): Renderable[] => [node, ...node.getChildren().flatMap(descendants)]
const authOf = (id: string, eligibilityRevision: number, profiles: readonly string[] = []): RuntimeAuthView => ({
  eligibilityRevision, providers: [], warnings: [],
  profile: { id, displayName: id, source: "default", availableProfiles: profiles.map((name) => ({ id: name, displayName: name })) },
  subscriptionSpendConsent: { kind: "unavailable", profileId: id, message: SUBSCRIPTION_SPEND_DETECTION_FAILURE_MESSAGE },
})
const ROLES = ["chat", "workflow-agent", "explorer", "reviewer", "implementer"] as const

type Held = "auth" | "defaults" | "rows" | "options" | "save" | "reset"

/** The real controller and view over a runtime whose answers of the types in `held` wait for `answer`. */
async function mountModels(options: { readonly height?: number; readonly records?: () => readonly string[]; readonly roles?: () => readonly string[]; readonly models?: () => number; readonly fast?: boolean; readonly profiles?: readonly string[]; readonly defaultsProfile?: string; readonly savedIn?: string } = {}) {
  const held = new Set<Held>()
  let parked: { readonly type: Held; readonly run: () => void; readonly fail: () => void }[] = []
  const later = <T,>(type: Held, value: () => T): Promise<T> => held.has(type)
    ? new Promise((resolve, reject) => { parked.push({ type, run: () => resolve(value()), fail: () => reject(new Error("offline")) }) })
    : Promise.resolve(value())
  const listeners = new Set<(event: FrontendEvent) => void>()
  const writes: FrontendMutation[] = []
  const reads: string[] = []
  const toasts: string[] = []
  let profile = "Work"
  const auth = (revision: number): RuntimeAuthView => authOf(profile, revision, options.profiles)
  /** The rows of the first profile name their scope, and the rows of another profile name that profile. */
  const source = (scope: string) => profile === "Work" ? scope : profile
  const row = (scope: string, id: string): ModelAssignmentRow => ({ ...fakeRow(id, id.startsWith("brief.") ? id.slice("brief.".length) : `Role ${id}`), model: `${scope}-model`, configured: { kind: "value", value: { model: `${scope}-saved`, effort: null } }, ...(options.savedIn === scope ? { savedModel: "lost-model" } : {}) })
  const option = (scope: string, id: string, index: number): ModelOptionRow => ({
    slot: roleSlot(id), model: `alpha-${index}`, label: `alpha-${index}`, selectable: true, current: index === 0, efforts: ["low", "high"], effort: "high",
    cost: { input: scope === "session" ? 1 : 2, output: 3 },
    providers: options.fast ? [{ name: "Subscription", shortName: "Sub", serving: true }, { name: "API", shortName: "API", serving: false }] : [],
    ...(options.fast ? { fast: { cost: { input: 4, output: 6 } }, fastProviders: [{ name: "API", shortName: "API", serving: true }] } : {}),
  })
  const dispatch = runtimeDispatch({
    "auth.catalog.refresh": async () => ({ ok: true }),
    "model.save_effort": (command) => { writes.push(command); return later("save", () => ({ label: "Role" })) },
    "model.reset_assignments": (command) => { writes.push(command); return later("reset", () => ({ rows: ROLES.map((id) => row("reset", id)) })) },
  })
  const overlay = createOverlayLayers()
  const [settings, setSettings] = createSignal("1")
  const [front] = createSignal<string | undefined>("session-1")
  let hook!: ReturnType<typeof useModelModal>
  function App() {
    hook = useModelModal({
      modal: overlay.dialog,
      renderModal: () => <ModelModal state={hook.modelModalState()} onClose={() => {}} onSelect={hook.selectModelItem} onToggleFast={hook.toggleFast} onRetry={hook.retryRead} />,
      showToast: ({ message }) => { toasts.push(message) },
      foregroundSessionId: front,
      settingsRevision: settings,
      foregroundTitle: () => "Fix the login",
      openAvailableModels: () => {},
      appService: {
        subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
        onLane: fakeLanes().onLane,
        dispatch,
        query: runtimeQuery({
          authStatusSnapshot: ({ scope }) => later(scope.kind === "defaults" ? "defaults" : "auth", () => ({ snapshotPosition: 0, auth: scope.kind === "defaults" && options.defaultsProfile ? authOf(options.defaultsProfile, 1, options.profiles) : auth(1) })),
          "workflow.modelRecords": () => ({ records: ["alpha", "bravo", "charlie", "delta"].map((id) => ({ phaseId: "work", definitionId: id, roleId: `brief.${id}` })) }),
          modelAssignments: ({ scope, slots }) => {
            reads.push(`rows ${scope.kind}`)
            const wanted = options.records ? options.records().map((id) => `brief.${id}`) : options.roles?.() ?? ROLES
            return later("rows", () => slots.filter(({ roleId }) => wanted.some((id) => id === roleId)).map(({ roleId }) => row(source(scope.kind), roleId)))
          },
          modelOptions: ({ scope, slot }) => {
            reads.push(`options ${scope.kind} ${slot.roleId}`)
            return later("options", () => Array.from({ length: options.models?.() ?? 5 }, (_, index) => option(scope.kind, slot.roleId, index)))
          },
        }),
      },
    })
    const top = () => overlay.dialog.stack.at(-1)
    return <box width="100%" height="100%" alignItems="center" justifyContent="center"><Show when={top()}>{(entry) => { const { element } = entry(); return typeof element === "function" ? element() : element }}</Show></box>
  }
  const result = await testRender(() => <ThemeProvider mode="dark"><App /></ThemeProvider>, { width: 100, height: options.height ?? 44 })
  cleanups.push(() => { result.renderer.destroy() })
  const settle = async () => { for (let turn = 0; turn < 30; turn++) await Promise.resolve(); await result.renderOnce(); await result.renderOnce() }
  const release = (how: "run" | "fail", types: readonly Held[]) => {
    const mine = parked.filter(({ type }) => types.includes(type))
    parked = parked.filter(({ type }) => !types.includes(type))
    for (const entry of mine) entry[how]()
  }
  const lines = () => result.captureCharFrame().split("\n")
  const texts = () => descendants(result.renderer.root).filter((node) => node instanceof TextRenderable)
  return {
    hook: () => hook, writes, reads, toasts, settle, lines,
    hold: (...types: readonly Held[]) => { for (const type of types) held.add(type) },
    answer: async (...types: readonly Held[]) => { for (const type of types) held.delete(type); release("run", types); await settle() },
    fail: async (...types: readonly Held[]) => { for (const type of types) held.delete(type); release("fail", types); await settle() },
    key: async (name: string, mods: { readonly ctrl?: boolean } = {}) => { overlay.dialog.input({ name, sequence: name, ...mods }); await settle() },
    close: async () => { overlay.dialog.clear(); await settle() },
    frame: () => lines().join("\n"),
    /** The screen line of `text`, or -1. */
    at: (text: string) => lines().findIndex((line) => line.includes(text)),
    /** Where the frame starts and ends, and where each of `marks` is. */
    places: (...marks: readonly string[]) => [lines().findIndex((line) => line.includes("╭")), lines().findIndex((line) => line.includes("╰")), ...marks.map((text) => lines().findIndex((line) => line.includes(text)))],
    node: (text: string) => texts().find((node) => node.plainText.includes(text)),
    scroll: () => descendants(result.renderer.root).find((node) => node instanceof ScrollBoxRenderable)!,
    /** The text of the highlighted row. */
    highlighted: () => texts().find((node) => /^\s*> \S/.test(node.plainText))?.plainText.trim() ?? "",
    /** Publishes a change of the configuration or of the enabled modules. */
    changeSettings: async (revision: string) => { setSettings(revision); await settle() },
    /** Publishes a new catalog revision of `scope`, also under another profile. */
    publish: async (scope: RuntimeAuthStatusScope, revision: number, id = profile) => {
      profile = id
      for (const listener of listeners) listener({ type: "patch", patch: { cursor: authStatusCursor(scope), position: revision - 1, prevPosition: revision - 2, payload: { kind: "auth.changed", auth: auth(revision) } } })
      await settle()
    },
  }
}

const SESSION = { kind: "session", sessionId: "session-1" } as const

describe("the Models modal updates in place", () => {
  test("Effort opens as its own picker and reads both answers at once, and no key acts on the list behind it", async () => {
    const view = await mountModels()
    view.hook().openModelsModal()
    await view.settle()
    await view.close()
    view.hold("rows", "options")
    view.hook().openActiveModelPicker()
    await view.settle()
    expect(view.frame()).toContain("Effort: Fix the login")
    expect(view.frame()).not.toContain("New sessions")
    expect(view.frame()).not.toContain("Role explorer")
    expect(view.reads.at(-1)?.startsWith("options") || view.reads.at(-2)?.startsWith("options")).toBe(true)
    await view.key("r", { ctrl: true })
    await view.key("r", { ctrl: true })
    // In a picker the letter is search text, which Backspace takes back.
    await view.key("g")
    await view.key("backspace")
    expect(view.writes).toEqual([])
    await view.answer("rows", "options")
    expect(view.frame()).toContain("Effort: Fix the login")
    expect(view.highlighted()).toContain("alpha-0")
  })

  test("a reopened list keeps every line while the profiles are read again, and Both waits for them", async () => {
    const view = await mountModels()
    view.hook().openModelsModal()
    await view.settle()
    const before = view.places("This session", "Both", "Role chat", "Role implementer")
    expect(before).not.toContain(-1)
    await view.close()
    view.hold("auth", "defaults")
    view.hook().openModelsModal()
    await view.settle()
    expect(view.places("This session", "Both", "Role chat", "Role implementer")).toEqual(before)
    // The keys pass over Both until both profiles of this opening are known.
    await view.key("g")
    await view.key("g")
    expect(view.hook().modelModalState().scopeChoices?.find(({ selected }) => selected)?.label).toBe("This session")
    await view.answer("auth", "defaults")
    expect(view.places("This session", "Both", "Role chat", "Role implementer")).toEqual(before)
    await view.key("g")
    await view.key("g")
    expect(view.hook().modelModalState().scopeChoices?.find(({ selected }) => selected)?.label).toBe("Both")
  })

  test("a save moves nothing, shows in the frame, and a second Enter sends nothing", async () => {
    const view = await mountModels()
    view.hook().openModelsModal()
    await view.settle()
    await view.key("down")
    await view.key("return")
    const before = view.places("Search:", "alpha-0", "alpha-4", "enter confirm")
    const node = view.node("alpha-1")
    view.hold("save")
    await view.key("return")
    expect(view.places("Search:", "alpha-0", "alpha-4", "enter confirm")).toEqual(before)
    expect(view.lines().find((line) => line.includes("╭"))).toContain("Saving...")
    await view.key("return")
    expect(view.writes).toHaveLength(1)
    await view.fail("save")
    expect(view.places("Search:", "alpha-0", "alpha-4", "enter confirm")).toEqual(before)
    expect(view.node("alpha-1")).toBe(node!)
    expect(view.toasts).toEqual(["Model selection failed: offline"])
  })

  test("a reset moves nothing, keeps the highlight, and holds a second reset and an open until it ends", async () => {
    const view = await mountModels()
    view.hook().openModelsModal()
    await view.settle()
    await view.key("up")
    await view.key("up")
    const chosen = view.highlighted().split(/\s{2,}/)[0]
    expect(chosen).toContain("Role")
    expect(chosen).not.toContain("Role chat")
    const before = view.places("This session", "Role chat", "Role implementer")
    const node = view.node("Role chat")
    view.hold("reset")
    await view.key("r", { ctrl: true })
    await view.key("r", { ctrl: true })
    expect(view.places("This session", "Role chat", "Role implementer")).toEqual(before)
    expect(view.lines().find((line) => line.includes("╭"))).toContain("Resetting...")
    await view.key("r", { ctrl: true })
    await view.key("r", { ctrl: true })
    await view.key("return")
    await view.key("g")
    expect(view.writes).toHaveLength(1)
    expect(view.frame()).not.toContain("Search:")
    await view.answer("reset")
    expect(view.places("This session", "Role chat", "Role implementer")).toEqual(before)
    expect(view.node("Role chat")).toBe(node!)
    expect(view.highlighted()).toContain(chosen!)
    expect(view.toasts).toEqual(["Reset model assignments: This session"])
  })

  test("an open list drops and gains the roles of a module that is turned off and on elsewhere, and keeps the highlight", async () => {
    let roles: readonly string[] = ROLES
    const view = await mountModels({ roles: () => roles })
    view.hook().openModelsModal()
    await view.settle()
    const top = view.places("This session", "Role chat")
    roles = ROLES.filter((id) => id !== "reviewer")
    await view.changeSettings("2")
    expect(view.frame()).not.toContain("Role reviewer")
    roles = ROLES
    await view.changeSettings("3")
    expect(view.frame()).toContain("Role reviewer")
    expect(view.places("This session", "Role chat")).toEqual(top)
    expect(view.frame()).toContain(">Role chat")
  })

  test("a new catalog keeps the highlight on its workflow record while records arrive and leave", async () => {
    let records: readonly string[] = ["charlie", "delta"]
    const view = await mountModels({ records: () => records })
    let publish: (auth: RuntimeAuthView) => void = () => {}
    view.hook().openWorkflowModels({ workflowId: "run", definitionId: "delta", observeCatalog: (published) => { publish = published; return { dispose() {} } } })
    await view.settle()
    expect(view.highlighted()).toContain("delta")
    const revision = async (next: readonly string[], eligibilityRevision: number) => {
      records = next
      publish(authOf("Work", eligibilityRevision))
      await view.settle()
    }
    await revision(["alpha", "bravo", "charlie", "delta"], 2)
    expect(view.highlighted()).toContain("delta")
    await revision(["alpha", "delta"], 3)
    expect(view.highlighted()).toContain("delta")
  })

  test("a scope change keeps the open picker with its search and highlight, and no key saves until its own models arrive", async () => {
    const view = await mountModels()
    view.hook().openModelsModal()
    await view.settle()
    await view.key("return")
    for (const letter of "alpha") await view.key(letter)
    await view.key("down")
    await view.key("down")
    await view.key("down")
    const node = view.node("alpha-3")
    const before = view.places("Search: alpha", "alpha-0", "alpha-3", "enter confirm")
    view.hold("options", "rows")
    await view.key("g", { ctrl: true })
    expect(view.places("Search: alpha", "alpha-0", "alpha-3", "enter confirm")).toEqual(before)
    expect(view.lines().find((line) => line.includes("╭"))).toContain("Updating...")
    expect(view.frame()).toContain("This session › Role chat")
    await view.key("return")
    expect(view.writes).toEqual([])
    expect(view.reads).toContain("options defaults chat")
    await view.answer("options", "rows")
    expect(view.frame()).toContain("New sessions › Role chat")
    expect(view.places("Search: alpha", "alpha-0", "alpha-3", "enter confirm")).toEqual(before)
    expect(view.node("alpha-3")).toBe(node!)
    expect(view.highlighted()).toContain("alpha-3")
    await view.key("return")
    expect(view.writes).toMatchObject([{ type: "model.save_effort", scope: { kind: "defaults" }, model: "alpha-3", expected: { value: { model: "defaults-saved" } } }])
  })

  test.each([
    ["two profiles", { profiles: ["Work", "Home"] }, "Applies to new sessions in the Work profile."],
    ["a different profile for new sessions", { profiles: ["Work", "Home"], defaultsProfile: "Home" }, "Applies to new sessions in the Home profile."],
    ["a different profile with a long name", { profiles: ["Work", "The profile of the second customer account"], defaultsProfile: "The profile of the second customer account" }, "Applies to new sessions in the The profile of the second"],
    ["a skipped saved model", { savedIn: "defaults" }, "Saved: lost-model"],
    ["two profiles and a skipped saved model", { profiles: ["Work", "Home"], savedIn: "defaults" }, "Saved: lost-model"],
  ] as const)("with %s, a scope change moves neither Search nor a row, whatever stands above them", async (_name, options, note) => {
    const view = await mountModels(options)
    view.hook().openModelsModal()
    await view.settle()
    await view.key("return")
    const places = () => view.places("Search:", "alpha-0", "alpha-4", "Input", "enter confirm")
    const before = places()
    expect(before).not.toContain(-1)
    expect(view.frame()).not.toContain(note)
    view.hold("options", "rows")
    await view.key("g", { ctrl: true })
    expect(places()).toEqual(before)
    expect(view.frame()).not.toContain(note)
    await view.answer("options", "rows")
    expect(view.frame()).toContain(note)
    expect(places()).toEqual(before)
    while (view.hook().modelModalState().scope !== "session") {
      await view.key("g", { ctrl: true })
      expect(places()).toEqual(before)
    }
  })

  test.each([["the picker", true, ["Search:", "alpha-0", "alpha-4", "Input", "enter confirm"]], ["the list", false, ["New sessions", "Role chat", "Role implementer", "esc close"]]] as const)("%s moves nothing when Both starts or stops being possible", async (_name, picker, marks) => {
    const note = "use different profiles"
    const view = await mountModels({ profiles: ["Work", "Home"], defaultsProfile: "Home" })
    view.hold("defaults")
    view.hook().openModelsModal()
    await view.settle()
    if (picker) await view.key("return")
    const before = view.places(...marks)
    expect(before).not.toContain(-1)
    expect(view.frame()).not.toContain(note)
    await view.answer("defaults")
    expect(view.frame()).toContain(note)
    expect(view.places(...marks)).toEqual(before)
    // The chat moves to the profile of new sessions, and back.
    await view.publish(SESSION, 2, "Home")
    expect(view.frame()).not.toContain(note)
    expect(view.places(...marks)).toEqual(before)
    await view.publish(SESSION, 3, "Work")
    expect(view.frame()).toContain(note)
    expect(view.places(...marks)).toEqual(before)
  })

  test("a picker that cannot read says so in its place, and Back returns to the role that opened it", async () => {
    const view = await mountModels({ height: 24 })
    view.hook().openModelsModal()
    await view.settle()
    await view.key("up")
    await view.key("up")
    const chosen = view.highlighted()
    const top = view.scroll().scrollTop
    view.hold("options")
    await view.key("return")
    await view.fail("options")
    expect(view.frame()).toContain("Could not read the models: offline")
    await view.key("backspace")
    expect(view.highlighted()).toBe(chosen)
    expect(view.scroll().scrollTop).toBe(top)
    await view.close()

    view.hold("options")
    view.hook().openActiveModelPicker()
    await view.settle()
    await view.fail("options")
    expect(view.frame()).toContain("Effort: Fix the login")
    expect(view.frame()).toContain("Could not read the models: offline")
  })

  test("a profile change keeps the list and its profile mark, and nothing resets until the new profile's rows arrive", async () => {
    const view = await mountModels({ profiles: ["Work", "Home"] })
    view.hook().openModelsModal()
    await view.settle()
    const node = view.node("Role chat")
    await view.key("r", { ctrl: true })
    view.hold("rows")
    await view.publish(SESSION, 2, "Home")
    expect(view.node("Role chat")).toBe(node!)
    expect(view.frame()).toContain("session-model")
    expect(view.frame()).toContain("Models  Work")
    await view.key("r", { ctrl: true })
    await view.key("r", { ctrl: true })
    await view.key("return")
    expect(view.writes).toEqual([])
    expect(view.frame()).not.toContain("Search:")
    await view.answer("rows")
    expect(view.frame()).toContain("Home-model")
    expect(view.frame()).toContain("Models  Home")
    // The first press for Work armed nothing for Home.
    await view.key("r", { ctrl: true })
    expect(view.writes).toEqual([])
    await view.key("r", { ctrl: true })
    expect(view.writes).toMatchObject([{ type: "model.reset_assignments", expected: { chat: { value: { model: "Home-saved" } } } }])
  })

  test("a profile change keeps the picker, saves nothing until the new profile's models arrive, and carries no edit to it", async () => {
    const view = await mountModels()
    view.hook().openModelsModal()
    await view.settle()
    await view.key("return")
    await view.key("down")
    await view.key("left")
    const node = view.node("alpha-1")
    view.hold("rows", "options")
    await view.publish(SESSION, 2, "Home")
    expect(view.node("alpha-1")).toBe(node!)
    await view.key("return")
    await view.key("left")
    expect(view.writes).toEqual([])
    await view.answer("rows", "options")
    expect(view.node("alpha-1")).toBe(node!)
    await view.key("return")
    expect(view.writes).toMatchObject([{ model: "alpha-1", effort: "high", expected: { value: { model: "Home-saved" } } }])
  })

  test("a failed read of a new profile removes the old rows, says why, and Retry reads again", async () => {
    const view = await mountModels({ profiles: ["Work", "Home"] })
    view.hook().openModelsModal()
    await view.settle()
    view.hold("rows")
    await view.publish(SESSION, 2, "Home")
    await view.fail("rows")
    expect(view.frame()).not.toContain("session-model")
    expect(view.frame()).toContain("Could not read the model assignments: offline")
    expect(view.frame()).toContain("Models  Home")
    await view.key("r", { ctrl: true })
    expect(view.frame()).toContain("Home-model")
    expect(view.writes).toEqual([])
  })

  test("a run's rows stay current when its first profile arrives, and wait when it moves to another one", async () => {
    const view = await mountModels()
    let publish: (auth: RuntimeAuthView) => void = () => {}
    view.hook().openWorkflowModels({ workflowId: "run", observeCatalog: (published) => { publish = published; return { dispose() {} } } })
    await view.settle()
    const current = () => { const { reading } = view.hook().modelModalState(); return reading.kind === "ready" && reading.current }
    expect(current()).toBe(true)
    view.hold("rows")
    publish(authOf("Work", 2))
    await view.settle()
    expect(current()).toBe(true)
    publish(authOf("Home", 3))
    await view.settle()
    expect(current()).toBe(false)
  })

  test("a failed reread keeps the rows, says why and how to retry in the frame, and its key arms no Reset", async () => {
    const view = await mountModels()
    view.hook().openModelsModal()
    await view.settle()
    const before = view.places("This session", "Role chat", "Role implementer", "ctrl+r")
    const border = () => view.lines().find((line) => line.includes("╭"))
    // A Reset that was armed before the failure does not survive the retry.
    await view.key("r", { ctrl: true })
    view.hold("rows")
    await view.publish(SESSION, 2)
    await view.fail("rows")
    expect(border()).toContain("Not updated: offline · ctrl+r retry")
    expect(view.places("This session", "Role chat", "Role implementer", "enter edit")).toEqual(before)
    expect(view.frame()).toContain("session-model")
    expect(view.frame()).not.toMatch(/ctrl\+r (?:again )?reset/)
    const reads = view.reads.length
    await view.key("r", { ctrl: true })
    expect(view.reads).toHaveLength(reads + 1)
    expect(border()).not.toContain("Not updated")
    await view.key("r", { ctrl: true })
    expect(view.writes).toEqual([])

    await view.key("return")
    view.hold("options")
    await view.publish(SESSION, 3)
    await view.fail("options")
    expect(border()).toContain("Not updated: offline · ctrl+r retry")
    await view.key("r", { ctrl: true })
    expect(border()).not.toContain("Not updated")
    expect(view.writes).toEqual([])
  })

  test("Fast previews the provider chain and restores it before save", async () => {
    const view = await mountModels({ fast: true })
    view.hook().openActiveModelPicker()
    await view.settle()
    expect(view.frame()).toContain("Subscription → API")
    await view.key("tab")
    expect(view.frame()).toContain("Providers: API")
    expect(view.frame()).not.toContain("Subscription")
    await view.key("tab")
    expect(view.frame()).toContain("Subscription → API")
    expect(view.writes).toEqual([])
  })

  test.each([["left", { effort: "low" }], ["tab", { speed: "fast" }]] as const)("%s pressed after the highlighted model left only confirms the next one, and then edits it", async (edit, saved) => {
    let models = 5
    const view = await mountModels({ models: () => models, fast: true })
    view.hook().openActiveModelPicker()
    await view.settle()
    await view.key("end")
    models = 4
    await view.publish(SESSION, 2)
    const edits = () => { const { pendingEfforts, pendingSpeed } = view.hook().modelModalState(); return [pendingEfforts.size, pendingSpeed] }
    await view.key(edit)
    expect(edits()).toEqual([0, undefined])
    await view.key(edit)
    await view.key("return")
    expect(view.writes).toMatchObject([{ model: "alpha-3", ...saved }])
  })

  test("a key pressed after the highlighted model left only confirms the next one, and saves nothing", async () => {
    let models = 5
    const view = await mountModels({ models: () => models })
    view.hook().openActiveModelPicker()
    await view.settle()
    await view.key("end")
    expect(view.highlighted()).toContain("alpha-4")
    models = 4
    await view.publish(SESSION, 2)
    expect(view.highlighted()).toContain("alpha-3")
    await view.key("return")
    expect(view.writes).toEqual([])
    await view.key("return")
    expect(view.writes).toMatchObject([{ model: "alpha-3" }])
  })
})
