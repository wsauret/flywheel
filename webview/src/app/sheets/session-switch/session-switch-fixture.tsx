import { createRoot, createSignal, Show, type Component, type JSX } from "solid-js"

import type { EffortOptionRow, ModelOptionRow } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import type { AuthProviderStatus, RuntimeAuthView } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import type { ProviderModelView } from "../../../../../src/protocol/auth/provider-model-preference-protocol-types.js"
import type { FrontendEvent, FrontendMutation, RuntimeQuery, SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { fakeLanes } from "../../../../../tests/helpers/fake-lanes.js"
import { configView, detailView, modulesView } from "../../../../../tests/helpers/runtime-views.js"
import { mixedPanelSettings } from "../../../../test-support/mixed-panel-settings.js"
import { createClientActions } from "../../../client/actions.js"
import { createRuntimeSession } from "../../../client/session/session.js"
import { createViewProjection } from "../../../client/session/view-state.js"
import { createElement, insert, nodes, resizeElements, textContent, withPointer, type FixtureEvent } from "../../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { authView, provider } from "../../../test-support/session-connection-fixture.js"
import { ClientContext, type WebSheetFocus } from "../../client-context.js"
import { fakeClient } from "../../client-context-fixture.js"
import { createCommandPanel } from "../../composer/menus/command-panel.js"
import { HeaderReadings } from "../../toolbar/readings/header-readings.js"
import { ModelsSheet } from "../models/models-sheet.js"
import { ProfilesSheet } from "../providers/profiles-sheet.js"
import { ProviderModelsSheet } from "../providers/provider-models-sheet.js"
import { ProvidersSheet } from "../providers/providers-sheet.js"
import { CapabilitiesSheet } from "../settings/capabilities-sheet.js"
import { openHeaderEditor } from "../settings/header-editor.js"
import { SettingsSheet } from "../settings/settings-sheet.js"

const CHAT = { kind: "role", roleId: "chat" } as const
const PROFILES = [{ id: "default", displayName: "Default" }, { id: "work", displayName: "Work" }] as const

/** A provider with one account, whose card holds a name field and sign-in actions. */
const SUBSCRIPTION: AuthProviderStatus = {
  ...provider({ providerId: "chatgpt", kind: "subscription", displayName: "ChatGPT", source: "oauth", loginMethod: "browser-auth" }),
  accounts: [{ instanceId: "one", accountCorrelationId: "opaque-one", identity: "one", displayLabel: "Account one", expired: false, source: "oauth" }],
}

type Surface = "header" | "settings" | "capabilities" | "commands" | "providers" | "provider-models" | "profiles" | "models"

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
        modelAssignments: ({ scope }) => later("modelAssignments", () => {
          const id = scope.kind === "session" ? scope.sessionId : "defaults"
          return [{ slot: CHAT, label: "Main agent", model: `model-of-${id}`, effort: "high" as const, modelSource: "explicit" as const, matchesInheritedPair: false, configured: { kind: "value" as const, value: { model: `saved-${id}`, effort: null } } }]
        }),
        modelOptions: () => later("modelOptions", () => [option("model-one"), option("model-two")]),
        moduleSnapshot: () => ({ snapshotPosition: 0, capabilities: { ...modulesView(), ...mixedPanelSettings().capabilities } }),
        configSnapshot: () => later("configSnapshot", () => ({ snapshotPosition: 0, config: configView({ header: ["context", "money-spent", "time"] }) })),
        serverSuggestion: () => ({ address: null }),
        "provider_models.query": (request) => later("provider_models.query", () => catalog(request)),
      },
      mutations: {
        "auth.catalog.refresh": () => ({ ok: true }),
        "auth.login": ({ providerId }) => ({ kind: "needs_key", providerId, displayName: "Anthropic" }),
        "auth.profile.rename": ({ id }) => ({ id }),
        "auth.profile.select": ({ id }) => ({ id }),
        "config.mutate": () => ({ kind: "committed", revision: 2 }),
        "model.save_effort": () => ({ label: "saved" }),
        "settings.set_module": () => ({ ok: true }),
      },
    }, { ...lanes.client, subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } } })
    const session = createRuntimeSession({ connection })
    const project = createViewProjection()
    const [state, setState] = createSignal(project(session))
    session.onChange(() => { setState(project(session)) })
    const reports: string[] = []
    const opened: unknown[] = []
    const [focus, setFocus] = createSignal(options.focus)
    const report = (_severity: string, message: string) => { reports.push(message) }
    const [local, setLocal] = createSignal<Component>()
    const client = fakeClient({
      connection, state, report, sheetFocus: focus,
      actions: createClientActions({ session, connection, capabilities: {}, report, captureSurfaceOpener: () => () => {} }),
      openSheet: (sheet, asked) => { opened.push({ sheet, focus: asked }) },
      confirm: async () => true,
      openLocalSheet: (component) => setLocal(() => component),
    })
    const [open, setOpen] = createSignal(options.closed !== true)
    const [query] = createSignal<string | undefined>("")
    const shown = (): JSX.Element => {
      switch (surface) {
        case "header": openHeaderEditor(client); return <><HeaderReadings>Chat</HeaderReadings><Show when={local()} keyed>{(Editor) => <Editor />}</Show></>
        case "settings": return <SettingsSheet />
        case "capabilities": return <CapabilitiesSheet />
        case "commands": return createCommandPanel({ client, query, close() {} }).view()
        case "providers": return <ProvidersSheet />
        case "provider-models": return <ProviderModelsSheet />
        case "profiles": return <ProfilesSheet />
        case "models": return <ModelsSheet />
      }
    }
    const root = createElement("root")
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
      settle, reports, opened, fire: call, queries, setFocus,
      dispose() { disposeRoot(); session.dispose() },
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
