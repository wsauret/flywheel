import { shownOf } from "../../../../src/protocol/runtime/reading.js"
import { currentHeld } from "../../../../tests/helpers/current-held.js"
import { mixedPanelSettings } from "../../../test-support/mixed-panel-settings.js"
import type { ClientContextValue } from "../../app/client-context.js"
import { batch, createComponent, createRoot, createSignal } from "solid-js"
import type { InlineSettingAction } from "../../client/settings-actions.js"
import type { ModuleId } from "../../../../src/protocol/runtime/module-ids.js"
import type { RuntimeAuthStatusSnapshotResult, RuntimeAuthView } from "../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { ProviderCatalogDiscovery, ProviderModelRow, ProviderModelTarget, ProviderModelView, RuntimeProviderModelHiddenResult } from "../../../../src/protocol/auth/provider-model-preference-protocol-types.js"
import { fakeClient, fakeClientActions, fakeRuntimeSession, fakeViewState, fakeWebModuleHost } from "../../app/client-context-fixture.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import type { ModuleDomainViews } from "../../client/domains/module-domain-views.js"
import type { ClientViewState } from "../../client/session/view-state.js"
import { PersistentPane } from "../../app/screens/persistent-pane.js"
import { createQuestionInteractions, QuestionPanel } from "../../app/transcript/questions/question-panel.js"
import { SessionNotices } from "../../app/sessions/session-notices.js"
import { keepRowFocus } from "../../app/controls/row-focus.js"
import { ProviderModelsSheet } from "../../app/sheets/providers/provider-models-sheet.js"
import { AgentHeader } from "./screen/agent-header.js"
import { createWorkflowAgentDescription } from "./screen/agent-description.js"
import type { WorkflowAgentModel } from "../../../../src/protocol/client/work/workflow/workflow-agent.js"
import { WorkflowCard } from "./card.js"
import { workflowCard } from "../../../../src/protocol/client/work/workflow/workflow-card.js"
import { workflowOutline } from "../../../../src/protocol/client/work/workflow/workflow-outline.js"
import { ModuleCounts } from "../../app/sessions/counts/module-counts.js"
import { SettingsSheet } from "../../app/sheets/settings/settings-sheet.js"
import { StatusSheet } from "../../app/sheets/workspace/status-sheet.js"
import type { PanelSeat, PanelSettings } from "../../client/session-settings.js"
import type { LoadedWorkflowView, WorkflowAgentLive } from "../../../../src/protocol/session/workflow-view-protocol-types.js"
import { createElement, insert, nodes, textContent, withPointer } from "../../test-support/render-ownership-host-fixture.js"
import { actionOwner } from "../../app/action-owner-fixture.js"
import type { RoleAssignmentView } from "../../../../src/protocol/auth/role-protocol-types.js"

const tick = async (): Promise<void> => {
  for (let turn = 0; turn < 30; turn += 1) await Promise.resolve()
}

const authFor = (providerId: string): RuntimeAuthView => ({
  eligibilityRevision: 1,
  providers: [{
    providerId,
    kind: "singleton",
    source: "stored_key",
    expired: false,
    modelCapable: true,
    loginMethod: "api-key",
    statusRank: 0,
    group: "model",
    accounts: [],
    displayName: "OpenAI",
  }],
  warnings: [],
  profile: { id: "personal", displayName: "Personal", source: "default", availableProfiles: [] },
  subscriptionSpendConsent: { kind: "unavailable", profileId: "personal", message: "Flywheel could not read this profile's paid-use settings. Paid use is off until it can." },
})

