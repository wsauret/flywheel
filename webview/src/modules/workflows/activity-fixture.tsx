import type { BackgroundWorkRow } from "../../../../src/protocol/session/background-index-protocol-types.js"
import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import { mountAgentGroup } from "../../app/transcript/render-ownership-fixture.js"
import { fakeClient, fakeClientActions, fakeSessionView, fakeWebModuleHost } from "../../app/client-context-fixture.js"
import type { WebModuleClient, WebModuleClientHost } from "../../web-module-client.js"
import { WorkflowsProvider, type WorkflowsClient } from "./context.js"
import { WorkflowActivity } from "./activity.js"
import { ClientContext } from "../../app/client-context.js"
import { PersistentPane } from "../../app/screens/persistent-pane.js"
import { Composer } from "../../app/composer/composer.js"
import { createComponent, createRoot, createSignal, getOwner, onCleanup, runWithOwner } from "solid-js"
import type { ScreenStackNavigation } from "../../app/screens/screen-stack.js"
import { sessionOf } from "../../client/session/navigation/history-place.js"
import { createWorkspace } from "../../client/session/client-workspace.js"
import { createViewProjection } from "../../client/session/view-state.js"
import { memoryNavigation } from "../../test-support/browser-history-fixture.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import type { TranscriptChange } from "../../../../src/protocol/client/chat/transcript/transcript-store.js"
import { frameHost } from "../../test-support/undo-history-fixture.js"
import { createElement, insert, MemoryElement, nodes, textContent } from "../../test-support/render-ownership-host-fixture.js"
import { ClientExtensionsProvider } from "../../app/client-extensions.js"
import { Toolbar } from "../../app/toolbar/toolbar.js"
import { workflowsWeb } from "./index.js"
import { READING } from "../../../../src/protocol/runtime/reading.js"
import { NO_READING } from "./inspection.js"
import type { WorkflowCardChoices } from "../../../../src/protocol/client/work/workflow/workflow-card.js"

type PopListener = Parameters<ScreenStackNavigation["addPopStateListener"]>[0]
type PopRegistration = (type: string, listener: PopListener) => void

interface PageGlobals {
  readonly history: Partial<ScreenStackNavigation>
  readonly window: { readonly addEventListener: PopRegistration; readonly removeEventListener: PopRegistration }
}

/** What the composer asks of a page. */
const COMPOSER_GLOBALS = {
  document: { ...frameHost().page, addEventListener() {}, removeEventListener() {} }, matchMedia: () => ({ matches: false }),
  MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { observe() {} disconnect() {} },
}

/** Puts `values` in place of the globals of the same names, until the returned call. */
function replaceGlobals(values: PageGlobals | typeof COMPOSER_GLOBALS | { readonly document: object; readonly Node: object }): () => void {
  const replaced = Object.keys(values).map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const [name, value] of Object.entries(values)) Object.defineProperty(globalThis, name, { configurable: true, value })
  return () => {
    for (const [name, prior] of replaced) {
      if (prior === undefined) Reflect.deleteProperty(globalThis, name)
      else Object.defineProperty(globalThis, name, prior)
    }
  }
}

/** The module's real client over `connection`. The page shows the chat that
 *  holds `card` between `show` and `hide`, and another chat otherwise. */
