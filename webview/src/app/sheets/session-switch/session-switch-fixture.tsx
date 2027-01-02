import { createRoot, createSignal, Show, type Component, type JSX } from "solid-js"

import type { EffortOptionRow, ModelOptionRow } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import type { AuthProviderStatus, RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { ProviderModelView } from "../../../../../src/protocol/auth/provider-model-preference-protocol-types.js"
import type { FrontendEvent, FrontendMutation, RuntimeQuery, SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { answersOf } from "../../../../../tests/helpers/scoped-answers.js"
import { fakeLanes } from "../../../../../tests/helpers/fake-lanes.js"
import { configView, detailView, modulesView, tailWindow, workflowDetail } from "../../../../../tests/helpers/runtime-views.js"
import { usageAccounts, usageModel, usageOpenResult, usageSpend } from "../../../../../tests/unit/tui/usage-fixtures.js"
import { mixedPanelSettings } from "../../../../test-support/mixed-panel-settings.js"
import { createClientActions } from "../../../client/actions.js"
import { createWorkspace } from "../../../client/session/client-workspace.js"
import { createViewProjection } from "../../../client/session/view-state.js"
import { createElement, insert, nodes, resizeElements, textContent, withPointer, type FixtureEvent } from "../../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { authView, provider } from "../../../test-support/session-connection-fixture.js"
import { ClientContext, type ClientContextValue, type WebSheetFocus } from "../../client-context.js"
import { fakeClient } from "../../client-context-fixture.js"
import { createCommandPanel } from "../../composer/menus/command-panel.js"
import { HeaderReadings } from "../../toolbar/readings/header-readings.js"
import { createMentionPanel } from "../../composer/menus/mention-panel.js"
import { WEB_MODULES } from "../../../modules.js"
import type { WebModule } from "../../../web-module.js"
import { FindBar } from "../../transcript/reading/find-bar.js"
import { ModelSheet } from "../models/model-sheet.js"
import { ModelsSheet } from "../models/models-sheet.js"
import { ProfilesSheet } from "../providers/profiles-sheet.js"
import { ProviderModelsSheet } from "../providers/provider-models-sheet.js"
import { ProvidersSheet } from "../providers/providers-sheet.js"
import { CapabilitiesSheet } from "../settings/capabilities-sheet.js"
import { openHeaderEditor } from "../settings/header-editor.js"
import { openBuiltInInstructions } from "../settings/instructions/built-in-instructions.js"
import { SettingsSheet } from "../settings/settings-sheet.js"
import { BackgroundSheet } from "../workspace/background-sheet.js"
import { StatusSheet } from "../workspace/status-sheet.js"

const CHAT = { kind: "role", roleId: "chat" } as const
const PROFILES = [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }] as const

/** A provider with one account, whose card holds a name field and sign-in actions. */
const SUBSCRIPTION: AuthProviderStatus = {
  ...provider({ providerId: "chatgpt", kind: "subscription", displayName: "ChatGPT", source: "oauth", loginMethod: "browser-auth" }),
  accounts: [{ instanceId: "one", accountCorrelationId: "opaque-one", identity: "one", displayLabel: "Account one", expired: false, source: "oauth" }],
}

/** The sheets that modules register, by the id of their surface. */
const MODULE_SHEETS = new Map(WEB_MODULES.flatMap((module: WebModule) => module.surfaces ?? []).flatMap((surface) => "sheet" in surface ? [[surface.id, surface.sheet] as const] :
  "workspace" in surface ? [[surface.id, () => <surface.workspace place={{ docked: true, covered: false, onClose() {}, onBack: undefined }} />] as const] : []))

/** Draws a surface that its module does not register. `followRun` hands over the detail of the workflow `run`, and again
 *  after each `publishRun`. */
type DrawSurface = (client: ClientContextValue, followRun: (listener: (detail: ReturnType<typeof workflowDetail>) => void) => void) => JSX.Element

type KernelSurface =
  | "header" | "settings" | "capabilities" | "commands" | "providers" | "provider-models" | "profiles" | "models" | "model"
  | "instructions" | "status" | "background" | "mention" | "find"

export type Surface = KernelSurface | { readonly moduleSheet: string } | DrawSurface

const catalogRow = (id: string): SessionCatalogRow => ({
  id, kind: "chat", title: `Chat ${id}`, lifecycleState: "active", activity: "idle", inputMode: { kind: "chat" },
  createdAt: "2026-01-01T00:00:00.000Z", lastUpdated: "2026-01-01T00:00:00.000Z", notices: [], executionCwd: "/w", totalsLoading: true,
})

/** One settings surface over the page's real session store. The runtime serves three chats: `a` and `b` use the Default
 *  profile, and `work` uses the Work profile. Its answers to the queries in `hold` wait for `answer` or `fail`. A
 *  `closed` surface mounts on `open`. */
export function mountSessionSwitch(surface: Surface, options: { readonly focus?: WebSheetFocus; readonly providers?: readonly AuthProviderStatus[]; readonly hold?: readonly RuntimeQuery["type"][]; readonly closed?: boolean } = {}) {
  return createRoot((disposeRoot) => {
    const held = new Set<RuntimeQuery["type"]>(options.hold)
    let parked: { readonly type: RuntimeQuery["type"]; readonly run: () => void; readonly fail: () => void }[] = []
    const later = <T,>(type: RuntimeQuery["type"], value: () => T): T | Promise<T> => held.has(type)
      ? new Promise<T>((resolve, reject) => { parked.push({ type, run: () => resolve(value()), fail: () => reject(new Error("offline")) }) })
      : value()
    /** The chat whose profile the workflow run uses. */
    let runOf = "a"
    const writes: FrontendMutation[] = []
    const queries: RuntimeQuery[] = []
    const listeners = new Set<(event: FrontendEvent) => void>()
    const auth = (profile: (typeof PROFILES)[number]): RuntimeAuthView => {
      const base = authView(options.providers ?? [provider()])
      return { ...base, eligibilityRevision: 1, profile: { ...profile, source: "default", availableProfiles: PROFILES } }
    }
    const profileOf = (sessionId: string | undefined) => PROFILES[sessionId === "work" ? 1 : 0]
    const option = (model: string): ModelOptionRow => ({ slot: CHAT, model, label: model, tier: "mid", selectable: true, current: model === "model-one", efforts: ["medium", "high"], effort: "medium", providers: [] })
    const catalog = (request: Extract<RuntimeQuery, { readonly type: "provider_models.query" }>): ProviderModelView => ({
      profileId: request.profileId, target: request.target, eligibilityRevision: 1, providerDisplayName: request.target.providerId, autoEnableNewModels: true,
      catalog: { kind: "available", provenance: "static", liveOutcome: "valid" },
      rows: ["Alpha", "Beta", ...(request.profileId === "work" ? ["Gamma"] : [])].map((modelId) => ({ modelId, checked: true, optInAvailable: true, configured: true })),
    })
    const lanes = fakeLanes()
    const connection = fakeRuntimeConnection({
      onDispatch: (mutation) => { writes.push(mutation) },
      onQuery: (query) => { queries.push(query) },
      queries: {
        snapshot: () => ({ rows: ["a", "b", "work"].map(catalogRow), activeRuntimeCount: 0, errors: [], snapshotPosition: 0, projectRoot: "/w", projectShell: "Bash", runtimeVersion: "t", runtimeBuildId: null, chatDefault: { kind: "pending" }, executor: { kind: "serving" }, service: { kind: "serving" } }),
        sessionDetailSnapshot: ({ sessionIds }) => ({ snapshotPosition: 0, views: sessionIds.map((sessionId) => ({ sessionId, view: detailView(catalogRow(sessionId), "c") })) }),
        authStatusSnapshot: ({ scope }) => {
          const answer = () => ({ snapshotPosition: 0, auth: auth(profileOf(scope.kind === "session" ? scope.sessionId : undefined)) })
          return scope.kind === "session" ? later("authStatusSnapshot", answer) : answer()
        },
        roleSnapshot: ({ sessionIds }) => ({ snapshotPosition: 0, views: sessionIds.map((sessionId) => ({ sessionId, view: { assignments: {}, serving: { slot: CHAT, selection: { model: "model-one", effort: "high" as const } } } })) }),
        effortOptions: ({ model }) => later("effortOptions", () => (["medium", "high"] as const).map((effort): EffortOptionRow => ({ slot: CHAT, effort, label: `${effort === "high" ? "High" : "Medium"} ${model}`, current: effort === "high", selectable: true }))),
        modelRoles: () => ({ roles: [{ id: "chat", label: "Main agent", description: "Role description", group: "core", order: 0 }] }),
        modelAssignments: ({ scope }) => {
          const id = scope.kind === "session" ? scope.sessionId : scope.kind === "workflow" ? runOf : "defaults"
          return later("modelAssignments", () => [{ slot: CHAT, label: "Main agent", model: `model-of-${id}`, effort: "high" as const, modelSource: "explicit" as const, matchesInheritedPair: false, configured: { kind: "value" as const, value: { model: `saved-${id}`, effort: null } } }])
        },
        modelOptions: () => later("modelOptions", () => [option("model-one"), option("model-two")]),
        moduleSnapshot: () => ({ snapshotPosition: 0, capabilities: { ...modulesView(), ...mixedPanelSettings().capabilities } }),
        configSnapshot: () => later("configSnapshot", () => ({ snapshotPosition: 0, config: configView({ header: ["context", "money-spent", "time"] }) })),
        serverSuggestion: () => ({ address: null }),
        "provider_models.query": (request) => later("provider_models.query", () => catalog(request)),
        reviewSnapshot: () => ({ snapshotPosition: 0, view: { revision: 0, checkpoint: null, comments: [] } }),
        reviewTotalsSnapshot: () => ({ snapshotPosition: 0, totals: null }),
        reviewFiles: ({ sessionId, scope = "all" }) => later("reviewFiles", () => ({ ok: true as const, value: {
          snapshot: sessionId, scope, checkpoint: null, warnings: [],
          repositories: [{ id: "repo", label: "Project", cut: false, folders: [], others: [], files: [
            { id: "one", version: "first", path: `file-of-${sessionId}.ts`, status: "modified" as const, additions: 1, deletions: 0, binary: false },
          ] }],
        } })),
        promptSections: ({ sessionId }) => later("promptSections", answersOf(sessionId).sections),
        sessionBackgroundWork: ({ sessionId }) => later("sessionBackgroundWork", () => ({ snapshotPosition: 0, rows: [answersOf(sessionId).background()] })),
        sessionDetail: ({ sessionId }) => ({ view: detailView(catalogRow(sessionId), "c") }),
        outputWindow: () => tailWindow([]),
        restartReadiness: () => ({ kind: "ready", serviceStart: "one" }),
        "usage.stats": ({ sessionId }) => later("usage.stats", answersOf(sessionId).stats),
        "context.request": ({ sessionId }) => later("context.request", answersOf(sessionId).context),
        "usage.accounts": () => usageAccounts,
        "usage.metadata": () => ({ kind: "usage.metadata", ...usageOpenResult.usage }),
        "usage.spend": ({ range = "Month" }) => later("usage.spend", () => ({ ...usageSpend, range, sources: usageSpend.sources.slice(0, 1).map((source) => ({ ...source, models: [usageModel(`spend-of-${range}`, 100, 1)] })) })),
        "workflow.modelRecords": () => ({ records: [{ phaseId: "plan", definitionId: "build", roleId: CHAT.roleId }] }),
        projectFiles: ({ request }) => later("projectFiles", () => ({ entries: ["one", "two"].map((name) => ({ path: `${name}-${request.query}.ts`, directory: false })), total: 2 })),
        transcriptSearch: ({ request }) => later("transcriptSearch", () => ({ total: 1, page: 1, pageSize: 20, hits: [{ sessionId: "a", entryId: "entry", role: "assistant", snippet: `match-of-${request.query}` }] })),
      },
      mutations: {
        "auth.catalog.refresh": () => ({ ok: true }),
        "auth.login": ({ providerId }) => ({ kind: "needs_key", providerId, displayName: "Anthropic" }),
        "auth.profile.rename": ({ id }) => ({ id }),
        "auth.profile.select": ({ id }) => ({ id }),
        "config.mutate": () => ({ kind: "committed", revision: 2 }),
        "model.save_effort": () => ({ label: "saved" }),
        "settings.set_module": () => ({ ok: true }),
        "review.cancel": () => ({ ok: true }),
        "usage.open": () => usageOpenResult,
      },
    }, { ...lanes.client, subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } } })
    const session = createWorkspace({ connection }).openView()
    const project = createViewProjection()
    const [state, setState] = createSignal(project(session))
    session.onChange(() => { setState(project(session)) })
    const reports: string[] = []
    const opened: unknown[] = []
    const [focus, setFocus] = createSignal(options.focus)
    const report = (_severity: string, message: string) => { reports.push(message) }
    const [local, setLocal] = createSignal<Component>()
    /** A module whose Status row says which chat it is of. */
    const reporter: WebModule = { id: mixedPanelSettings().moduleIds[0]!, status: { what: "the reporter", rows: async (runtime, id) => {
      const { sessionId } = await runtime.query({ type: "usage.stats", sessionId: id ?? "defaults" })
      return [{ id: "report", label: "Reporter", value: `status-of-${sessionId}`, action: { kind: "surface", id: "mcp.servers" } }]
    } } }
    const client = fakeClient({
      connection, state, report, sheetFocus: focus, modules: surface === "status" ? [reporter] : [],
      openSurface: (id) => { opened.push(id) },
      markBlock: (id) => { opened.push(id) },
      actions: createClientActions({ session, connection, capabilities: {}, report, captureSurfaceOpener: () => () => {} }),
      openSheet: (sheet, asked) => { opened.push({ sheet, focus: asked }) },
      confirm: async () => true,
      openLocalSheet: (component) => setLocal(() => component),
    })
    const [open, setOpen] = createSignal(options.closed !== true)
    const [query] = createSignal<string | undefined>("")
    const [mentioned, setMentioned] = createSignal("a")
    const picked: string[] = []
    const runDetail = (id: string) => workflowDetail({ workflowId: "run", workflowState: "running", auth: auth(profileOf(id)) })
    let publishRun = (_id: string) => {}
    // The hits tell the transcript pane how much of it they cover.
    if (surface === "find") Reflect.set(globalThis, "ResizeObserver", class { observe() {} disconnect() {} })
    const shown = (): JSX.Element => {
      if (typeof surface === "function") return surface(client, (listener) => { publishRun = (id) => { listener(runDetail(id)) }; publishRun("a") })
      if (typeof surface === "object") {
        const Sheet = MODULE_SHEETS.get(surface.moduleSheet)
        if (Sheet === undefined) throw new Error(`No module registers the sheet ${surface.moduleSheet}`)
        return <Sheet />
      }
      switch (surface) {
        case "header": openHeaderEditor(client); return <><HeaderReadings twoLines={createSignal(false)}>Chat</HeaderReadings><Show when={local()} keyed>{(Editor) => <Editor />}</Show></>
        case "settings": return <SettingsSheet />
        case "capabilities": return <CapabilitiesSheet />
        case "commands": return createCommandPanel({ client, query, close() {} }).view()
        case "providers": return <ProvidersSheet />
        case "provider-models": return <ProviderModelsSheet />
        case "profiles": return <ProfilesSheet />
        case "models": return <ModelsSheet />
        case "model": return <ModelSheet />
        case "instructions": openBuiltInInstructions(client); return <Show when={local()} keyed>{(Instructions) => <Instructions />}</Show>
        case "status": return <StatusSheet />
        case "background": return <BackgroundSheet />
        case "mention": return createMentionPanel({ client, token: () => ({ query: mentioned(), start: 0, end: mentioned().length + 1 }), pick: ({ path }) => { picked.push(path) } }).view()
        case "find": return <FindBar query="a" onClose={() => {}} />
      }
    }
    const root = createElement("root")
    root.properties.class = "pane-resident"
    withPointer("fine", () => insert(root, <ClientContext.Provider value={client}><Show when={open()}>{shown()}</Show></ClientContext.Provider>))
    const settle = async () => { for (let turn = 0; turn < 60; turn++) await Promise.resolve() }
    const release = (how: "run" | "fail", types: readonly RuntimeQuery["type"][]) => {
      for (const type of types) held.delete(type)
      const mine = parked.filter(({ type }) => types.includes(type))
      parked = parked.filter(({ type }) => !types.includes(type))
      for (const entry of mine) entry[how]()
    }
    const labelled = (label: string) => nodes(root).filter((node) => node.properties["aria-label"] === label)
    const call = async (node: ReturnType<typeof createElement> | undefined, handler: string, event: FixtureEvent = {}) => {
      const run = node?.properties[handler]
      if (typeof run !== "function") throw new TypeError(`Missing ${handler}`)
      run({ currentTarget: node, preventDefault() {}, stopPropagation() {}, ...event })
      await settle()
    }
    const button = (label: string) => nodes(root).find((node) => node.tag === "button" && textContent(node).trim().startsWith(label))
    return {
      settle, reports, opened, picked, fire: call, queries, setFocus,
      dispose() { disposeRoot(); session.workspace.dispose(); if (surface === "find") Reflect.deleteProperty(globalThis, "ResizeObserver") },
      /** A mouse drag of the header reading `label` to the first place, in the editor's list or in the header itself. */
      drag(place: "editor" | "header", label: string) {
        const list = nodes(root).find((node) => node.properties.class === (place === "editor" ? "header-rows" : "toolbar-reading-list"))
        const fit = nodes(root).find((node) => node.properties.class === "toolbar-fit")
        if (fit) fit.properties.rectWidth = 1000
        resizeElements()
        const entries = [...list?.children ?? []]
        for (const [index, entry] of entries.entries()) {
          const [start, end] = [index * 40, index * 40 + 40]
          entry.getBoundingClientRect = () => ({ top: start, bottom: end, height: 40, width: 40, left: start, right: end })
        }
        const hold = nodes(list ?? root).find((node) => String(node.properties["aria-label"]).startsWith(place === "editor" ? `Move ${label}` : label))
        const at = (position: number, buttons: number): FixtureEvent => ({ pointerId: 1, pointerType: "mouse", button: 0, buttons, clientX: position, clientY: position })
        return {
          down: async () => { await call(hold, "onPointerDown", at(1000, 1)); await call(list, "onPointerDown", at(1000, 1)) },
          move: () => call(list, "onPointerMove", at(0, 1)),
          up: () => call(list, "onPointerUp", at(0, 0)),
          /** Whether the list previews a drop. */
          runs: () => entries.some((entry) => new Map(Object.entries(entry.properties.style ?? {})).get("order") !== undefined),
        }
      },
      open: () => { withPointer("fine", () => setOpen(true)) },
      hold: (...types: readonly RuntimeQuery["type"][]) => { for (const type of types) held.add(type) },
      answer: async (...types: readonly RuntimeQuery["type"][]) => { release("run", types); await settle() },
      fail: async (...types: readonly RuntimeQuery["type"][]) => { release("fail", types); await settle() },
      /** The connection opens a new lane, on which the page reads again. */
      openLane: async () => { lanes.open(); await settle() },
      /** Answers only the oldest read of `type` that waits. The later ones wait on. */
      answerFirst: async (type: RuntimeQuery["type"]) => {
        const first = parked.find((entry) => entry.type === type)
        parked = parked.filter((entry) => entry !== first)
        first?.run()
        await settle()
      },
      /** Reads the agents and commands of the shown chat again. */
      rereadBackground: async () => { session.rereadBackground(); await settle() },
      /** The run of the workflow sheet moves to the profile of the chat `id`. */
      publishRun: async (id: string) => { runOf = id; publishRun(id); await settle() },
      mention: async (typed: string) => { setMentioned(typed); await settle() },
      select: async (id: string) => { void session.select(id); await settle() },
      text: () => textContent(root),
      nodes: () => nodes(root),
      /** The elements of `className`, which names one kind of row. */
      classed: (className: string) => nodes(root).filter((node) => String(node.properties.class ?? "").split(" ").includes(className)),
      labelled: (label: string) => labelled(label)[0],
      button,
      press: (label: string) => call(button(label), "onClick"),
      toggle: (label: string) => call(labelled(label)[0], "onClick"),
      submit: () => call(nodes(root).find((node) => node.tag === "form"), "onSubmit"),
      type: (label: string, value: string) => call(labelled(label).find((node) => node.tag === "input"), "onInput", { currentTarget: { value } }),
      key: (label: string, key: string) => call(labelled(label).find((node) => node.tag === "input"), "onKeyDown", { key }),
      blur: (label: string) => call(labelled(label).find((node) => node.tag === "input"), "onBlur"),
      /** Opens the in-place field `label`, whose button also states its value. */
      edit: (label: string) => call(nodes(root).find((node) => String(node.properties["aria-label"]).startsWith(`${label}:`)), "onClick"),
      writes: () => writes.filter(({ type }) => type !== "auth.catalog.refresh" && type !== "session.activate"),
    }
  })
}

export { SUBSCRIPTION }