export function mountProviderModels(focus?: ReturnType<ClientContextValue["sheetFocus"]>, initialAuth = authFor("openai")) {
  return createRoot((disposeRoot) => {
    const root = createElement("root")
    let authStatus: RuntimeAuthStatusSnapshotResult = { snapshotPosition: 1, auth: initialAuth }
    const defaults = authFor("default-provider")
    const defaultAuthStatus = { kind: "ready", value: { snapshotPosition: 1, auth: { ...defaults, profile: { ...defaults.profile, id: "work", displayName: "Work" } } } } as const
    const [state, setState] = createSignal(fakeViewState({ authStatus: currentHeld(authStatus), defaultAuthStatus, sessionId: "chat" }))
    const publishAuth = (next: RuntimeAuthStatusSnapshotResult) => {
      authStatus = next
      setState((current) => ({ ...current, authStatus: currentHeld(authStatus) }))
    }
    const queries: Array<{ readonly resolve: (modelId?: string, checked?: boolean, autoEnableNewModels?: boolean) => void; readonly resolveRows: (rows: readonly ProviderModelRow[], audit?: ProviderModelView["audit"]) => void; readonly reject: (cause: unknown) => void }> = []
    let queryCount = 0
    let dispatchCount = 0
    const dispatches: Array<(reply?: string | ProviderModelView) => void> = []
    const reports: string[] = []
    const refreshes: unknown[] = []
    const mutations: unknown[] = []
    const heldWrite = (mutation: { readonly type: string; readonly queriedProfileId: string; readonly queriedEligibilityRevision: number; readonly target: ProviderModelTarget }) => {
      dispatchCount += 1
      mutations.push(mutation)
      return new Promise<RuntimeProviderModelHiddenResult | ProviderModelView>((resolve, reject) => {
        const eligibilityRevision = mutation.queriedEligibilityRevision + Number(mutation.type !== "provider_models.recheck")
        dispatches.push((reply) => typeof reply === "string" ? reject(new Error(reply)) : resolve(reply ?? {
          profileId: mutation.queriedProfileId, eligibilityRevision, target: mutation.target, hidden: true,
        }))
      })
    }
    const catalog: ProviderCatalogDiscovery = { kind: "available", provenance: "static", liveOutcome: "valid" }
    const connection = fakeRuntimeConnection({
      queries: {
        "provider_models.query": (request) => {
          queryCount += 1
          const revision = queryCount
          return new Promise((resolve, reject) => {
            queries.push({
              resolve: (modelId, checked = true, autoEnableNewModels = true) => resolve({
                autoEnableNewModels,
                profileId: request.profileId,
                eligibilityRevision: revision,
                target: request.target,
                providerDisplayName: request.target.providerId,
                catalog,
                rows: [{ modelId: modelId ?? `model-${revision}`, checked, optInAvailable: true, configured: false }],
              }),
              reject,
              resolveRows: (rows, audit) => resolve({
                autoEnableNewModels: true,
                profileId: request.profileId,
                eligibilityRevision: revision,
                target: request.target,
                providerDisplayName: request.target.providerId,
                catalog,
                rows,
                recheckAvailable: true,
                freeRoutes: { enabled: false },
                audit,
              }),
            })
          })
        },
      },
      mutations: {
        "auth.catalog.refresh": (request) => {
          refreshes.push(request)
          return { ok: true }
        },
        "provider_model.set": async request => {
          const result = await heldWrite(request)
          if ("rows" in result) throw new Error("A single-model write cannot return a list")
          return result
        },
        "provider_models.recheck": heldWrite,
        "provider_models.deselect_all": heldWrite,
        "provider_free_routes.set": heldWrite,
        "provider_models.set_auto_enable": async request => {
          const { profileId, target, eligibilityRevision } = await heldWrite(request)
          return { profileId, target, eligibilityRevision, autoEnableNewModels: request.enabled }
        },
      },
    })
    const client = fakeClient({
      state,
      sheetFocus: () => focus,
      connection,
      report(_severity, message) { reports.push(message) },
      actions: fakeClientActions(actionOwner((message) => reports.push(message)), fakeRuntimeSession(), connection),
    })
    Reflect.set(globalThis, "__flywheelStabilityTestClient", client)
    insert(root, <div ref={keepRowFocus}><ProviderModelsSheet /></div>)
    return {
      dispose() { disposeRoot(); Reflect.deleteProperty(globalThis, "__flywheelStabilityTestClient") },
      ready: tick,
      text: () => textContent(root),
      queryCount: () => queryCount,
      resolve: (modelId?: string, checked?: boolean, autoEnableNewModels?: boolean) => queries.shift()?.resolve(modelId, checked, autoEnableNewModels),
      resolveRows: (rows: readonly ProviderModelRow[], audit?: ProviderModelView["audit"]) => queries.shift()?.resolveRows(rows, audit),
      rowNamed: (modelId: string) => nodes(root).find((node) => node.tag === "button" && textContent(node).includes(modelId)),
      working: (label: string) => nodes(root).find((node) => node.tag === "button" && textContent(node).includes(label))?.properties["aria-busy"] === true,
      press: (label: string) => {
        const click = nodes(root).find((node) => node.tag === "button" && textContent(node) === label)?.properties.onClick
        if (typeof click !== "function") return false
        click()
        return true
      },
      row: () => nodes(root).find((node) => node.tag === "button" && textContent(node).includes("model-")),
      body: () => nodes(root).find((node) => typeof node.properties.class === "string" && node.properties.class.split(" ").includes("sheet-body")),
      refreshes: () => refreshes,
      reject: (message: string) => queries.shift()?.reject(new Error(message)),
      reports: () => reports,
      dispatchCount: () => dispatchCount,
      mutations: () => mutations,
      settleDispatch: (reply?: string | ProviderModelView) => dispatches.shift()?.(reply),
      publishAuth,
      filter(value: string) {
        const input = nodes(root).find(node => node.tag === "input")?.properties.onInput
        if (typeof input !== "function") throw new TypeError("Missing model filter")
        input({ currentTarget: { value } })
      },
      switchNamed: (label: string) => nodes(root).find(node => node.properties["aria-label"] === label),
      toggle(label: string) {
        const click = nodes(root).find(node => node.properties["aria-label"] === label)?.properties.onClick
        if (typeof click !== "function") throw new TypeError(`Missing ${label}`)
        click()
      },
      equivalent: async () => { setState((current) => ({ ...current })); await tick() },
      authRevision: async (eligibility = true) => {
        publishAuth({
          auth: { ...authStatus.auth, eligibilityRevision: (authStatus.auth.eligibilityRevision ?? 0) + Number(eligibility) },
          snapshotPosition: authStatus.snapshotPosition + 1,
        })
        await tick()
      },
      switchTarget: async () => {
        publishAuth({ snapshotPosition: authStatus.snapshotPosition + 1, auth: authFor("anthropic") })
        await tick()
      },
      mutate: () => {
        const button = nodes(root).find((node) => node.tag === "button" && textContent(node).includes("model-"))
        const click = button?.properties.onClick
        if (typeof click !== "function") return false
        click()
        return true
      },
    }
  })
}