export function mountWorkflowChats(connection: RuntimeConnection, card: Extract<FrontendOutputBlock, { kind: "agentGroup" }>) {
  // The client reads its place from the browser's history, which starts empty here.
  const restoreBrowser = replaceGlobals({ history: { state: null }, window: { addEventListener() {}, removeEventListener() {} } })
  return createRoot((dispose) => {
    const observers = new Set<(sessionId: string, change: TranscriptChange) => void>()
    const keptRoles = new Set<readonly string[]>()
    const session = fakeSessionView({
      workspace: {
        onTranscriptChange(listener) { observers.add(listener); return () => { observers.delete(listener) } },
        keepRoleAssignments(sessionIds) { keptRoles.add(sessionIds); return () => { keptRoles.delete(sessionIds) } },
      },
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
      dispose() { chat?.dispose(); dispose(); session.workspace.dispose(); restoreBrowser() },
    }
  })
}

/** The module's real client over a real session and a browser history, as the
 *  local page composes them: a pop selects what its entry shows before the
 *  module hears it. */
export function mountWorkflowPlaces(connection: RuntimeConnection) {
  const memory = memoryNavigation()
  const browser = {
    history: memory.navigation,
    window: {
      addEventListener: (_type: string, listener: PopListener) => { memory.navigation.addPopStateListener(listener) },
      removeEventListener: (_type: string, listener: PopListener) => { memory.navigation.removePopStateListener(listener) },
    },
  }
  const restoreBrowser = replaceGlobals(browser)
  return createRoot((dispose) => {
    const session = createWorkspace({ connection }).openView()
    const project = createViewProjection()
    const [state, setState] = createSignal(project(session))
    onCleanup(session.onChange(() => { setState(project(session)) }))
    memory.navigation.addPopStateListener(({ state: entry }) => { const id = sessionOf(entry); if (id !== undefined) void session.select(id) })
    const client = workflowsWeb.createClient?.(fakeWebModuleHost({ connection, session, state, selectSession: (id, link) => { void session.select(id, link) } }))
    if (client === undefined) throw new Error("The workflows module has no client")
    const owner = getOwner()
    return {
      session, client,
      /** What the pane shows and where Back leads: the session, its way back, and whether the run's card covers it. */
      place: () => ({ sessionId: state().sessionId, parentSessionId: state().parentSessionId, card: client.coversConversation() }),
      /** Draws the module's header, its surface, and what it adds after the transcript. */
      draw() {
        const parts = { header: client.header, surface: client.surface, end: () => client.transcriptEnd?.() }
        const root = createElement("pane")
        runWithOwner(owner, () => {
          for (const [name, part] of Object.entries(parts)) { const slot = createElement(name); insert(slot, client.provide(part)); insert(root, slot) }
        })
        return {
          /** The words in one part. */
          words: (name: keyof typeof parts) => nodes(root).filter(node => node.tag === name).map(textContent).join(""),
          press(label: string) {
            const click = nodes(root).find(node => node.tag === "button" && textContent(node) === label)?.properties.onClick
            if (typeof click !== "function") throw new TypeError(`Missing button: ${label}`)
            click()
          },
        }
      },
      /** The actions that the agents list offers on `row`, which reads nothing until `want(true)`. */
      listActions(initial: BackgroundWorkRow) {
        const [row, setRow] = createSignal(initial)
        const [wanted, want] = createSignal(false)
        const read = runWithOwner(owner, () => client.rowActions?.(row, wanted))
        return { setRow: (next: BackgroundWorkRow) => { setRow(next) }, want: (open: boolean) => { want(open) }, read: () => read?.() }
      },
      /** Draws the whole pane as the page composes it, with the real composer and the real actions. */
      drawPane() {
        const restore = replaceGlobals(COMPOSER_GLOBALS)
        const root = createElement("pane")
        const reports: string[] = []
        const pane = runWithOwner(owner, () => {
          const actions = fakeClientActions({}, session, connection)
          const context = fakeClient({ state, connection, actions, report: (_severity, message) => { reports.push(message) } })
          insert(root, createComponent(ClientContext.Provider, { value: context, get children() {
            return client.provide(() => <PersistentPane active={true} takeover={undefined}>{client.header()}{client.surface()}<Composer register={() => {}} input={client.input} /></PersistentPane>)
          } }))
          return { composerHidden: () => client.coversConversation() || client.input()?.hidden === true }
        })
        if (!pane) throw new Error("The page has no owner")
        return { ...pane, reports, restore, root, elements: () => nodes(root) }
      },
      /** Draws the page's session header over the module, in a pane too narrow for the module's own header. */
      drawNarrowHeader() {
        const root = createElement("pane")
        const restoreDocument = replaceGlobals({ document: root.ownerDocument, Node: MemoryElement })
        runWithOwner(owner, () => {
          onCleanup(restoreDocument)
          insert(root, <ClientContext.Provider value={fakeClient({ state, connection })}><ClientExtensionsProvider value={[client]}>
            <Toolbar wide={false} nested={client.coversConversation() || client.input() !== undefined} />
          </ClientExtensionsProvider></ClientContext.Provider>)
        })
        const withClass = (name: string) => nodes(root).filter(node => String(node.properties.class).split(" ").includes(name))
        return {
          title: () => withClass("toolbar-title-text")[0],
          mark: () => withClass("session-mark")[0],
          backs: () => withClass("toolbar-back"),
          more: () => withClass("toolbar-more")[0],
          rows: () => withClass("toolbar-more-row"),
          row: (label: string) => withClass("toolbar-more-row").find(node => textContent(node).includes(label)),
          facts: () => withClass("toolbar-more-facts").flatMap(list => nodes(list)).filter(node => node.tag === "dt" || node.tag === "dd"),
        }
      },
      /** The chat or view that the workflow's view goes back to. */
      over: () => { const entry = memory.navigation.state; return entry instanceof Object && "flywheelPlace" in entry && entry.flywheelPlace instanceof Object && "chatSessionId" in entry.flywheelPlace ? entry.flywheelPlace.chatSessionId : undefined },
      dispose() { dispose(); session.workspace.dispose(); restoreBrowser() },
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
    configure: (id, definitionId) => { configured.push(definitionId ?? id) }, models: { pendingLabel: () => READING },
    subscribe: options?.subscribe ?? ((_id, notify) => { notify(NO_READING); return Object.assign(() => {}, { update() {} }) }),
  }
  const extension: WebModuleClient = {
    provide: render => render(), header: () => undefined, surface: () => undefined, input: () => undefined, coversConversation: () => false, openUri: () => false, move: () => false, back: () => false,
    block: { matches: block => block.kind === "agentGroup" && block.containerKind === "workflow", render: props => <WorkflowsProvider value={context}><WorkflowActivity {...props} /></WorkflowsProvider> },
  }
  return { ...mountAgentGroup(initial, extension), openedWorkflows: () => openedWorkflows, configured: () => configured }
}
