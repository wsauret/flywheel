import { createComponent, createRoot, createSignal } from "solid-js"
import { createElement, insert, nodes, textContent } from "../../test-support/render-ownership-host-fixture.js"
import { WorkflowCard } from "./card.js"
import type { WorkflowOutline } from "../../../../src/protocol/client/work/workflow/workflow-outline.js"
import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"

/** Renders imperative workflow rows through the client DOM boundary, not SSR. */
export function mountWorkflowTree(initial: NonNullable<Extract<FrontendOutputBlock, { kind: "agentGroup" }>["card"]>, outline?: WorkflowOutline) {
  return createRoot(dispose => {
    const root = createElement("root")
    const [card, publish] = createSignal(initial)
    const sessions = new Map(outline?.phases.flatMap(phase => phase.agents.flatMap(agent => agent.sessionId ? [[agent.agentNodeId, agent.sessionId] as const] : [])))
    const subscribed = new Set<string>()
    insert(root, createComponent(WorkflowCard, { get card() { return card() }, outline, status: "active", live: [], now: () => 510_000, onAction() {}, sessions, roles: { get: () => undefined, subscribe: id => { subscribed.add(id); return () => subscribed.delete(id) } } }))
    return { dispose, publish, subscribed, elements: () => nodes(root), text: () => textContent(root) }
  })
}
