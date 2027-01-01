import { afterEach, describe, expect, it } from "bun:test"
import { createComputed, createRoot, createSignal, type Accessor, type JSX } from "solid-js"
import { createComponent } from "solid-js/web"
import type { RuntimeAuthView } from "../../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { moduleDomainReader } from "../../../../../../src/protocol/client/modules/module-domain.js"
import { READING } from "../../../../../../src/protocol/runtime/reading.js"
import type { CloudAgentsProjectFiles, CloudAgentsView } from "../../../../../../src/protocol/modules/cloud-agents.js"
import type { ContextText, ContextView } from "../../../../../../src/protocol/modules/context-view.js"
import type { FrontendMutation } from "../../../../../../src/protocol/runtime/app-service-types.js"
import type { LoadedWorkflowView } from "../../../../../../src/protocol/session/workflow-view-protocol-types.js"
import { createDraftCache } from "../../../../../../src/tui/components/composer/create-draft-cache.js"
import { createMentionSuggestions } from "../../../../../../src/tui/components/composer/suggestions/create-mention-suggestions.js"
import type { SettingsRow } from "../../../../../../src/tui/modals/settings/settings-modal-types.js"
import { createModalScrollController } from "../../../../../../src/tui/components/modal/scroll/modal-scroll-controller.js"
import { createModalStack } from "../../../../../../src/tui/components/modal-stack.js"
import { ThemeProvider } from "../../../../../../src/tui/context/theme.js"
import { TickPoolProvider } from "../../../../../../src/tui/context/tick-pool-context.js"
import { createHeaderEditor } from "../../../../../../src/tui/hooks/overlays/modals/header-editor.js"
import { useBackgroundModal } from "../../../../../../src/tui/hooks/overlays/modals/use-background-modal.js"
import { useCommandPalette } from "../../../../../../src/tui/hooks/overlays/modals/use-command-palette.js"
import { useStatusModal } from "../../../../../../src/tui/hooks/overlays/modals/use-status-modal.js"
import { workflowInspection } from "../../../modules/_workflow-inspection-fixtures.js"
import { currentHeld } from "../../../../../helpers/current-held.js"
import { createAuthProfileSelection } from "../../../../../../src/tui/hooks/overlays/modals/profile/auth-profile-selection.js"
import { useProfileModal } from "../../../../../../src/tui/hooks/overlays/modals/profile/use-profile-modal.js"
import { useProjectsModal } from "../../../../../../src/tui/hooks/overlays/modals/projects/use-projects-modal.js"
import { createSettingsModalController } from "../../../../../../src/tui/hooks/overlays/modals/settings/settings-modal-controller.js"
import { createCloudAgentsSurface } from "../../../../../../src/tui/modules/cloud-agents/surface.js"
import { createContextViewModel } from "../../../../../../src/tui/modules/context-view/model.js"
import { createMcpList } from "../../../../../../src/tui/modules/mcp/list.js"
import { projectNotificationsTui } from "../../../../../../src/tui/modules/project-notifications/index.js"
import { dismissNotificationRow, notificationCursor, resetNotificationCursor } from "../../../../../../src/tui/modules/project-notifications/list.js"
import { useRemoteModal } from "../../../../../../src/tui/modules/remote/use-remote-modal.js"
import { useUsageModal } from "../../../../../../src/tui/modules/subscription-usage/use-usage-modal.js"
import { createWorkflowCardViewerInput, WorkflowCardViewer } from "../../../../../../src/tui/modules/workflows/card-viewer.js"
import { BOLD } from "../../../../../../src/tui/terminal/text-attributes.js"
import { newProjectView, planAnswer, profilesAnswer } from "../../../../../fixtures/cloud-agents.js"
import { fakeAccountProjects, projectRow } from "../../../../../helpers/account-projects.js"
import { fakeLanes } from "../../../../../helpers/fake-lanes.js"
import { feedChat, feedProject } from "../../../../../helpers/feed-projects.js"
import { NO_MODULE_STATUS } from "../../../../../helpers/module-status.js"
import { recordedDispatch, runtimeDispatch, runtimeQuery } from "../../../../../helpers/runtime-dispatch.js"
import { projectFilesFrom } from "../../../../../helpers/project-files.js"
import { workflowDetail } from "../../../../../helpers/runtime-views.js"
import { testRender } from "../../../../../helpers/tui-render.js"
import { drive, frontendView, items, mapBindings, mapControl, mapOutcome, startNext, wideBindings, wideControl } from "../../../../workflows/vm/_tree-fixtures.js"
import { mountPrompt } from "../../../components/composer/prompt-area-fixture.js"
import { usageAccounts, usageOpenResult, usageRefreshResult, usageSpend } from "../../../usage-fixtures.js"
import { pressCtrl } from "../../_session-modal-fixtures.js"
import { withList, type ProjectList } from "./session/_session-project-list.js"

