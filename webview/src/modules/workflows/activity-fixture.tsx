import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import { mountAgentGroup } from "../../app/transcript/render-ownership-fixture.js"
import { fakeRuntimeSession, fakeWebModuleHost } from "../../app/client-context-fixture.js"
import type { WebModuleClient, WebModuleClientHost } from "../../web-module-client.js"
import { WorkflowsProvider, type WorkflowsClient } from "./context.js"
import { WorkflowActivity } from "./activity.js"
import { createRoot, createSignal } from "solid-js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import type { TranscriptChange } from "../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { workflowsWeb } from "./index.js"
import type { WorkflowCardChoices } from "../../../../src/protocol/client/work/workflow/workflow-card.js"

/** The module's real client over `connection`. The page shows the chat that
 *  holds `card` between `show` and `hide`, and another chat otherwise. */
export function mountWorkflowChats(connection: RuntimeConnection, card: Extract<FrontendOutputBlock, { kind: "agentGroup" }>) {
  // The client reads its place from the browser's history, which starts empty here.
  const browser = { history: { state: null }, window: { addEventListener() {}, removeEventListener() {} } }
  const replaced = Object.keys(browser).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const [name, value] of Object.entries(browser)) Object.defineProperty(globalThis, name, { configurable: true, value })
  const restoreBrowser = () => {
    for (const [name, prior] of replaced) {
      if (prior === undefined) Reflect.deleteProperty(globalThis, name)
      else Object.defineProperty(globalThis, name, prior)
    }
  }
  return createRoot((dispose) => {
    const observers = new Set<(sessionId: string, change: TranscriptChange) => void>()
    const keptRoles = new Set<readonly string[]>()
    const session = fakeRuntimeSession({
      onTranscriptChange(listener) { observers.add(listener); return () => { observers.delete(listener) } },
      keepRoleAssignments(sessionIds) { keptRoles.add(sessionIds); return () => { keptRoles.delete(sessionIds) } },
    })
    const client = workflowsWeb.createClient?.(fakeWebModuleHost({ connection, session }))
    const block = client?.block
    if (client === undefined || block === undefined) throw new Error("The workflows module renders no card")
    let chat: ReturnType<typeof mountAgentGroup> | undefined
    return {
      deliver(change: TranscriptChange) { for (const observe of observers) observe("chat", change) },
      keptRoles: () => [...keptRoles],
      show() {
        chat = mountAgentGroup(card, { ...client, block: { matches: block.matches, render: props => client.provide(() => block.render(props)) } })
        return { text: chat.text(), controls: chat.elements().map(node => node.properties["aria-label"]) }
      },
      hide() { chat?.dispose(); chat = undefined },
      dispose() { chat?.dispose(); dispose(); session.dispose(); restoreBrowser() },
    }
  })
}

/** Mounts module activity through the same extension slot the ordinary transcript uses. */
export function mountWorkflowActivity(initial: Extract<FrontendOutputBlock, { kind: "agentGroup" }>, options?: Pick<WorkflowsClient, "subscribe"> & Partial<Pick<WorkflowsClient, "control">> & Partial<Pick<WebModuleClientHost, "confirm">>) {
  const openedWorkflows: string[] = []
  const configured: string[] = []
  const [choices, setChoices] = createSignal<ReadonlyMap<string, WorkflowCardChoices>>(new Map())
  const host = fakeWebModuleHost(options?.confirm === undefined ? {} : { confirm: options.confirm })
  const context: WorkflowsClient = {
    choices: key => choices().get(key), choose: (key, value) => setChoices(current => new Map(current).set(key, value)),
    host, place: () => undefined, control: options?.control ?? (() => {}), open: id => { openedWorkflows.push(id) },
    configure: (id, definitionId) => { configured.push(definitionId ?? id) }, models: { pendingLabel: () => undefined },
    subscribe: options?.subscribe ?? ((_id, notify) => { notify({ detail: undefined, view: undefined, live: [] }); return Object.assign(() => {}, { update() {} }) }),
  }
  const extension: WebModuleClient = {
    provide: render => render(), header: () => undefined, surface: () => undefined, input: () => undefined, coversConversation: () => false, openUri: () => false, move: () => false, back: () => false,
    block: { matches: block => block.kind === "agentGroup" && block.containerKind === "workflow", render: props => <WorkflowsProvider value={context}><WorkflowActivity {...props} /></WorkflowsProvider> },
  }
  return { ...mountAgentGroup(initial, extension), openedWorkflows: () => openedWorkflows, configured: () => configured }
}
