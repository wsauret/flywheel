import { createRoot, createSignal } from "solid-js"

import type { ModelOptionRow } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import type { RoleAssignmentView } from "../../../../../src/protocol/auth/role-protocol-types.js"
import { rolesCursor } from "../../../../../src/protocol/auth/role-protocol-types.js"
import type { FrontendEvent, FrontendMutation, SessionCatalogRow } from "../../../../../src/protocol/runtime/app-service-types.js"
import { fakeLanes } from "../../../../../tests/helpers/fake-lanes.js"
import { configView, detailView, modulesView } from "../../../../../tests/helpers/runtime-views.js"
import { createViewProjection } from "../../../client/session/view-state.js"
import { createWorkspace } from "../../../client/session/client-workspace.js"
import { createElement, insert, nodes, textContent } from "../../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection } from "../../../test-support/runtime-connection-fixture.js"
import { authView, CONNECTED_PROVIDER } from "../../../test-support/session-connection-fixture.js"
import { ClientContext } from "../../client-context.js"
import { fakeClient, fakeClientActions } from "../../client-context-fixture.js"
import { ModelButton } from "./model-button.js"
import { ModelSheet } from "./model-sheet.js"

const CHAT = { kind: "role", roleId: "chat" } as const
type Held = "auth" | "roles" | "options" | "efforts"

const catalogRow = (id: string): SessionCatalogRow => ({
  id, kind: "chat", title: `Chat ${id}`, lifecycleState: "active", activity: "idle", inputMode: { kind: "chat" },
  createdAt: "2026-01-01T00:00:00.000Z", lastUpdated: "2026-01-01T00:00:00.000Z", notices: [], executionCwd: "/w", totalsLoading: true,
})

/** The prompt's model button and the Effort sheet over the page's real session store. The runtime serves two chats, and
 *  its answers of the types in `hold` wait for `answer` or `fail`. */
