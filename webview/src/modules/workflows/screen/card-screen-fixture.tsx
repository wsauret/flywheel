import { createComponent, createRoot, createSignal } from "solid-js"
import type { LoadedWorkflowView, WorkflowAgentLive } from "../../../../../src/protocol/session/workflow-view-protocol-types.js"
import type { WorkflowDetail } from "../../../../../src/protocol/modules/workflows.js"
import { fakeClientActions, fakeWebModuleHost } from "../../../app/client-context-fixture.js"
import type { WorkflowAgentViewTarget } from "../navigation.js"
import { WorkflowsProvider, type WorkflowsClient } from "../context.js"
import { WorkflowCardScreen } from "./card-screen.js"
import { WorkflowModelsSheet } from "./models-sheet.js"
import { fakeRuntimeConnection, type FakeConnectionScript } from "../../../test-support/runtime-connection-fixture.js"
import { createElement, insert, nodes, textContent } from "../../../test-support/render-ownership-host-fixture.js"
import { NO_READING } from "../inspection.js"
import { currentHeld } from "../../../../../tests/helpers/current-held.js"
import { workflowDetail } from "../../../../../tests/helpers/runtime-views.js"

/** Mounts the model settings opened from the card, without provider discovery. */
export function mountRunModels(script: FakeConnectionScript, initial?: WorkflowDetail) {
  return createRoot(dispose => {
    const confirmations: { title: string; answer: (confirmed: boolean) => void }[] = []
    const reports: { severity: string; message: string }[] = []
    const host = fakeWebModuleHost({
      connection: fakeRuntimeConnection(script),
      confirm: request => new Promise(answer => { confirmations.push({ title: request.title, answer }) }),
      report(severity, message) { reports.push({ severity, message }) },
    })
    const root = createElement("root")
    let publish: (detail: WorkflowDetail | undefined) => void = () => {}
    insert(root, <WorkflowModelsSheet host={host} workflowId="run-42" inspect={(_id, listener) => {
      publish = detail => listener({ ...NO_READING, detail })
      publish(initial)
      return () => {}
    }} onClose={() => {}} />)
    return {
      confirmations, reports, dispose, text: () => textContent(root),
      publish: (detail: WorkflowDetail) => publish(detail),
      headings: () => nodes(root).filter(node => node.properties.class === "sheet-section"),
      profile: () => nodes(root).find(node => String(node.properties["aria-label"]).startsWith("Profile: ")),
      flipFast() { const flip = nodes(root).find(node => node.properties.role === "switch")?.properties.onClick; if (typeof flip !== "function") throw new TypeError("No Fast switch"); flip() },
      button: (label: string) => nodes(root).find(node => node.tag === "button" && textContent(node).includes(label)),
      filter: () => nodes(root).find(node => node.properties["aria-label"] === "Filter models"),
    }
  })
}

/** Mounts the passive aggregate card, with no selected session or session hold. */
export function mountCardScreen(initial: LoadedWorkflowView | undefined, overrides: Partial<WorkflowDetail> = {}, pending?: ReadonlyMap<string, string>, live: readonly WorkflowAgentLive[] = []) {
  return createRoot(dispose => {
    const [plan, publishPlan] = createSignal(currentHeld<LoadedWorkflowView | null>(initial ?? null))
    const publish = (view: LoadedWorkflowView | undefined) => { publishPlan(currentHeld<LoadedWorkflowView | null>(view ?? null)) }
    const opened: WorkflowAgentViewTarget[] = []
    /** The record of each agent, or the workflow, whose model settings opened. */
    const configured: string[] = []
    const controls: { readonly workflowId: string; readonly control: string }[] = []
    const detail = workflowDetail({
      workflowId: "workflow", title: "Probe each surface", workflowDefinitionId: "probe", executionCwd: "/scratch",
      launchedFrom: { parentSessionId: "chat", conversationId: "conversation", toolUseId: "toolu_run" }, readability: initial ? "readable" : "unavailable",
      admittedActions: ["workflow.interrupt", "workflow.stop"], ...overrides,
    })
    // Each question the card asks waits until the test answers it.
    const confirmations: { readonly title: string; readonly answer: (confirmed: boolean) => void }[] = []
    const host = fakeWebModuleHost({ actions: fakeClientActions({ working: () => false }), confirm: (request) => new Promise(answer => { confirmations.push({ title: request.title, answer }) }) })
    const context: WorkflowsClient = { host, subscribe: () => Object.assign(() => {}, { update() {} }), open: (_id, target) => { if (target) opened.push(target) }, place: () => undefined, control: (workflowId, control) => { controls.push({ workflowId, control }) }, choices: () => undefined, choose() {},
      configure: (workflowId, definitionId) => { configured.push(definitionId ?? workflowId) }, models: { pendingLabel: (_run, definitionId) => ({ kind: "ready", value: definitionId === undefined ? undefined : pending?.get(definitionId) }) } }
    const root = createElement("root")
    insert(root, createComponent(WorkflowsProvider, { value: context, get children() { return <WorkflowCardScreen workflowId="workflow" reading={() => ({ detail, plan: plan(), live })} covered={false} onRetry={() => {}} onOpen={target => opened.push(target)} onBack={() => {}} /> } }))
    const tree = () => nodes(root).find(node => node.properties.role === "tree")
    return {
      publish, opened, controls, configured, confirmations, dispose, text: () => textContent(root),
      selected: () => nodes(root).filter(node => node.properties["aria-selected"] === true).map(textContent),
      /** Sends a key as the page does: the focused line hears it first, then the tree. */
      key(key: string) {
        const handler = tree()?.properties.onKeyDown
        if (typeof handler !== "function") throw new TypeError("No tree")
        let stopped = false
        const event = { key, preventDefault() {}, stopImmediatePropagation() { stopped = true } }
        const target = root.ownerDocument.activeElement
        target?.dispatch("keydown", event)
        if (!stopped) handler(event)
        target?.dispatch("keyup", event)
      },
      focusSelected: () => nodes(root).find(node => node.properties["aria-selected"] === true)?.focus(),
      focusedLine: () => { const line = root.ownerDocument.activeElement; return line?.isConnected ? textContent(line) : undefined },
      tabStops: () => nodes(root).filter(node => node.properties.role === "treeitem" && node.properties.tabindex === 0).length,
      /** Opens the header's menu and names its rows. */
      openMenu() {
        const trigger = nodes(root).find(node => node.properties["aria-label"] === "Actions")
        trigger?.click()
        return nodes(root).filter(node => node.properties.role === "menuitem").map(node => node.properties["aria-label"])
      },
      chooseRow: (label: string) => nodes(root).find(node => node.properties.role === "menuitem" && node.properties["aria-label"] === label)?.click(),
      focused: () => root.ownerDocument.activeElement?.properties["aria-label"],
      labels: () => nodes(root).filter(node => node.properties.class === "workflow-action").map(node => node.properties["aria-label"]),
      title: (label: string) => nodes(root).find(node => node.properties.class === "workflow-action" && node.properties["aria-label"] === label)?.properties.title,
      click(label: string) { const handler = nodes(root).find(node => node.properties.class === "workflow-action" && node.properties["aria-label"] === label)?.properties.onClick; if (typeof handler !== "function") throw new TypeError(`No ${label} control`); handler() },
    }
  })
}
