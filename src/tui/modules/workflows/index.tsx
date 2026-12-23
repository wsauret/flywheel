/** @jsxImportSource @opentui/solid */
import { createEffect, createRoot, createSignal, onCleanup, untrack, type JSX } from "solid-js"
import { Schema } from "effect"
import type { TuiModule } from "../../tui-module.js"
import type { TuiModuleClient, TuiModuleClientHost } from "../../tui-module-client.js"
import type { ViewerHandle } from "../../components/modal-stack.js"
import { createChildSessionViewerInput } from "../../child-viewer/child-session-viewer.js"
import { NavigationProvider } from "../../context/navigation.js"
import { parseWorkflowLink } from "../../../protocol/client/session/session-links.js"
import type { SessionSurface } from "../../hooks/state/sessions/create-session-surface.js"
import { viewerLinkNavigator } from "../../child-viewer/create-child-viewer-opener.js"
import { createWorkflowCards, WorkflowCardsProvider } from "./cards.js"
import { createWorkflowInspection } from "./inspection.js"
import { createReactiveWorkflowModelSettings } from "./serving-labels.js"
import { createWorkflowCardPreparation } from "../../../protocol/client/work/workflow/workflow-card-preparation.js"
import { catalogRevision, workflowAgentRecord } from "../../../protocol/client/work/workflow/workflow-model-settings.js"
import type { RuntimeAuthView } from "../../../protocol/auth/auth-status-protocol-types.js"
import { WorkflowAgentViewer, type WorkflowAgentViewerTarget } from "./agent-viewer.js"
import { WorkflowCardViewer, createWorkflowCardViewerInput } from "./card-viewer.js"
import { WorkflowActivityBlock } from "./activity-block.js"

const Route = Schema.Struct({
  workflowId: Schema.NonEmptyString,
  agentNodeId: Schema.optionalKey(Schema.String),
  follow: Schema.optionalKey(Schema.Boolean),
  historySessionId: Schema.optionalKey(Schema.String),
})
const decodeRoute = Schema.decodeUnknownSync(Route, { onExcessProperty: "error" })

/** Holds the run's detail while its model settings show, and calls
 *  `published` with each new catalog revision of the auth of its profile,
 *  which the detail publishes (PI-MODEL-046). Background discovery for the
 *  profile starts once the profile is known. The settings rows read the
 *  eligibility that each query prepares, so nothing waits for the detail. */
function observeRunCatalog(host: Pick<TuiModuleClientHost, "domains" | "client">, workflowId: string, published: (auth: RuntimeAuthView) => void) {
  const hold = host.domains.workflow_detail.retain(workflowId)
  let revision: string | undefined
  let discovering = false
  const stop = createRoot((dispose) => {
    createEffect(() => {
      const auth = host.domains.workflow_detail.view(workflowId)?.auth
      if (!auth) return
      untrack(() => {
        if (!discovering) {
          discovering = true
          void host.client.dispatch({ type: "auth.catalog.refresh", scope: { kind: "profile", profileId: auth.profile.id } }).catch(() => {})
        }
        const next = catalogRevision(auth)
        if (next === revision) return
        revision = next
        published(auth)
      })
    })
    return dispose
  })
  return { ready: Promise.resolve(), dispose: () => { stop(); hold.release() } }
}