export function mountQuestionOwnership() {
  return createRoot((disposeRoot) => {
    const root = createElement("root")
    const [block, setBlock] = createSignal({
      kind: "question" as const,
      toolUseId: "question-a",
      timestamp: 1,
      questions: [{ question: "Name?", header: "Name", multiSelect: false, choices: [{ kind: "freeform" as const, label: "Other" }] }],
    })
    Reflect.set(globalThis, "__flywheelStabilityTestClient", fakeClient({ actions: fakeClientActions({ answer() {}, cancelQuestion() {} }) }))
    insert(root, createComponent(QuestionPanel, { block, interactions: createQuestionInteractions(), sessionId: () => "chat" }))
    const input = () => nodes(root).find((node) => node.tag === "textarea")
    const answer = () => nodes(root).find((node) => node.tag === "button" && textContent(node) === "Answer")
    return {
      dispose() { disposeRoot(); Reflect.deleteProperty(globalThis, "__flywheelStabilityTestClient") },
      type(value: string) {
        const other = nodes(root).find((node) => node.tag === "button" && textContent(node).includes("Other"))
        const open = other?.properties.onClick
        if (typeof open === "function") open()
        const field = input()
        const handler = field?.properties.onInput
        if (!field || typeof handler !== "function") throw new Error("Question input is unavailable")
        handler({ currentTarget: Object.assign(field, { value }) })
      },
      answerDisabled: () => answer()?.properties.disabled,
      replace: async (toolUseId: string) => { setBlock((current) => ({ ...current, toolUseId })); await tick() },
      refresh: async () => { setBlock((current) => ({ ...current })); await tick() },
    }
  })
}