export function mountSeatSwitch({ providers = true }: { readonly providers?: boolean } = {}) {
  return createRoot((disposeRoot) => {
    const held = new Set<Held>()
    let parked: { readonly type: Held; readonly run: () => void; readonly fail: () => void }[] = []
    const later = <T,>(type: Held, value: () => T): T | Promise<T> => held.has(type)
      ? new Promise<T>((resolve, reject) => { parked.push({ type, run: () => resolve(value()), fail: () => reject(new Error("offline")) }) })
      : value()
    const writes: FrontendMutation[] = []
    const listeners = new Set<(event: FrontendEvent) => void>()
    const models = new Map([["a", "model-one"], ["b", "model-one"]])
    const roles = (id: string): RoleAssignmentView => ({ assignments: {}, serving: { slot: CHAT, ...(providers ? { selection: { model: models.get(id) ?? "", effort: "high" as const } } : {}) } })
    const option = (model: string, current: boolean): ModelOptionRow => ({ slot: CHAT, model, label: model, tier: "mid", selectable: true, current, efforts: ["medium", "high"], effort: "medium", providers: [] })
    const lanes = fakeLanes()
    const connection = fakeRuntimeConnection({
      onDispatch: (mutation) => { writes.push(mutation) },
      queries: {
        snapshot: () => ({ rows: [catalogRow("a"), catalogRow("b")], activeRuntimeCount: 0, errors: [], snapshotPosition: 0, projectRoot: "/w", projectShell: "Bash", runtimeVersion: "t", runtimeBuildId: null, chatDefault: { kind: "pending" }, executor: { kind: "serving" }, service: { kind: "serving" } }),
        sessionDetailSnapshot: ({ sessionIds }) => ({ snapshotPosition: 0, views: sessionIds.map((sessionId) => ({ sessionId, view: detailView(catalogRow(sessionId), "c") })) }),
        authStatusSnapshot: () => later("auth", () => ({ snapshotPosition: 0, auth: { ...authView(providers ? [CONNECTED_PROVIDER] : []), eligibilityRevision: 1 } })),
        roleSnapshot: ({ sessionIds }) => later("roles", () => ({ snapshotPosition: 0, views: sessionIds.map((sessionId) => ({ sessionId, view: roles(sessionId) })) })),
        effortOptions: ({ model }) => later("efforts", () => (model === "plain" ? ["high"] as const : ["medium", "high"] as const).map((effort) => ({ slot: CHAT, effort, label: effort === "high" ? "High" : "Medium", current: effort === "high", selectable: true }))),
        modelAssignments: ({ scope }) => later("options", () => [{ slot: CHAT, label: "Main agent", model: "model-one", effort: "high" as const, modelSource: "explicit" as const, matchesInheritedPair: false, configured: { kind: "value" as const, value: { model: scope.kind === "session" ? `saved-${scope.sessionId}` : "saved", effort: null } } }]),
        modelOptions: () => later("options", () => [option("model-one", true), option("model-two", false)]),
        moduleSnapshot: () => ({ snapshotPosition: 0, capabilities: modulesView() }),
        configSnapshot: () => ({ snapshotPosition: 0, config: configView() }),
      },
      mutations: { "auth.catalog.refresh": () => ({ ok: true }), "model.save_effort": () => ({ label: "saved" }) },
    }, { ...lanes.client, subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } } })
    const session = createWorkspace({ connection }).openView()
    const project = createViewProjection()
    const [state, setState] = createSignal(project(session))
    session.onChange(() => { setState(project(session)) })
    const opened: string[] = []
    const client = fakeClient({ connection, state, actions: fakeClientActions({}, session, connection), openSheet: (sheet) => { opened.push(sheet) } })
    const root = createElement("root")
    insert(root, <ClientContext.Provider value={client}><ModelButton focusKey="model" /><ModelSheet /></ClientContext.Provider>)
    const settle = async () => { for (let turn = 0; turn < 60; turn++) await Promise.resolve() }
    const release = (how: "run" | "fail", types: readonly Held[]) => {
      for (const type of types) held.delete(type)
      const mine = parked.filter(({ type }) => types.includes(type))
      parked = parked.filter(({ type }) => !types.includes(type))
      for (const entry of mine) entry[how]()
    }
    const classed = (name: string) => nodes(root).filter((node) => String(node.properties.class ?? "").split(" ").includes(name))
    let revision = 0
    return {
      settle, opened, state,
      dispose() { session.workspace.dispose(); disposeRoot() },
      hold: (...types: readonly Held[]) => { for (const type of types) held.add(type) },
      answer: async (...types: readonly Held[]) => { release("run", types); await settle() },
      fail: async (...types: readonly Held[]) => { release("fail", types); await settle() },
      select: async (id: string) => { void session.select(id); await settle() },
      /** The connection opens a new lane, on which the page reads again. */
      openLane: async () => { lanes.open(); await settle() },
      /** Moves to a new chat that the runtime cannot create, so the page shows the defaults. */
      leaveChats: async () => { await session.openNew(); await settle() },
      /** Another client changes the model that serves `id`. */
      serve: async (id: string, model: string) => {
        models.set(id, model)
        for (const listener of listeners) listener({ type: "patch", patch: { cursor: rolesCursor(id), position: revision + 1, prevPosition: revision, payload: { kind: "roles.updated", roles: roles(id) } } })
        revision += 1
        await settle()
      },
      button: () => classed("composer-model")[0]!,
      buttonText: () => textContent(classed("composer-model")[0]!),
      sheet: () => textContent(classed("sheet")[0]!),
      title: () => textContent(classed("sheet-title")[0]!),
      row: (label: string) => nodes(root).find((node) => node.tag === "button" && String(node.properties.class).includes("sheet-row") && textContent(node).includes(label)),
      retry: () => nodes(root).find((node) => node.tag === "button" && textContent(node) === "Retry"),
      /** The Effort control above the models: its row, and the buttons in it. */
      effortRow: () => classed("setting-row").find((node) => textContent(node).startsWith("Effort")),
      press: async (label: string) => {
        const node = nodes(root).find((candidate) => candidate.tag === "button" && textContent(candidate).trim() === label)
        const handler = node?.properties.onClick
        if (typeof handler !== "function") throw new TypeError(`Missing button: ${label}`)
        handler({ currentTarget: node, preventDefault() {}, stopPropagation() {} })
        await settle()
      },
      pressButton: () => { const handler = classed("composer-model")[0]!.properties.onClick; if (typeof handler === "function") handler() },
      writes: () => writes.filter(({ type }) => type === "model.save_effort"),
    }
  })
}