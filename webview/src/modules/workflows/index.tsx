import { createEffect, createMemo, createSignal, on, onCleanup, Show, untrack } from "solid-js"
import { workflowBriefLine } from "../../../../src/protocol/client/work/workflow/workflow-agent.js"
import { parseWorkflowLink } from "../../../../src/protocol/client/session/session-links.js"
import { resumeNotice, workflowCardControls } from "../../../../src/protocol/client/work/session-controls.js"
import { controlActionKey, actionKey } from "../../client/action-key.js"
import { summaryOf } from "../../client/session/view-state.js"
import type { WebModule } from "../../web-module.js"
import type { WebModuleClient, WebModuleClientHost } from "../../web-module-client.js"
import { AgentFailure, AgentHeader, agentInput } from "./screen/agent-header.js"
import { createWorkflowAgentDescription, createWorkflowAgentHeaderPlace } from "./screen/agent-description.js"
import { WorkflowActivity } from "./activity.js"
import { WorkflowCardScreen } from "./screen/card-screen.js"
import { WorkflowsProvider, type WorkflowsClient } from "./context.js"
import { workflowControls } from "./card.js"
import { createWorkflowInspections, NO_READING, planOf, type WorkflowReading } from "./inspection.js"
import { createWorkflowAgentAdoption, createWorkflowNavigation } from "./navigation.js"
import type { WorkflowCardChoices } from "../../../../src/protocol/client/work/workflow/workflow-card.js"
import { createWorkflowCardPreparation } from "../../../../src/protocol/client/work/workflow/workflow-card-preparation.js"
import { createWorkflowModelSettingsCache } from "../../../../src/protocol/client/work/workflow/workflow-model-settings.js"
import { ReadingView } from "../../app/sheets/sheet.js"
import { WorkflowModelsSheet } from "./screen/models-sheet.js"