/** One terminal list over rows that the test publishes. A row is named by its id. */
interface List {
  /** The row that the view draws as highlighted. */
  readonly highlighted: () => string | undefined
  /** Presses one action key. */
  readonly act: () => void | Promise<void>
  /** The mouse press that acts on a row, where the list has one. */
  readonly press?: (id: string) => void | Promise<void>
  /** Sends a key, where the modal stack does not. */
  readonly key?: (name: string) => void
  /** Reads the changed rows, where the list reads them only when the person asks. */
  readonly reread?: () => void
  readonly settle?: () => Promise<void>
}
type Mount = (ids: Accessor<readonly string[]>, acted: (id: string) => void, modal: ReturnType<typeof createModalStack>) => List | Promise<List>
/** What sets one list apart from the others. */
interface Traits {
  /** A press only selects a row, so it needs no confirmation. */
  readonly pressSelects?: true
  /** A row that left never comes back. */
  readonly neverReturns?: true
  /** The line that always stands below the last row, and so takes the highlight from it. */
  readonly below?: string
}

const disposers: (() => void)[] = []
afterEach(() => { for (const dispose of disposers.splice(0)) dispose() })

const tick = () => new Promise<void>((resolve) => { setImmediate(resolve) })

/** Reads and presses the lines of a rendered surface. */
function screen(render: Awaited<ReturnType<typeof testRender>>) {
  disposers.push(() => render.renderer.destroy())
  const lines = () => render.captureCharFrame().split("\n")
  return {
    render, lines,
    settle: async () => { await tick(); await render.renderOnce(); await render.renderOnce() },
    /** Presses the last place on screen that shows `text`. */
    async click(text: string) {
      const y = lines().findLastIndex((line) => line.includes(text))
      if (y < 0) throw new Error(`not on screen: ${text}\n${lines().join("\n")}`)
      await render.mockMouse.click(lines()[y]!.lastIndexOf(text), y)
    },
  }
}
async function draw(surface: () => JSX.Element) {
  const shown = screen(await testRender(() => createComponent(ThemeProvider, { mode: "dark", get children() { return createComponent(surface, {}) } }), { width: 100, height: 50 }))
  await shown.settle()
  return shown
}
function topElement(modal: ReturnType<typeof createModalStack>): JSX.Element {
  const element = modal.stack[0]?.element
  return typeof element === "function" ? element() : element
}

const authView = (ids: readonly string[]): RuntimeAuthView => ({
  providers: [], warnings: [],
  subscriptionSpendConsent: { kind: "unavailable", profileId: "a", message: "Flywheel could not read this profile's paid-use settings. Paid use is off until it can." },
  profile: { id: "a", displayName: "a", source: "sticky", availableProfiles: ids.map((id) => ({ id, displayName: id })) },
})

function settings(modal: ReturnType<typeof createModalStack>, rows: () => readonly SettingsRow[]) {
  const controller = createSettingsModalController({ modal, renderModal: () => null, blocked: () => false, rows })
  controller.open()
  return controller
}