export function mountWorkflowIdentity(inline = false) {
  return createRoot((disposeRoot) => {
    const root = createElement("root")
    const attempt = { id: "one", sessionId: "worker", definitionId: "agent", briefId: "x", name: "One", status: "running" as const }
    const [view, setView] = createSignal<LoadedWorkflowView>({ attempts: [attempt, ...["leaf", "leaf-2"].map(id => ({ ...attempt, id, sessionId: id, definitionId: "survey", briefId: "survey" }))], attemptsStatus: "loaded", state: "running", tree: { nodes: [
      { id: "one:phase", kind: "phase", form: "single", phaseId: "agent", section: "find", label: "One", parentId: null, disposition: "running" },
      { id: "one", kind: "agent", definitionId: "agent", label: "One", parentId: "one:phase", disposition: "running", attempts: 1, currentAttemptId: "one" },
      { id: "map:phase:1", kind: "phase", form: "list", phaseId: "survey", section: "find", label: "Survey", parentId: null, disposition: "running", list: { id: "map", expanded: true }, join: { reducer: "collect@1", state: "pending", slots: 2, completed: 0, failed: 0, pending: 2, missing: 0 } },
      { id: "leaf", currentAttemptId: "leaf", kind: "agent", definitionId: "survey", label: "Survey", parentId: "map:phase:1", disposition: "running", attempts: 1, item: { nodeId: "branch", key: "target", label: "Target", ordinal: 1, text: "target" } },
      { id: "leaf-2", currentAttemptId: "leaf-2", kind: "agent", definitionId: "survey", label: "Survey", parentId: "map:phase:1", disposition: "running", attempts: 1, item: { nodeId: "branch-2", key: "other", label: "Other", ordinal: 2, text: "other" } },
    ], currentAgentNodeId: "one" } })
    const outline = () => workflowOutline(view())
    let reading: RoleAssignmentView = { assignments: { chat: { model: "wrong-chat", effort: "low" } }, serving: { slot: { kind: "role", roleId: "brief.x.at.agent" }, selection: { model: "worker-model", effort: "high" } } }
    const roleListeners = new Set<(view: RoleAssignmentView | undefined) => void>()
    const [mixed, setMixed] = createSignal(false)
    /** The readings that a session's roles wait for. */
    const unread = new Map<string, Set<(view: RoleAssignmentView | undefined) => void>>()
    const actions: unknown[] = []
    insert(root, createComponent(WorkflowCard, {
      get card() { return workflowCard(outline(), { settled: false, size: inline ? "inline" : "full" }) },
      status: "active",
      get live() { return ["leaf", "leaf-2"].map(id => ({ attemptId: id, sessionId: id, duration: 0, revision: 1, ...(id === "leaf" || !mixed() ? { environmentLabel: "cloud" } : {}) })) },
      now: () => 0,
      get sessions() { return new Map(outline().phases.flatMap(phase => phase.agents.flatMap(agent => agent.sessionId === undefined ? [] : [[agent.agentNodeId, agent.sessionId] as const]))) },
      roles: {
        get: id => unread.has(id) ? undefined : reading,
        subscribe: (id, listener) => { const waiting = unread.get(id); if (waiting) { waiting.add(listener); return () => { waiting.delete(listener) } } if (id !== "leaf-2") roleListeners.add(listener); listener(reading); return () => { roleListeners.delete(listener) } },
      },
      get full() { return inline ? undefined : { outline: outline(), chosen: () => undefined, onSelect() {} } },
      onAction(action) { actions.push(action) },
      pendingModel: () => ({ kind: "ready", value: "pending-model low" }),
    }))
    const row = () => nodes(root).find((node) => String(node.properties.class).startsWith("workflow-card-phase state-running") && textContent(node).includes("survey"))
    return {
      dispose: disposeRoot,
      text: () => textContent(root),
      headings: () => nodes(root).filter(node => node.properties.class === "workflow-card-section"),
      modelNodes: () => nodes(root).filter(node => node.properties.class === "workflow-card-model"),
      mixPlacement: () => setMixed(true),
      changeModel: () => {
        reading = { ...reading, serving: { ...reading.serving!, selection: { model: "worker-model", effort: "medium" } } }
        for (const listener of roleListeners) listener(reading)
      },
      actions: () => actions,
      row,
      cells: () => nodes(root).filter((node) => String(node.properties.class).startsWith("workflow-card-agent ")),
      refresh: async () => { setView((current) => structuredClone(current)); await tick() },
      completeCell: async () => {
        setView((current) => ({ ...current, tree: { ...current.tree, nodes: current.tree.nodes.map((node) => node.id === "leaf" ? { ...node, disposition: "completed" } : node) } }))
        await tick()
      },
      /** Puts the first listed agent at an attempt that waits, or that runs in a session whose roles no one read yet. */
      attempt: async (sessionId?: string) => {
        if (sessionId !== undefined) unread.set(sessionId, new Set())
        const { sessionId: _last, ...base } = attempt
        const next = { ...base, id: "leaf", definitionId: "survey", briefId: "survey", ...(sessionId === undefined ? { status: "pending" as const } : { sessionId }) }
        setView((current) => ({ ...current, attempts: current.attempts.map((entry) => entry.id === "leaf" ? next : entry),
          tree: { ...current.tree, nodes: current.tree.nodes.map((node) => node.id === "leaf" ? { ...node, disposition: sessionId === undefined ? "pending" : "running" } : node) } }))
        await tick()
      },
      answerRoles: async (sessionId: string) => {
        const waiting = unread.get(sessionId)
        unread.delete(sessionId)
        for (const listener of waiting ?? []) listener(reading)
        await tick()
      },
      attention: async (id: string) => {
        setView((current) => ({ ...current, tree: { ...current.tree, nodes: current.tree.nodes.map((node) => node.kind === "agent" && node.parentId === "map:phase:1" ? { ...node, disposition: node.id === id ? "failed" : "running" } : node) } }))
        await tick()
      },
    }
  })
}