function createClient(host: WebModuleClientHost): WebModuleClient {
  const [cardChoices, setCardChoices] = createSignal<ReadonlyMap<string, WorkflowCardChoices>>(new Map())
  const [modelsVersion, setModelsVersion] = createSignal(0)
  // The read can start inside a memo, so it changes the signal only once it lands.
  const models = createWorkflowModelSettingsCache(host.connection, { track: () => { modelsVersion() }, changed: () => setModelsVersion((current) => current + 1) })
  const inspections = createWorkflowInspections(host.connection)
  const preparation = createWorkflowCardPreparation({ readings: inspections.readings, keepRoles: host.session.workspace.keepRoleAssignments, settings: models })
  onCleanup(host.session.workspace.onTranscriptChange((_sessionId, change) => preparation.observe(change)))
  onCleanup(() => { preparation.dispose(); inspections.dispose() })
  const [reading, setReading] = createSignal<WorkflowReading>(NO_READING)
  const navigation = createWorkflowNavigation({ reading, selected: () => host.state().sessionId, select: host.selectSession, follow: (id, link) => { void host.session.select(id, link) } })
  const selectedRow = createMemo(() => summaryOf(host.state(), host.state().sessionId))
  const workflowId = createMemo(() => navigation.place()?.workflowId ?? selectedRow()?.workflowMembership?.workflowId)
  createEffect(on(workflowId, id => {
    if (id === undefined) setReading(NO_READING)
    else onCleanup(inspections.subscribe(id, setReading))
  }))
  const retryPlan = () => { const id = workflowId(); if (id !== undefined) inspections.readings.view.refresh(id) }
  createWorkflowAgentAdoption(navigation, selectedRow, reading, () => host.session.destination.openedFrom?.[0])
  const visible = createMemo(() => {
    const place = navigation.place()
    return place !== undefined && host.state().sessionId === navigation.named() ? place : undefined
  })
  const shownAgent = createMemo(() => { const place = visible(); return place?.kind === "agent" ? place : undefined })
  const agentPlace = createMemo(() => { const place = navigation.place(); return place?.kind === "agent" ? place : undefined })
  const agent = createWorkflowAgentDescription({ host, place: agentPlace, reading, model: navigation.model })
  const headerPlace = createWorkflowAgentHeaderPlace({ state: host.state, place: agentPlace, reading, agent, navigation })
  /** Whether the open agent has no conversation to show: its plan is unread, or it has no session yet or failed before it got one. */
  const sessionless = createMemo(() => shownAgent() !== undefined && navigation.sessionId() === undefined)
  /** The run of the full-size card that is open, or that waits under an agent's view opened from it. */
  const cardRun = createMemo(() => { const place = navigation.place(); return place && (place.kind === "card" ? visible() : place.origin === "card") ? place.workflowId : undefined })
  /** Why the shown agent failed. An earlier session of it is not the one that failed last. */
  const failure = createMemo(() => {
    const place = shownAgent()
    const model = navigation.model()
    const past = place?.target.historySessionId
    return place && (past === undefined || past === model?.shownSessionId) ? model?.failure : undefined
  })
  const configure = (id: string, definitionId?: string): void => {
    host.openSheet(() => <WorkflowModelsSheet host={host} workflowId={id} definitionId={definitionId} inspect={inspections.subscribe} onClose={host.closeSheet} />)
  }
  const context: WorkflowsClient = {
    configure, models,
    choices: key => cardChoices().get(key),
    choose: (key, choices) => setCardChoices(current => new Map(current).set(key, choices)),
    host, subscribe: inspections.subscribe, place: navigation.place,
    open(id, target) {
      const shown = untrack(host.state).sessionId
      if (shown === undefined) return
      const over = untrack(visible)
      // An agent view shows one agent at a time, so the next one keeps its way back.
      if (target && over?.kind === "agent") navigation.openAgent(id, over.chatSessionId, target, over.origin)
      else if (target) navigation.openAgent(id, shown, target, over === undefined ? "chat" : "card")
      else navigation.openCard(id, shown)
    },
    control(id, kind) {
      const key = kind === "stop" ? actionKey("stop", id) : controlActionKey(kind, id)
      void host.actions.run(key, async () => {
        const result = await host.connection.dispatch({ type: `workflow.${kind}`, workflowId: id })
        if ("ok" in result && !result.ok) throw new Error(result.error)
        if ("interrupted" in result && !result.interrupted && result.reason) throw new Error(result.reason)
        const notice = "ok" in result ? resumeNotice(result) : undefined
        if (notice) host.report("info", notice)
      })
    },
  }
  return {
    provide: children => <WorkflowsProvider value={context}>{children()}</WorkflowsProvider>,
    header: () => <Show when={shownAgent()}><AgentHeader agent={agent} place={headerPlace()} back={navigation.back} move={navigation.move} history={navigation.history} /></Show>,
    headerPlace,
    surface: () => <>
      <Show when={cardRun()}>{id =>
        <WorkflowCardScreen workflowId={id()} reading={reading} covered={navigation.place()?.kind === "agent"} onRetry={retryPlan} onOpen={target => context.open(id(), target)} onBack={navigation.back} />
      }</Show>
      <Show when={sessionless()}>
        <div class="workflow-agent-sessionless">
          <ReadingView quiet of={reading().plan} what="this workflow's plan" remark="workflow-agent-empty" onRetry={retryPlan}>{() =>
            <Show when={failure()} fallback={<p class="workflow-agent-empty">{navigation.model()?.emptyText ?? "The transcript of this agent is unavailable."}</p>}>{failed => <AgentFailure failure={failed()} />}</Show>
          }</ReadingView>
        </div>
      </Show>
    </>,
    transcriptEnd: () => <Show when={!sessionless() && failure()}>{failed => <AgentFailure failure={failed()} />}</Show>,
    coversConversation: () => visible()?.kind === "card" || sessionless(),
    input: createMemo(() => agentInput(reading(), visible(), navigation.model(), selectedRow(), retryPlan)),
    openUri(uri) {
      const link = parseWorkflowLink(uri)
      if (!link) return false
      context.open(link.workflowId, link.agent === undefined ? undefined : { agentNodeId: link.agent, follow: true })
      return true
    },
    openTarget(target) {
      if (target.kind !== "workflow") return false
      context.open(target.workflowId)
      return true
    },
    rowActions(row, wanted) {
      const id = createMemo(() => { const { target } = row(); return wanted() && target?.kind === "workflow" ? target.workflowId : undefined })
      const running = createMemo(() => row().status === "running")
      const [rowReading, setRowReading] = createSignal<WorkflowReading>(NO_READING)
      createEffect(() => {
        const followed = id()
        if (followed === undefined) setRowReading(NO_READING)
        else onCleanup(inspections.subscribe(followed, setRowReading, { kind: "card", status: running() ? "active" : "paused", hasChoices: false }))
      })
      return () => {
        const workflow = id()
        const { detail, plan } = rowReading()
        // Only the plan says that an agent failed, so a running workflow's actions wait for it and none joins an open menu.
        if (workflow === undefined || !detail || (running() && plan.kind !== "ready" && plan.kind !== "failed")) return undefined
        return workflowControls(context, workflow, workflowCardControls(detail, running(), !running(), planOf(rowReading())))
      }
    },
    move: direction => visible()?.kind === "agent" && navigation.move(direction),
    back: navigation.back,
    reveal: navigation.reveal,
    command(command) {
      if (command.type !== "interruptWorkflow") return false
      const id = workflowId()
      if (id) context.control(id, "interrupt")
      return true
    },
    initialMessageLabel: block => {
      if (visible()?.kind !== "agent" || block.injected) return undefined
      const model = navigation.model()
      return model ? workflowBriefLine(model, block) : "Request"
    },
    block: { matches: block => block.kind === "agentGroup" && block.containerKind === "workflow", render: props => <WorkflowActivity {...props} /> },
  }
}

export const workflowsWeb: WebModule = { id: "workflows", createClient }