const LISTS: readonly (readonly [name: string, list: Mount, traits?: Traits])[] = [
  ["remote devices", (ids, acted, modal) => {
    const hook = useRemoteModal({
      modal, renderModal: () => null, showToast: () => {},
      appService: { dispatch: runtimeDispatch({ "remote.device.revoke": async ({ deviceId }) => { acted(deviceId); return { kind: "committed" } } }) },
      view: () => ({
        relayUrl: "", connection: "connected", attachedClients: 0, pairing: null, lastError: null, machine: "Box", pushPublicKey: null, projects: [],
        devices: ids().map((id) => ({ id, label: id, pairedAt: 0, notifies: false, attached: false })),
      }),
    })
    hook.openRemoteModal()
    return { highlighted: () => ids()[hook.cursor()], act: () => { modal.input({ name: "d" }) } }
  }, { pressSelects: true }],
  ["command palette", (ids, acted, modal) => {
    const hook = useCommandPalette({ modal, renderModal: () => null, commands: () => ids().map((id) => ({ id, title: id, description: id })), onActivate: (text) => acted(text.slice(1)) })
    hook.openCommandPalette()
    return { highlighted: () => ids()[hook.commandPaletteState().cursor], act: () => { modal.input({ name: "return" }) }, press: (id) => hook.handleRowClick(ids().indexOf(id)) }
  }],
  ["settings topic", (ids, acted, modal) => {
    const controller = settings(modal, () => ids().map((id) => ({ kind: "cycle", id, label: id, value: () => "On", onActivate: () => acted(id), onStep: () => acted(id) })))
    return { highlighted: () => ids()[controller.cursor()], act: () => { modal.input({ name: "right" }) }, press: (id) => controller.activateRow(ids().indexOf(id)) }
  }],
  ["settings choice", (ids, acted, modal) => {
    const controller = settings(modal, () => [{
      kind: "single-select", id: "row", label: "Row", value: () => "", currentId: () => "a", onSelect: acted,
      options: () => ids().map((id) => ({ kind: "choice" as const, id, label: id })),
    }])
    modal.input({ name: "return" })
    return { highlighted: () => { const view = controller.view(); return "cursor" in view ? ids()[view.cursor] : undefined }, act: () => { modal.input({ name: "return" }) }, press: (id) => controller.selectOption(ids().indexOf(id)) }
  }],
  ["settings checkboxes", (ids, acted, modal) => {
    const controller = settings(modal, () => [{
      kind: "multiselect", id: "row", label: "Row", value: () => "", selectedIds: () => [], onToggle: acted,
      options: () => ids().map((id) => ({ id, label: id, category: "Group" })),
    }])
    modal.input({ name: "return" })
    return { highlighted: () => { const view = controller.view(); return "cursor" in view ? ids()[view.cursor - 1] : undefined }, act: () => { modal.input({ name: "space" }) }, press: (id) => controller.toggleOption(ids().indexOf(id) + 1) }
  }],
  ["active profile", (ids, acted, modal) => {
    const auth = () => authView(ids())
    const hook = useProfileModal({
      auth: () => currentHeld(auth()), refreshAuth: () => {}, modal, renderModal: () => null, showToast: () => {},
      appService: { onLane: fakeLanes().onLane, subscribe: () => () => {}, query: runtimeQuery({ authStatusSnapshot: async () => ({ snapshotPosition: 0, auth: auth() }) }) },
      authProfileSelection: createAuthProfileSelection({ reviewActiveProfile: async () => true, appService: { dispatch: runtimeDispatch({}) }, foregroundSessionId: () => "chat", showToast: () => {} }),
    })
    hook.openProfileSwitcher()
    const report = () => { const target = hook.profileModalResult().scopeFor; if (target !== undefined) acted(target) }
    return { highlighted: () => ids()[hook.profileModalCursor()], act: () => { modal.input({ name: "return" }); report() }, press: (id) => { hook.selectProfileRow(ids().indexOf(id)); report() } }
  }],
  ["background commands", (ids, acted, modal) => {
    const hook = useBackgroundModal({
      modal, renderModal: () => null, showToast: () => {}, navigateToProcess: () => {}, openTarget: () => {},
      openLink: () => {}, revealQuestion: () => {},
      createSessionSurface: () => { throw new Error("no subagent runs a command here") },
      signals: {
        foregroundId: () => "chat", pendingQuestion: () => undefined, streamingToolText: () => ({}), roleView: () => undefined, ensureRoleViews: () => {},
        backgroundIndex: {
          follow: () => () => {}, start: () => {}, refresh: () => {},
          state: () => ({ status: "ready", rows: ids().map((id, index) => ({ id, kind: "command", title: id, status: "running", startedAtMs: index, cardToolUseId: id, stop: { sessionId: "chat", toolUseId: id } })) }),
        },
      },
      appService: { dispatch: runtimeDispatch({ "background.terminate": async ({ toolUseId }) => { acted(toolUseId); return { ok: true } } }) },
    })
    hook.openBackgroundModal({ tab: "commands" })
    const view = () => hook.backgroundModalView("commands")
    return { highlighted: () => view().rows[view().cursor]?.id, act: () => { modal.input({ name: "x" }) }, press: (id) => hook.stopBackgroundRow(view().rows.findIndex((row) => row.id === id)) }
  }],
  ["MCP servers", (ids, acted, modal) => {
    const list = createMcpList({
      read: moduleDomainReader(() => ({ servers: ids().map((name) => ({ name, status: "needs_auth", toolCount: 1, definitionScope: "global", enabledScope: "global", enabled: true, hasGlobalFallback: false, expected: "" })), claudeAiConnectors: false })),
      client: { dispatch: runtimeDispatch({ "mcp.setEnabled": async ({ server }) => { acted(server); return { ok: true } }, "mcp.authenticate": async ({ server }) => { acted(server); return { ok: true } } }) },
      projectRoot: () => "/work", showToast: () => {}, close: () => {},
    })
    modal.push(() => null, { onKey: list.key })
    return { highlighted: () => ids()[list.cursor()], act: () => { modal.input({ name: "e" }) }, press: (id) => list.repair(ids().indexOf(id)) }
  }],
  ["notifications", (ids, acted, modal) => {
    resetNotificationCursor()
    const host = {
      read: moduleDomainReader(() => ids().map((id) => ({ id, sourceId: id, title: id, message: id, severity: "warning", createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER }))),
      client: { dispatch: runtimeDispatch({ "project_notifications.dismiss": async ({ episodeId }) => { acted(episodeId); return { ok: true } } }) },
      navigate: { openSettings: async () => {}, openSurface: () => {}, navigateSession: () => {} },
      showToast: () => {}, scroll: createModalScrollController(), close: () => {},
    }
    modal.push(() => null, { onKey: (event) => { projectNotificationsTui.surfaces[0].onKey(event, host) } })
    return { highlighted: () => ids()[notificationCursor(host.read)], act: () => { modal.input({ name: "d" }) }, press: (id) => dismissNotificationRow(host, ids().indexOf(id)) }
  }],
  ["status", (ids, acted, modal) => {
    const hook = useStatusModal({
      modal, renderModal: () => null, followModules: () => NO_MODULE_STATUS, rows: () => ids().map((id) => ({ label: id, value: id, action: { kind: "command", id } as const })),
      copy: async () => "clipboard", showToast: () => {}, activate: (action) => { if (action.kind === "command") acted(action.id) },
    })
    hook.openStatusModal()
    modal.input({ name: "down" })
    return { highlighted: () => ids()[hook.statusCursor()], act: () => { modal.input({ name: "return" }) }, press: (id) => hook.selectStatusRow(ids().indexOf(id)) }
  }],
  ["header editor", async (ids, acted, modal) => {
    const readings = () => ids().map((id) => ({ id, label: id, parts: [], words: "" }))
    const shown = await draw(() => {
      createHeaderEditor({ modal, projectRoot: () => "/repo", header: {
        chosen: readings, others: () => [], drawn: readings, keptTabs: () => 3, saving: () => false, setEditing: () => {},
        move: () => ({ kind: "reset" }), save: async (edit) => { acted("id" in edit ? edit.id : edit.kind) },
      } })({})
      return topElement(modal)
    })
    const highlighted = () => { const line = shown.lines().flatMap((text) => /│ *› (?:\[x\] )?(\w+)/.exec(text)?.[1] ?? [])[0]; return line === "Tabs" ? "tabs" : line }
    return {
      highlighted, settle: shown.settle,
      act: () => { modal.input({ name: highlighted() === "tabs" ? "right" : "space" }) },
      // The last mark of the Tabs line is its button for one tab more.
      press: (id) => shown.click(id === "tabs" ? "›" : `[x] ${id}`),
    }
  }, { below: "tabs" }],
  ["sessions", async (ids, acted) => {
    const list = await new Promise<ProjectList>((resolve) => {
      void withList({ projects: [] }, (t) => {
        createComputed(() => t.setProjects([feedProject("p", ids().map((id, index) => feedChat(id, { lastActiveAt: 1_000 - index })), { state: { kind: "open" } })]))
        t.hook.openSessionsModal()
        resolve(t)
        return new Promise((release) => { disposers.push(release) })
      })
    })
    const report = () => { for (const call of list.done()) acted(call.replace("open p ", "")) }
    return {
      highlighted: () => list.selected().replace("p/", ""), key: (name) => { list.modals.input({ name }) },
      act: () => { list.enter(); report() },
      press: (id) => { list.hook.activateRow(list.labels().indexOf(`p/${id}`)); report() },
    }
  }],
  ["projects", (ids, acted, modal) => {
    const account = fakeAccountProjects()
    const hook = useProjectsModal({ modal, renderModal: () => null, now: () => 1_000_000, projects: account.service, accountHome: "/home/me", newChat: async (id) => { acted(id) }, showToast: () => {} })
    hook.openProjectsModal()
    createComputed((before: readonly string[]) => {
      account.send(...before.filter((id) => !ids().includes(id)).map((project) => ({ kind: "project.removed", project }) as const))
      account.list(...ids().map((id, index) => projectRow(id, { lastUsedAt: 1_000 - index })))
      return ids()
    }, [])
    return { highlighted: () => hook.rows()[hook.cursor()]?.id, act: () => { modal.input({ name: "return" }) } }
  }, { pressSelects: true }],
  ...(["accounts", "spend"] as const).map((view): readonly [string, Mount, Traits] => [`usage ${view}`, async (ids, acted, modal) => {
    const client = {
      onLane: () => () => {},
      dispatch: runtimeDispatch({ "usage.open": () => usageOpenResult, "usage.refresh": () => usageRefreshResult }),
      query: runtimeQuery({
        "usage.accounts": () => ({ ...usageAccounts, sources: usageAccounts.sources.slice(0, 1).flatMap((source) => ids().map((sourceId) => ({ ...source, sourceId }))) }),
        "usage.spend": () => ({ ...usageSpend, sources: usageSpend.sources.slice(0, 1).flatMap((source) => ids().map((sourceId) => ({ ...source, sourceId, models: [] }))) }),
      }),
    }
    const auth = authView([])
    const hook = useUsageModal({ initialView: view, modal, renderModal: () => null, foregroundId: () => undefined, client, showToast: () => {}, auth: () => currentHeld({ ...auth, profile: { ...auth.profile, id: "profile" } }) })
    const selected = () => hook.selectedIn(hook.usageView()).sourceId
    const settle = async () => { await tick(); await tick() }
    hook.openUsageModal()
    await settle()
    return {
      highlighted: selected, reread: hook.refreshUsage, settle,
      // Enter reviews the reset of an account, and goes from Spend to the account.
      act: async () => {
        modal.input({ name: "return" })
        await settle()
        const attempt = hook.resetAttempt()
        if (attempt.kind === "reviewing") acted(attempt.sourceId)
        else if (hook.usageView() !== view) acted(selected() ?? "none")
      },
    }
  }, { pressSelects: true }]),
  // A newer request of Flywheel's own replaces the earlier one of its purpose for good.
  ["context view", async (ids, acted, modal) => {
    const view = (): ContextView => ({ reading: 0, resetSince: false, request: null, own: ids().map((requestId) => ({ requestId, purpose: "session-title", model: "gpt", sentAt: 0, tokens: 1 })) })
    const model = createContextViewModel({
      onLane: fakeLanes().onLane, contextTokens: () => 0, navigate: { openSettings: async () => {}, openSurface: () => {}, navigateSession: () => {} },
      client: { query: runtimeQuery({ "context.request": ({ requestId }) => { if (requestId !== undefined) acted(requestId); return view() } }) },
    }, "chat", () => {})
    modal.push(() => null, { onKey: model.key })
    await tick()
    return {
      highlighted: model.selected, reread: () => { void model.refresh() }, act: () => { modal.input({ name: "return" }) },
      press: (id) => model.activate(model.lines().find(({ key }) => key === id)),
    }
  }, { neverReturns: true }],
  ["slash commands", async (ids, acted) => {
    const draftCache = createDraftCache()
    draftCache.set("chat", { text: "/", pastes: [], attachments: [] })
    const shown = screen(await mountPrompt({
      draftCache, foregroundId: () => "chat", kittyKeyboard: true, dispatchableNames: () => [],
      slashCatalog: () => ids().map((id) => ({ id, value: `/${id}`, title: id, footer: `/${id}` })),
      onSubmit: ({ text }) => { acted(text.slice(1).trim()); return true },
    }))
    await shown.settle()
    return {
      highlighted: () => shown.render.captureSpans().lines.flatMap(({ spans }) => spans).find(({ text, attributes }) => text.startsWith("/") && attributes === BOLD)?.text.slice(1).trim(),
      settle: shown.settle, key: (name) => { shown.render.mockInput.pressArrow(name === "up" ? "up" : "down") },
      act: () => { shown.render.mockInput.pressEnter() }, press: (id) => shown.click(`/${id} `),
    }
  }],
]