/** `moduleId` names the module whose count shows beside the search. */
export function mountCountIdentity(moduleId: ModuleId) {
  return createRoot((dispose) => {
    const root = createElement("root")
    const [state, setState] = createSignal(fakeViewState())
    const [count, setCount] = createSignal(3)
    const opened: string[] = []
    Reflect.set(globalThis, "__flywheelStabilityTestClient", fakeClient({
      state, openSurface: (id) => { opened.push(id) },
      modules: [{ id: moduleId, count: () => ({ id: "bench", label: "Benches", count: count(), action: { kind: "surface", id: "bench-board" } }) }],
    }))
    insert(root, createComponent(ModuleCounts, {}))
    return {
      dispose, opened,
      row: () => nodes(root).find((node) => node.tag === "button"),
      /** One client publish, as a fresh state, that shows `next` benches. */
      refresh: async (next = count()) => {
        batch(() => { setCount(next); setState((current) => ({ ...current })) })
        await tick()
      },
    }
  })
}

/** `modules` names the enabled modules and the views each publishes; the
 *  test names them, since module ids belong to their own homes. */
export function mountModuleSheetIdentity(sheet: "settings" | "status", modules: { readonly ids: readonly ModuleId[]; readonly views: Partial<ModuleDomainViews> }, host?: Pick<ClientContextValue, "host" | "modules">) {
  return createRoot((dispose) => {
    const root = createElement("root")
    let settings = mixedPanelSettings()
    settings = { ...settings, moduleIds: [...new Set([...settings.moduleIds, ...modules.ids])] }
    const idle = fakeViewState()
    const [state, setState] = createSignal<ClientViewState>({ ...idle, projectRoot: "/work/tidewater", settings, panelSettings: currentHeld(settings), modules: { ...idle.modules, ...modules.views }, health: { kind: "healthy" }, desktopPermission: "unsupported", authStatus: currentHeld({ snapshotPosition: 1, auth: authFor("openai") }), update: { revision: 1, autoInstall: { persisted: true, forcedOff: false, effective: true }, status: { kind: "idle" } } })
    const publishSettings = (next: PanelSettings) => {
      settings = next
      setState((current) => ({ ...current, settings, panelSettings: currentHeld(settings) }))
    }
    const writes: InlineSettingAction[] = []
    const sheets: string[] = []
    const surfaces: string[] = []
    Reflect.set(globalThis, "__flywheelStabilityTestClient", fakeClient({
      ...host,
      openSurface: (id) => { surfaces.push(id) },
      openSheet: (name) => { sheets.push(name) },
      state, actions: fakeClientActions({ applySetting: async (action) => { writes.push(action); return { kind: "applied" } } }),
    }))
    withPointer("fine", () => insert(root, createComponent(sheet === "settings" ? SettingsSheet : StatusSheet, {})))
    const row = (label: string) => nodes(root).find((node) => node.tag === "button" && textContent(node).startsWith(label))
    const input = () => nodes(root).find((node) => node.tag === "input" && node.properties["aria-label"] === "Steps")
    return {
      dispose, row, input, sheets, surfaces,
      publishAuth: (auth: RuntimeAuthView) => setState(current => ({ ...current, authStatus: currentHeld({ snapshotPosition: (shownOf(current.authStatus)?.snapshotPosition ?? 0) + 1, auth }) })),
      toggle: (label: string) => nodes(root).find(node => node.properties.role === "switch" && String(node.properties["aria-label"]).startsWith(label)),
      search(value: string) {
        const change = nodes(root).find(node => node.properties["aria-label"] === "Search settings")?.properties.onInput
        if (typeof change !== "function") throw new TypeError("Missing Settings search")
        change({ currentTarget: { value } })
      },
      publishTranscript: () => setState((current) => ({ ...current, blocks: [...current.blocks], modules: { ...current.modules } })),
      publishProblems: (problems: PanelSettings["problems"]) => publishSettings({ ...settings, problems }),
      publishModel: (seatModel: string) => setState((current) => ({ ...current, seat: currentHeld<PanelSeat>({ seatSlot: { kind: "role", roleId: "chat" }, seatModel }) })),
      heading: (title: string) => nodes(root).find((node) => String(node.properties.class).includes("sheet-section") && textContent(node).includes(title)),
      open(label: string) {
        const click = row(label)?.properties.onClick
        if (typeof click !== "function") throw new TypeError(`Missing link: ${label}`)
        click()
      },
      disable(id: ModuleId) {
        const moduleIds = settings.moduleIds.filter((candidate) => candidate !== id)
        const available = settings.capabilities.modules.map((module) => module.id === id ? { ...module, effective: false } : module)
        publishSettings({ ...settings, moduleIds, capabilities: { ...settings.capabilities, moduleIds, capabilities: moduleIds, modules: available } })
      },
      outline() {
        const outline: string[][] = []
        for (const node of nodes(root)) {
          if (node.properties.class === "sheet-section") outline.push([textContent(node)])
          if (node.properties.class === "sheet-row-label") outline.at(-1)?.push(textContent(node))
        }
        return outline
      },
      text: () => textContent(root),
      /** Every row's name, in the order the sheet shows them. */
      rowLabels: () => nodes(root).flatMap((node) => String(node.properties.class ?? "").split(" ").includes("sheet-row-label") ? [textContent(node)] : []),
      /** Every row's name with the scope mark beside it, if any. */
      rowMarks: () => new Map(nodes(root).filter((node) => node.properties.class === "sheet-row-name").map((name) => {
        const part = (className: string) => nodes(name).find((node) => String(node.properties.class ?? "").split(" ").includes(className))
        const mark = part("sheet-row-mark")
        return [textContent(part("sheet-row-label") ?? name), mark === undefined ? undefined : textContent(mark)] as const
      })),
      writes: () => writes,
      providerInput: () => nodes(root).find(node => node.tag === "input" && node.properties["aria-label"] === "Copilot limit"),
      providerField: () => nodes(root).find(node => String(node.properties["aria-label"]).startsWith("Copilot limit:")),
      editProvider: () => {
        const field = nodes(root).find(node => String(node.properties["aria-label"]).startsWith("Copilot limit:"))
        const click = field?.properties.onClick
        if (typeof click === "function") click()
      },
      providerValue: (value: number, profileId = "default") => publishSettings({ ...settings, profileId, providerSettings: settings.providerSettings.map(setting => ({ ...setting, value })) }),
      /** A rename of the active profile, which keeps its id. */
      renameProfile: async (displayName: string) => {
        publishSettings({ ...settings, profile: { ...settings.profile, displayName } })
        await tick()
      },
      group: () => nodes(root).find((node) => node.properties.class === "sheet-section" && textContent(node) === "Tools & permissions"),
      ready: tick,
      edit: async () => {
        const button = nodes(root).find((node) => String(node.properties["aria-label"]).startsWith("Steps:"))
        const click = button?.properties.onClick
        if (typeof click !== "function") throw new TypeError("Missing Steps field")
        click()
        const change = input()?.properties.onInput
        if (typeof change !== "function") throw new TypeError("Missing Steps input")
        change({ currentTarget: { value: "1, 3, " } })
        await tick()
      },
      /** A publish of equal data as fresh objects; the state's methods stay, since a clone cannot copy them. */
      refresh: async () => {
        settings = structuredClone(settings)
        setState((current) => ({ ...current, settings, modules: structuredClone(current.modules), sessions: structuredClone(current.sessions), health: structuredClone(current.health) }))
        await tick()
      },
      changeValue: async () => {
        publishSettings({ ...settings, moduleSettings: settings.moduleSettings.map((setting) => setting.control === "config-number-list" ? { ...setting, value: [2, 4] } : setting) })
        await tick()
      },
      cancelEdit: () => {
        const handler = input()?.properties.onKeyDown
        if (typeof handler !== "function") throw new TypeError("Missing Steps input")
        handler({ key: "Escape", preventDefault() {}, stopPropagation() {} })
      },
      field: () => nodes(root).find((node) => String(node.properties["aria-label"]).startsWith("Steps:")),
    }
  })
}

