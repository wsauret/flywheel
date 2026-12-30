import { createRoot, createSignal, Show, type Component } from "solid-js"

import type { ContextText, ContextView } from "../../../../src/protocol/modules/context-view.js"
import { RuntimeLaneLost } from "../../../../src/protocol/client/runtime/connection-failures.js"
import type { RuntimeQuery } from "../../../../src/protocol/runtime/app-service-types.js"
import { fakeLanes } from "../../../../tests/helpers/fake-lanes.js"
import { ClientContext } from "../../app/client-context.js"
import { fakeClient, fakePanelSettings, fakeViewState } from "../../app/client-context-fixture.js"
import type { ClientViewState } from "../../client/session/view-state.js"
import { createElement, insert, nodes, textContent } from "../../test-support/render-ownership-host-fixture.js"
import { fakeRuntimeConnection } from "../../test-support/runtime-connection-fixture.js"
import { settle } from "../../test-support/session-connection-fixture.js"
import { contextViewWeb } from "./index.js"

type FixtureNode = ReturnType<typeof createElement>
type Read<Type extends RuntimeQuery["type"]> = Extract<RuntimeQuery, { readonly type: Type }>

/** The failure of a read that its lane took down. */
export const lostRead = () => new RuntimeLaneLost(new Error("The connection dropped."))

/** The view of what a chat sends as its surface opens it, over the header's own readings and caller-controlled reads. */
export function mountContext(answers: {
  readonly request: (query: Read<"context.request">) => ContextView | Promise<ContextView>
  readonly text: (query: Read<"context.text">) => ContextText | Promise<ContextText>
}) {
  return createRoot((dispose) => {
    const root = createElement("root")
    const reads: RuntimeQuery[] = []
    const lanes = fakeLanes()
    const frame = (contextPromptTokens: number, sessionId: string | undefined): ClientViewState => fakeViewState({
      ...(sessionId === undefined ? {} : { sessionId, rootSessionId: sessionId }), settings: fakePanelSettings(),
      budget: { totalsLoading: false, totalTokens: contextPromptTokens, contextPromptTokens, cost: 0, billedCost: 0, priceUnavailable: false, contextPercent: 5, compactionThreshold: 100_000 },
    })
    const [state, setState] = createSignal(frame(0, "chat"))
    const [sheet, setSheet] = createSignal<Component | undefined>(contextViewWeb.surfaces[0].sheet)
    const client = fakeClient({
      state, closeSheet: () => setSheet(undefined),
      connection: fakeRuntimeConnection({ onQuery: (query) => { reads.push(query) }, queries: {
        "context.request": answers.request, "context.text": answers.text, promptSections: () => [],
      } }, lanes.client),
    })
    insert(root, <ClientContext.Provider value={client}><Show when={sheet()} keyed>{(Surface) => <Surface />}</Show></ClientContext.Provider>)

    const has = (node: FixtureNode, name: string) => String(node.properties.class ?? "").split(" ").includes(name)
    const buttons = () => nodes(root).filter((node) => node.tag === "button")
    const button = (words: string) => buttons().findLast((node) => textContent(node) === words)
    const row = (label: string) => buttons().find((node) => has(node, "context-row") && nodes(node).some((child) => has(child, "sheet-row-label") && textContent(child) === label))
    const click = (node: FixtureNode | undefined, words: string) => {
      const press = node?.properties.onClick
      if (typeof press !== "function") throw new TypeError(`No control ${words}`)
      press({ currentTarget: node, target: node })
    }
    return {
      dispose, settle, row, button,
      reads: () => reads.map((query) => query.type === "context.text" ? `${query.requestId}/${query.part}@${query.offset}` : query.type === "context.request" ? query.requestId ?? "latest" : query.type),
      /** The header's context reading moves to `tokens`, as a request or a reset publishes it. */
      setReading: (tokens: number, sessionId: string | undefined = "chat") => setState(frame(tokens, sessionId)),
      /** The connection drops and comes back on a new lane. */
      reconnect: () => { lanes.end(); lanes.open() },
      noChat: () => setState(fakeViewState({ settings: fakePanelSettings() })),
      toggle: (label: string) => click(row(label), label),
      click: (words: string) => click(button(words), words),
      /** Each row on screen as its name, its detail, and its size. */
      rows: () => buttons().filter((node) => has(node, "context-row")).map((node) => node.children.slice(1).map(textContent).join(" | ")),
      elements: () => nodes(root),
      status: () => textContent(nodes(root).find((node) => has(node, "context-status")) ?? root),
      box: () => nodes(root).find((node) => has(node, "context-text")),
      /** Whether nothing around `node` hides it. */
      shown(node: FixtureNode | undefined) {
        for (let at = node; at; at = at.parent) if (at.properties.hidden === true) return false
        return node?.isConnected === true
      },
      updating: () => textContent(nodes(root).find((node) => has(node, "sheet-updating")) ?? createElement("none")),
      /** Why the frame says that its content was not updated. */
      notice: () => textContent(nodes(root).find((node) => has(node, "sheet-notice")) ?? createElement("none")),
      passage: () => textContent(nodes(root).find((node) => has(node, "context-passage")) ?? createElement("none")),
      titles: () => nodes(root).filter((node) => has(node, "sheet-title")).map(textContent),
      text: () => textContent(root),
    }
  })
}