const BASE = ["a", "b", "c", "d"]

async function mount(list: Mount, chosen: string) {
  const [ids, setIds] = createSignal<readonly string[]>(BASE)
  const acted: string[] = []
  const modal = createModalStack()
  const view = await createRoot((dispose) => {
    disposers.push(() => { modal.clear(); dispose() })
    return list(ids, (id) => { acted.push(id) }, modal)
  })
  const { highlighted, settle = tick, key = (name: string) => { modal.input({ name }) } } = view
  const down = async () => { key("down"); await settle() }
  for (let step = 0; step < 8 && highlighted() !== chosen; step++) await down()
  expect(highlighted()).toBe(chosen)
  return {
    highlighted, acted, down,
    act: async () => { await view.act(); await settle() },
    press: async (id: string) => { await view.press?.(id); await settle() },
    publish: async (next: readonly string[]) => { setIds(next); view.reread?.(); await settle(); return highlighted() },
  }
}

/** PI-INTERACTION-299, for every list that a published view can change. */
describe.each(LISTS)("the highlight of %s", (_name, list, traits: Traits = {}) => {
  it("follows its item when a row arrives above it, and acts on it", async () => {
    const t = await mount(list, "b")
    expect(await t.publish(["new", ...BASE])).toBe("b")
    await t.act()
    expect(t.acted).toEqual(["b"])
  })

  it.each([["b", "c"], ["d", traits.below ?? "c"]] as const)("moves from the removed row %s to %s, which the first action key only confirms", async (chosen, neighbour) => {
    const t = await mount(list, chosen)
    expect(await t.publish(BASE.filter((id) => id !== chosen))).toBe(neighbour)
    await t.act()
    expect([t.acted, t.highlighted()]).toEqual([[], neighbour])
    await t.act()
    expect(t.acted).toEqual([neighbour])
  })

  it("acts at once after the person moves from the neighbour", async () => {
    const t = await mount(list, "b")
    await t.publish(["a", "c", "d"])
    await t.down()
    await t.act()
    expect(t.acted).toEqual(["d"])
  })

  it.each(traits.neverReturns ? [] : [[["a", "c", "d"]], [[]]])("returns to its item when it comes back after the rows %j", async (between) => {
    const t = await mount(list, "b")
    await t.publish(between)
    expect(await t.publish(BASE)).toBe("b")
    await t.act()
    expect(t.acted).toEqual(["b"])
  })
})

