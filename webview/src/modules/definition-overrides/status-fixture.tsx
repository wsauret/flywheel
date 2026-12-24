import { createComponent, createRoot, createSignal } from "solid-js"

import type { RuntimeDefinitionStalenessView } from "../../../../src/protocol/modules/definition-overrides.js"
import type { FrontendEvent } from "../../../../src/protocol/runtime/app-service-types.js"
import { workspaceDomainCursor } from "../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { fakeLanes } from "../../../../tests/helpers/fake-lanes.js"
import { ClientContext } from "../../app/client-context.js"
import { fakeClient, fakeClientActions, fakeRuntimeSession, fakeViewState } from "../../app/client-context-fixture.js"
import { StatusSheet } from "../../app/sheets/workspace/status-sheet.js"
import { createModuleDomainMonitors } from "../../client/domains/module-domain-views.js"
import { WEB_MODULES } from "../../modules.js"
import { createElement, insert, nodes, textContent } from "../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"

/** A page over the real workspace monitors, on which `open` mounts the Status sheet. `answer` is the runtime's report
 *  as of now, which a snapshot query reads and publishes when it changed. */
export function mountDefinitionStatus(answer: () => RuntimeDefinitionStalenessView) {
  return createRoot((dispose) => {
    const listeners = new Set<(event: FrontendEvent) => void>()
    let position = 0
    let published = ""
    const connection = fakeRuntimeConnection({ queries: { definitionStalenessSnapshot: () => {
      const definitionStaleness = answer()
      const encoded = JSON.stringify(definitionStaleness)
      if (encoded !== published) {
        published = encoded
        position += 1
        for (const listener of listeners) listener({ type: "patch", patch: { cursor: workspaceDomainCursor("definitionStaleness"), position, prevPosition: position - 1, payload: { kind: "definitionStaleness.changed", definitionStaleness } } })
      }
      return { definitionStaleness, snapshotPosition: position }
    } } }, { ...fakeLanes().client, subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } } })
    const [state, setState] = createSignal(fakeViewState({ health: { kind: "healthy" } }))
    const monitors = createModuleDomainMonitors({ connection, onChange: () => { setState((frame) => ({ ...frame, modules: monitors.views(undefined) })) } })
    const root = createElement("root")
    const client = fakeClient({ connection, actions: fakeClientActions({}, fakeRuntimeSession(), connection), state, modules: WEB_MODULES.filter(({ id }) => id === "definition-overrides") })
    return {
      dispose() { monitors.dispose(); dispose() },
      open() {
        insert(root, createComponent(ClientContext.Provider, { value: client, get children() { return createComponent(StatusSheet, {}) } }))
      },
      /** The text of the sheet's Definitions row. */
      row: () => nodes(root).filter((node) => node.properties.class === "status-reading").map(textContent).find((text) => text.startsWith("Definitions")),
      settle: async () => { for (let turn = 0; turn < 20; turn += 1) await Promise.resolve() },
    }
  })
}