/** One workflow agent's view over a client whose state republishes as a
 *  fresh object, as each runtime publish does, with a transcript of one
 *  block. `queries` counts the reads of the agent's transcript, and
 *  `refreshes` the delayed rereads waiting on the captured timers. */
export function mountWorkflowAgent() {
  return createRoot((disposeRoot) => {
    const root = createElement("root")
    const [state, setState] = createSignal(fakeViewState({ sessionId: "workflow", interruptible: false, windowCurrent: true }))
    const [live, setLive] = createSignal<readonly WorkflowAgentLive[]>([])
    const [model, setModel] = createSignal<WorkflowAgentModel>({ agentNodeId: "leaf", follow: true, attemptId: "attempt", kind: "list", phaseId: "map", next: "Next agent 1/1", state: "running", stateText: "running", emptyText: "No output yet", label: "alpha", definitionId: "work", name: "Agent", running: true, current: true, history: [] })
    let queries = 0
    const connection = fakeRuntimeConnection({ onQuery: () => { queries += 1 } })
    const actions = fakeClientActions({ working: () => false, canOpenFiles: false, openFile() {}, interrupt() {}, resume() {}, selectSession() {} }, fakeRuntimeSession(), connection)
    Reflect.set(globalThis, "__flywheelStabilityTestClient", fakeClient({ state, connection, actions }))
    const host = fakeWebModuleHost({ state, connection, actions })
    // The clocks are captured only once the fakes exist, so `refreshes` and
    // `clocks` count what the mounted header alone schedules.
    const originalMutationObserver = Object.getOwnPropertyDescriptor(globalThis, "MutationObserver")
    Object.defineProperty(globalThis, "MutationObserver", { configurable: true, writable: true, value: class { observe() {} disconnect() {} } })
    const originalSetTimeout = globalThis.setTimeout
    const originalClearTimeout = globalThis.clearTimeout
    const timers = new Map<number, () => void>()
    let nextTimer = 0
    Object.defineProperty(globalThis, "setTimeout", { configurable: true, writable: true, value: (run: () => void) => {
      nextTimer += 1
      timers.set(nextTimer, run)
      return nextTimer
    } })
    Object.defineProperty(globalThis, "clearTimeout", { configurable: true, writable: true, value: (timer: number) => { timers.delete(timer) } })
    const originalSetInterval = globalThis.setInterval
    let clocks = 0
    Object.defineProperty(globalThis, "setInterval", { configurable: true, writable: true, value: () => {
      clocks += 1
      return clocks
    } })
    insert(root, createComponent(AgentHeader, {
      agent: createWorkflowAgentDescription({
        host, place: () => ({ kind: "agent", workflowId: "workflow", chatSessionId: "chat", target: { agentNodeId: "leaf", follow: true }, origin: "card" }), model,
        reading: () => ({ detail: undefined, plan: currentHeld({ attemptsStatus: "loaded", name: "Map Run", attempts: [], tree: { nodes: [] } }), live: live() }),
      }),
      back() {}, move() {}, history() {},
    }))
    return {
      dispose() {
        disposeRoot()
        if (originalMutationObserver) Object.defineProperty(globalThis, "MutationObserver", originalMutationObserver)
        else Reflect.deleteProperty(globalThis, "MutationObserver")
        Object.defineProperty(globalThis, "setTimeout", { configurable: true, writable: true, value: originalSetTimeout })
        Object.defineProperty(globalThis, "clearTimeout", { configurable: true, writable: true, value: originalClearTimeout })
        Object.defineProperty(globalThis, "setInterval", { configurable: true, writable: true, value: originalSetInterval })
      },
      queries: () => queries,
      refreshes: () => timers.size,
      /** How many times the running agent's clock started. */
      clocks: () => clocks,
      text: () => textContent(root),
      ready: tick,
      /** A publish that changes nothing the agent view shows. */
      publish: async () => {
        setState((current) => ({ ...current }))
        setModel((current) => ({ ...current }))
        await tick()
      },
      /** A publish whose live state moves the agent's revision, as each action of an agent does. */
      step: async () => {
        batch(() => { setLive([{ attemptId: "attempt", sessionId: "member", operations: 1, duration: 0, revision: 1 }]); setState((current) => ({ ...current })) })
        await tick()
      },
      runRefreshes: async () => {
        const due = [...timers.values()]
        timers.clear()
        for (const run of due) run()
        await tick()
      },
    }
  })
}