describe.each(LISTS.filter((entry) => !entry[2]?.pressSelects))("a press on %s", (_name, list, traits: Traits = {}) => {
  it.each([[["new", ...BASE]], ...(traits.neverReturns ? [] : [[[]]])])("acts on the highlighted row at once after the rows %j", async (between) => {
    const t = await mount(list, "b")
    await t.publish(between)
    if (between.length === 0) await t.publish(BASE)
    await t.press("b")
    expect(t.acted).toEqual(["b"])
  })

  it("only chooses the neighbour of a removed last row, and acts on the next press", async () => {
    const neighbour = traits.below ?? "c"
    const t = await mount(list, "d")
    await t.publish(["a", "b", "c"])
    await t.press(neighbour)
    expect(t.acted).toEqual([])
    await t.press(neighbour)
    expect(t.acted).toEqual([neighbour])
  })

  it.each(["c", "d"])("only chooses row %s right after the highlighted row left, and acts on the next press", async (pressed) => {
    const t = await mount(list, "b")
    await t.publish(["a", "c", "d"])
    await t.press(pressed)
    expect([t.acted, t.highlighted()]).toEqual([[], pressed])
    await t.press(pressed)
    expect(t.acted).toEqual([pressed])
  })
})

it("the Sessions list moves to the neighbour of a chat that left, and the first key on it opens, deletes, pins, or starts nothing", async () => {
  const without = (gone: string) => [feedProject("a", ["a1", "a2", "a3"].filter((id) => id !== gone).map((id, index) => feedChat(id, { lastActiveAt: 1_000 - index })), { state: { kind: "open" } })]
  await withList({ projects: without("") }, (t) => {
    const openFirst = () => t.hook.activateRow(t.hook.modalCursor())
    for (const act of [t.enter, openFirst, () => pressCtrl(t.modals, "d"), () => pressCtrl(t.modals, "p"), () => pressCtrl(t.modals, "n")]) {
      t.setProjects(without(""))
      t.hook.openSessionsModal()
      t.select("a/a2")
      t.setProjects(without("a2"))
      expect(t.selected()).toBe("a/a3")
      const actions = t.keys()
      act()
      expect([t.done(), t.hook.modalConfirmDelete(), t.keys(), t.selected()]).toEqual([[], undefined, actions, "a/a3"])
    }
    t.enter()
    expect(t.done()).toEqual(["open a a3"])
  })
})