function createWorkflowClient(host: TuiModuleClientHost): TuiModuleClient {
  const models = createReactiveWorkflowModelSettings(host.hydration)
  const preparation = createWorkflowCardPreparation({
    readings: { detail: host.domains.workflow_detail, view: host.domains.workflow_view, live: host.domains.workflow_live },
    // The role cache keeps what it read, so there is nothing to release.
    keepRoles(sessionIds) { host.ensureRoleViews(sessionIds); return () => {} },
    settings: models,
  })
  onCleanup(host.onTranscriptChange((_sessionId, change) => preparation.observe(change)))
  onCleanup(preparation.dispose)
  /** Opens a run's model settings, with the row of `definitionId` selected. */
  const openModels = (workflowId: string, definitionId?: string): void => {
    void host.openWorkflowModels({ workflowId, ...(definitionId === undefined ? {} : { definitionId }), observeCatalog: (published) => observeRunCatalog(host, workflowId, published) })
  }
  const configure = (workflowId: string, agentNodeId: string): void => {
    const view = host.domains.workflow_view.view(workflowId)
    openModels(workflowId, view?.attemptsStatus === "loaded" ? workflowAgentRecord(view.tree, agentNodeId) : undefined)
  }
  const cards = createWorkflowCards({
    views: host.domains.workflow_view, live: host.domains.workflow_live, details: host.domains.workflow_detail, roles: host,
    client: host.client, report: (refusal) => host.showToast({ message: refusal.reason, variant: refusal.variant }),
    openAgent: (id, target) => openAgent(id, target),
    configure, models,
  })
  const provide = (children: () => JSX.Element) => <WorkflowCardsProvider value={cards}>{children()}</WorkflowCardsProvider>
  const shared = () => ({
    inspectWorkflow: (workflowId: () => string) => createWorkflowInspection(host.domains, workflowId),
    appService: host.client, title: host.title,
  })
  function openCard(workflowId: string): ViewerHandle {
    const [handle, setHandle] = createSignal<ViewerHandle>()
    const input = createWorkflowCardViewerInput()
    const opened = host.viewerLayer.push(() => <WorkflowCardViewer {...shared()} workflowId={workflowId}
      roleView={host.roleView} models={models}
      onOpenModels={(agentNodeId) => agentNodeId === undefined ? openModels(workflowId) : configure(workflowId, agentNodeId)}
      input={input} active={() => handle()?.isActive() ?? false} onClose={() => handle()?.close()} showToast={host.showToast} confirmCancel={host.confirmCancel}
      onOpenAgent={(target) => openAgent(workflowId, target, opened)} />,
    { onKey: input.onKey, route: { kind: "module", moduleId: "workflows", route: { workflowId } } })
    setHandle(opened)
    return opened
  }
  function openAgent(workflowId: string, target: WorkflowAgentViewerTarget, card?: ViewerHandle): void {
    let surface: SessionSurface | undefined
    const [handle, setHandle] = createSignal<ViewerHandle>()
    const back = () => { handle()?.close() }
    const input = createChildSessionViewerInput({ ...host.composer, onClose: back, dispatchCommand: host.dispatchCommand,
      report: (message) => host.showToast({ message, variant: "warning" }) })
    let route: typeof Route.Type = { workflowId, agentNodeId: target.agentNodeId, follow: target.follow ?? false, ...(target.historySessionId ? { historySessionId: target.historySessionId } : {}) }
    const navigate = viewerLinkNavigator({ surface: () => surface, client: host.client, openChild: host.openChild, navigateUri: host.navigateUri, showToast: host.showToast })
    const opened = host.viewerLayer.push(() => {
      const body = host.viewer(workflowId)
      return <NavigationProvider value={navigate}><WorkflowAgentViewer {...shared()} workflowId={workflowId} target={target} origin={card ? "card" : "chat"}
        body={host.viewer} createSurface={(id) => (surface = body.createSurface(id))} input={input} active={() => handle()?.isActive() ?? false} focused={() => handle()?.isFocused() ?? false}
        onBack={back} onClose={() => { back(); card?.close() }} showToast={host.showToast}
        onShown={(shown) => { route = { ...route, workflowId, agentNodeId: shown.agentNodeId, follow: shown.follow } }}
        onHistoryShown={(historySessionId) => { const { historySessionId: _previous, ...current } = route; route = { ...current, ...(historySessionId ? { historySessionId } : {}) } }} /></NavigationProvider>
    }, { onKey: input.onKey, onPaste: input.onPaste, route: () => ({ kind: "module", moduleId: "workflows", route }) })
    setHandle(opened)
  }
  async function open(workflowId: string, agentNodeId?: string, follow?: boolean, historySessionId?: string): Promise<void> {
    const { view } = await host.client.query({ type: "workflowDetail", workflowId })
    if (!view) { host.showToast({ message: "This workflow no longer exists", variant: "error" }); return }
    await host.navigateSession(view.launchedFrom.parentSessionId)
    const card = openCard(workflowId)
    if (agentNodeId !== undefined) openAgent(workflowId, { agentNodeId, ...(follow === undefined ? {} : { follow }), ...(historySessionId ? { historySessionId } : {}) }, card)
  }
  return {
    provide,
    activity: { matches: (block) => block.containerKind === "workflow", render: (props) => <WorkflowActivityBlock {...props} /> },
    async openUri(uri) {
      const target = parseWorkflowLink(uri)
      if (!target) return false
      await open(target.workflowId, target.agent)
      return true
    },
    async openTarget(target) {
      if (target.kind !== "workflow") return false
      await open(target.workflowId)
      return true
    },
    async openSession(session) {
      if (session.kind !== "workflow-agent") return false
      const { view: detail } = await host.client.query({ type: "sessionDetail", sessionId: session.id })
      if (detail?.kind !== "workflow-agent") return true
      const membership = detail.row.workflowMembership
      const { view } = await host.client.query({ type: "workflowViewSnapshot", workflowId: membership.workflowId })
      if (view?.attemptsStatus !== "loaded") return true
      const attempt = view.attempts.find((candidate) => candidate.id === membership.attemptId)
      const node = view.tree.nodes.find((candidate) => candidate.kind === "agent" && (candidate.id === attempt?.agentNodeId || candidate.currentAttemptId === attempt?.id))
      if (node) openAgent(membership.workflowId, { agentNodeId: node.id, follow: false, historySessionId: session.id })
      else host.showToast({ message: "This agent is no longer in the workflow.", variant: "error" })
      return true
    },
    async restore(route) {
      if (route.kind !== "module" || route.moduleId !== "workflows") return false
      const target = decodeRoute(route.route)
      await open(target.workflowId, target.agentNodeId, target.follow, target.historySessionId)
      return true
    },
  }
}

export const workflowsTui = { id: "workflows", createClient: createWorkflowClient } as const satisfies TuiModule
