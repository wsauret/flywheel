import { createComponent, createRoot, createSignal } from "solid-js"

import type { ClientContextValue } from "../../client-context.js"
import { ClientContext } from "../../client-context.js"
import { fakeClient, fakeClientActions, fakePanelSettings, fakeViewState } from "../../client-context-fixture.js"
import type { ClientViewState } from "../../../client/session/view-state.js"
import type { ModuleId } from "../../../../../src/protocol/runtime/module-ids.js"
import type { WebModule } from "../../../web-module.js"
import { createElement, insert, nodes, textContent } from "../../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection, type FakeConnectionScript } from "../../../test-support/runtime-connection-fixture.js"
import { authView, settle } from "../../../test-support/session-connection-fixture.js"
import { currentHeld } from "../../../../../tests/helpers/current-held.js"
import { fakeLanes } from "../../../../../tests/helpers/fake-lanes.js"
import { hold, type Unanswered } from "../../../../../src/protocol/runtime/reading.js"
import { StatusSheet } from "./status-sheet.js"

/** A reading that a test answers when it wants. */
export interface LateRead<Value> { readonly asked: string; readonly answer: PromiseWithResolvers<Value> }

/** The Status sheet of a chat whose session, profile and modules a test changes, over reads that answer late. */
export function mountStatusHeld(options: { readonly docked?: boolean; readonly modules: readonly WebModule[]; readonly detail: NonNullable<FakeConnectionScript["queries"]>["sessionDetail"] }) {
  return createRoot((dispose) => {
    const auth = (id: string): ClientViewState["authStatus"] => {
      const view = authView([])
      return currentHeld({ auth: { ...view, profile: { ...view.profile, id } }, snapshotPosition: 1 })
    }
    const [state, setState] = createSignal(fakeViewState({ seat: currentHeld({ seatSlot: { kind: "role", roleId: "chat" } }), sessionId: "a", rootSessionId: "a", authStatus: auth("personal"), settings: fakePanelSettings({ moduleIds: options.modules.map(({ id }) => id) }) }))
    const patch = (next: Partial<ClientViewState>) => { setState((held) => ({ ...held, ...next })) }
    const lanes = fakeLanes()
    const surfaces: string[] = []
    const reports: string[] = []
    const retries: (string | undefined)[] = []
    const client: ClientContextValue = fakeClient({
      actions: fakeClientActions({ rereadShown: async () => { retries.push(state().sessionId) } }),
      state, modules: options.modules, openSurface: (id) => { surfaces.push(id) }, report: (_severity, message) => { reports.push(message) },
      connection: fakeRuntimeConnection({ queries: { sessionDetail: options.detail, restartReadiness: () => ({ kind: "ready", serviceStart: "one" }) } }, lanes.client),
    })
    const root = createElement("root")
    insert(root, createComponent(ClientContext.Provider, { value: client, get children() { return createComponent(StatusSheet, { place: { docked: options.docked === true, covered: false, onBack: undefined, onClose: () => {} } }) } }))
    const row = (label: string) => nodes(root).find((node) => String(node.properties.class).split(" ").includes("sheet-row")
      && nodes(node).some((child) => child.properties.class === "sheet-row-label" && textContent(child) === label))
    return {
      dispose, settle, patch, row, surfaces, reports, retries,
      select: (sessionId: string, budget?: ClientViewState["budget"]) => patch({ sessionId, rootSessionId: sessionId, budget }),
      profile: (id: string) => patch({ authStatus: auth(id) }),
      /** Selects a session whose auth has not answered. `profile` answers it. */
      selectUnread: (sessionId: string, unread: Unanswered) => patch({ sessionId, rootSessionId: sessionId, authStatus: hold(state().authStatus, sessionId, unread) }),
      lane: () => { lanes.open() },
      enable: (...moduleIds: ModuleId[]) => patch({ settings: fakePanelSettings({ moduleIds }) }),
      text: () => textContent(root),
      rowText: (label: string) => { const found = row(label); return found && textContent(found) },
      tap(label: string) { row(label)?.click() },
      button: (words: string) => nodes(root).find((node) => node.tag === "button" && textContent(node) === words),
      updating: () => textContent(nodes(root).find((node) => node.properties.class === "sheet-updating") ?? root),
    }
  })
}