/** One query has one answer, and the next query starts on its first file, so a file never leaves and comes back. */
describe.each(["key", "press"])("the chosen file of the @ picker, by %s", (by) => {
  it.each([
    [["new", "a", "b", "c"], "b", undefined],
    [["a", "c"], "b", "c"],
    [["a", "b"], "c", "b"],
  ] as const)("in the answer %j is %s, or its neighbour %s once the person confirms it", async (answer, chosen, neighbour) => {
    await createRoot(async (dispose) => {
      try {
        const [text, setText] = createSignal("@x")
        const files: readonly string[][] = [["a", "b", "c"], [...answer]]
        const picker = createMentionSuggestions({
          textBeforeCursor: text, inputText: text, cursorOffset: () => text().length,
          projectFiles: projectFilesFrom(async (query) => files[query.length - 1] ?? []),
        })
        const read = async () => { await Bun.sleep(0); await Bun.sleep(1) }
        await read()
        setText("@xy")
        picker.moveSelection(1)
        for (let step = 1; step < 4 && picker.matches()[picker.selectedIndex()]?.id !== chosen; step++) picker.moveSelection(1)
        await read()
        const target = neighbour ?? chosen
        expect(picker.completedText()).toBe(`@${target} `)
        const claim = () => by === "key" ? picker.claim() : picker.claim(picker.matches().findIndex(({ id }) => id === target))
        expect(claim()).toBe(neighbour === undefined)
        expect([claim(), picker.completedText()]).toEqual([true, `@${target} `])
      } finally { dispose() }
    })
  })
})

