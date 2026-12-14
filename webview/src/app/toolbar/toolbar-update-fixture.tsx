import { createRoot, createSignal } from "solid-js"
import type { UpdateStatusView } from "../../../../src/protocol/runtime/update-protocol-types.js"
import { createElement, insert, nodes, textContent } from "../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection, type FakeConnectionScript } from "../../test-support/runtime-connection-fixture.js"
import { ClientContext } from "../client-context.js"
import { fakeClient, fakeClientActions, fakeViewState } from "../client-context-fixture.js"
import { IntroCard } from "../transcript/intro-card.js"
import { Toolbar } from "./toolbar.js"

/** Mount both update surfaces on one stream of account publications. */
export function mountUpdates(script: FakeConnectionScript = {}) {
  return createRoot(dispose => {
    const root = createElement("root")
    const [state, setState] = createSignal(fakeViewState())
    const opened: string[] = []
    const warnings: string[] = []
    const client = fakeClient({
      state,
      connection: fakeRuntimeConnection(script),
      report: (_, message) => { warnings.push(message) },
      openSheet: sheet => { opened.push(sheet) },
      actions: fakeClientActions({ canOpenExternal: true, openExternal: url => { opened.push(url) } }),
    })
    insert(root, <ClientContext.Provider value={client}><Toolbar wide={false} modules={[]} /><IntroCard /></ClientContext.Provider>)
    const button = (name: string) => nodes(root).find(node => node.tag === "button" && (node.properties["aria-label"] === name || textContent(node) === name))
    return {
      dispose, opened, warnings, button,
      text: () => textContent(root),
      publish(update: UpdateStatusView) { setState(previous => ({ ...previous, update })) },
      click(name: string) {
        const click = button(name)?.properties.onClick
        if (typeof click !== "function") throw new Error(`Missing button: ${name}`)
        return click()
      },
    }
  })
}