export function mountPersistentPane() {
  return createRoot((disposeRoot) => {
    const root = createElement("root")
    const [active, setActive] = createSignal(false)
    let mounts = 0
    const Resident = () => {
      mounts += 1
      const [count, setCount] = createSignal(0)
      return <button class="resident-state" onClick={() => setCount((value) => value + 1)}>draft-{count()}</button>
    }
    insert(root, createComponent(PersistentPane, {
      get active() { return active() },
      get children() { return createComponent(Resident, {}) },
      takeover: <div class="test-takeover" />,
    }))
    const resident = () => nodes(root).find((node) => node.properties.class === "resident-state")
    const container = () => nodes(root).find((node) => node.properties.class === "pane-resident")
    return {
      dispose: disposeRoot,
      mounts: () => mounts,
      resident,
      text: () => textContent(root),
      inert: () => container()?.properties.inert === true,
      activate: async () => { setActive(true); await tick() },
      takeOver: async () => { setActive(false); await tick() },
      edit() {
        const click = resident()?.properties.onClick
        if (typeof click !== "function") throw new TypeError("Resident control is unavailable")
        click()
      },
    }
  })
}

export function mountNoticeIdentity() {
  return createRoot((disposeRoot) => {
    const root = createElement("root")
    const notice = { scope: "provider", severity: "warning", title: "Provider", message: "Reconnect" }
    const [notices, setNotices] = createSignal([notice])
    insert(root, createComponent(SessionNotices, {
      get notices() { return notices() },
      hasHostCommand: () => false,
      runHostCommand() {},
      dismiss() {},
      dismissing: () => false,
    }))
    const row = () => nodes(root).find((node) => node.properties.class === "notice severity-warning")
    return {
      dispose: disposeRoot,
      row,
      refresh: async () => { setNotices((current) => current.map((entry) => ({ ...entry }))); await tick() },
    }
  })
}