it("the context view opens the switch of a section only on the second key, after the line under the section left", async () => {
  await createRoot(async (dispose) => {
    try {
      const opened: unknown[] = []
      const pages: ContextText[] = [{ text: "first", next: 1 }, { text: "last", next: null }]
      const model = createContextViewModel({
        onLane: fakeLanes().onLane, contextTokens: () => 0, navigate: { openSettings: async (destination) => { opened.push(destination) }, openSurface: () => {}, navigateSession: () => {} },
        client: { query: runtimeQuery({
          "context.request": () => ({ reading: 1, resetSince: false, own: [], request: { requestId: "r", model: "gpt", sentAt: 0, total: 1, exact: true, groups: [{ id: "system", parts: [{ id: "section:logging", name: "Logging", tokens: 1, section: { switch: "logging" } }] }] } }),
          "context.text": ({ offset }) => pages[offset]!,
        }) },
      }, "chat", () => {})
      await tick()
      for (const name of ["return", "down", "return", "down"]) { model.key({ name }); await tick() }
      expect(model.selected()).toBe("latest/section:logging#action")
      model.key({ name: "return" })
      await tick()
      expect(model.selected()).toBe("latest/section:logging")
      model.key({ name: "s" })
      expect(opened).toEqual([])
      model.key({ name: "s" })
      expect(opened).toHaveLength(1)
    } finally { dispose() }
  })
})

/** The setup page. A failed build elsewhere makes it read its files again. */
async function cloudAgents(environmentFiles: readonly string[]) {
  const modal = createModalStack()
  const commands: FrontendMutation[] = []
  const answer = (paths: readonly string[]): CloudAgentsProjectFiles => ({ kind: "files", files: 1, bytes: 1, setupScript: true, model: "gpt-6", environmentFiles: paths })
  let files = answer(environmentFiles)
  let builds = 0
  const [view, setView] = createSignal<CloudAgentsView>(newProjectView)
  const shown = await draw(() => {
    createCloudAgentsSurface({
      modal, enabled: () => true, runtimeOpensBrowser: true, onLane: fakeLanes().onLane, read: moduleDomainReader(() => view()),
      clipboard: { copy: async () => "clipboard" }, showToast: () => {},
      client: { query: runtimeQuery({}), dispatch: recordedDispatch((command) => { commands.push(command) }, runtimeDispatch({
        "cloud_agents.watch": async () => ({ ok: true }), "cloud_agents.profiles": async () => ({ ...profilesAnswer, regions: ["r-1", "r-2", "r-3"] }),
        "cloud_agents.account_plan": async () => planAnswer, "cloud_agents.project_files": async () => files,
      })) },
    })("setup")
    return topElement(modal)
  })
  const highlighted = () => shown.lines().flatMap((line) => /> (\S+(?: \.\S+)?)/.exec(line)?.[1] ?? [])[0]
  const key = async (name: string) => { modal.input({ name }); await shown.settle() }
  return {
    highlighted, key, commands,
    text: () => shown.lines().join(" ").replace(/[│> ]+/g, " "),
    click: async (text: string) => { await shown.click(text); await shown.settle() },
    goTo: async (name: string) => { for (let step = 0; step < 12 && highlighted() !== name; step++) await key("down"); expect(highlighted()).toBe(name) },
    publish: async (next: CloudAgentsView) => { setView(next); await shown.settle() },
    async rereadFiles(...next: readonly string[]) {
      files = answer(next)
      builds += 1
      setView({ ...newProjectView, image: { state: "failed", failure: { at: builds, message: "The build failed.", hasLog: false } } })
      await shown.settle()
    },
  }
}

describe.each(["key", "press"])("Cloud agents, by %s", (by) => {
  it("acts at once on the chosen file when it comes back below a new one", async () => {
    const t = await cloudAgents([".a", ".b"])
    await t.goTo("Upload .b")
    await t.rereadFiles(".new", ".a", ".b")
    expect(t.highlighted()).toBe("Upload .b")
    await (by === "key" ? t.key("return") : t.click("Upload .b"))
    expect(t.text()).toContain("Upload .new Off Upload .a Off Upload .b On")
  })

  it("only confirms the control that took the highlight of a file that left", async () => {
    const t = await cloudAgents([".a", ".b"])
    await t.goTo("Upload .b")
    await t.rereadFiles(".a")
    expect(t.highlighted()).toBe("Projects")
    const act = () => by === "key" ? t.key("return") : t.click("Upload .a")
    await act()
    expect(t.text()).toContain("Upload .a Off")
    expect(t.text()).toContain("[Each project you open]")
    await act()
    expect(t.text()).toContain(by === "key" ? "[This project]" : "Upload .a On")
  })

  // The list of regions is read once for an opening, so one region cannot arrive or leave while it shows.
  it("keeps the chosen region while a setup that started elsewhere empties the list", async () => {
    const t = await cloudAgents([])
    await t.goTo("Region")
    await t.key("return")
    await t.key("down")
    expect(t.highlighted()).toBe("r-2")
    await t.publish({ ...newProjectView, work: { kind: "setup", startedAt: 0 } })
    expect(t.text()).not.toContain("r-2")
    await t.publish({ ...newProjectView, ended: { kind: "setup", at: 1, problem: { message: "The setup failed." } } })
    await (by === "key" ? t.key("return") : t.click("r-2"))
    expect(t.commands.findLast(({ type }) => type === "cloud_agents.account_plan")).toMatchObject({ region: "r-2" })
  })
})

async function workflowCardViewer(first: LoadedWorkflowView) {
  const [view, setView] = createSignal<LoadedWorkflowView | undefined>(first)
  const input = createWorkflowCardViewerInput()
  const opened: string[] = []
  const detail = workflowDetail({ admittedActions: [] })
  const shown = await draw(() => createComponent(TickPoolProvider, { get children() { return createComponent(WorkflowCardViewer, {
    workflowId: "run", inspectWorkflow: () => workflowInspection({ detail: () => detail, view, live: () => [] }), input, active: () => true, roleView: () => undefined,
    models: { pendingLabel: () => READING }, appService: { dispatch: runtimeDispatch({}) }, returnsTo: () => "Chat", showToast: () => {}, confirmCancel: async () => false,
    onClose: () => { opened.push("close") }, onOpenAgent: ({ agentNodeId }) => { opened.push(agentNodeId) }, onOpenModels: (agentNodeId) => { opened.push(`models ${agentNodeId}`) },
  }) } }))
  const selected = () => shown.lines().find((line) => line.includes("> ")) ?? ""
  const key = async (name: string) => { input.onKey({ name }); await shown.settle() }
  return {
    opened, selected, key,
    click: async (text: string) => { await shown.click(text); await shown.settle() },
    goTo: async (text: string) => { for (let step = 0; step < 12 && !selected().includes(text); step++) await key("down"); expect(selected()).toContain(text) },
    publish: async (next: LoadedWorkflowView | undefined) => { setView(next); await shown.settle() },
  }
}

/** An agent line leaves only when its phase folds, and the phase then takes the highlight, also from the last line. */
describe("the workflow card", () => {
  const planning = frontendView(startNext(mapControl()), mapBindings)
  const mapped = frontendView(startNext(drive(mapControl(), mapOutcome(items("a", "b")), ({ attempts }) => attempts.some(({ state }) => state._tag === "completed"))), mapBindings)

  it.each(["key", "press"])("acts at once by %s on the chosen line after agents arrive above it, and after the plan leaves and comes back", async (by) => {
    const t = await workflowCardViewer(planning)
    await t.goTo("tail")
    for (const between of [mapped, undefined]) {
      await t.publish(between)
      await t.publish(mapped)
      expect(t.selected()).toContain("tail")
      await (by === "key" ? t.key("return") : t.click("tail"))
      expect(t.opened.splice(0)).toEqual([expect.stringContaining("models ")])
    }
  })

  it("only confirms the folded phase with the first Right", async () => {
    const after = (completed: number) => frontendView(startNext(drive(wideControl(3), () => ({ handoff: { summary: "done" } }), ({ attempts }) => attempts.filter(({ state }) => state._tag === "completed").length >= completed)), wideBindings)
    const t = await workflowCardViewer(after(0))
    await t.goTo("Target 2")
    for (let completed = 1; completed < 6 && t.selected().includes("Target 2"); completed++) await t.publish(after(completed))
    expect(t.selected()).toContain("implement ▸")
    await t.key("right")
    expect(t.selected()).toContain("implement ▸")
    await t.key("right")
    expect(t.selected()).toContain("implement ▾")
  })
})
