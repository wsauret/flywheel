import { createEffect, createMemo, createSignal, Index, on, onCleanup, Show, untrack } from "solid-js"
import { parseWorkflowLink } from "../../../../src/protocol/client/session/session-links.js"
import { workflowCard, workflowCardChoice, workflowCardCut, workflowCardHeaderParts, workflowCardNotice, workflowCardSettled, workflowPlanAbsence, workflowRunConfigurable } from "../../../../src/protocol/client/work/workflow/workflow-card.js"
import { childCardFinal, workflowCardControls, workflowResumeBesideTitle } from "../../../../src/protocol/client/work/session-controls.js"
import { workflowOutline } from "../../../../src/protocol/client/work/workflow/workflow-outline.js"
import { workflowAgentOpenTarget } from "../../../../src/protocol/client/work/workflow/workflow-agent.js"
import { workflowAgentRecord } from "../../../../src/protocol/client/work/workflow/workflow-model-settings.js"
import type { BlockProps } from "../../app/transcript/blocks/blocks.js"
import { WORKFLOW_TEXT_GLYPH } from "../../app/controls/icons.js"
import { RowTime } from "../../app/transcript/reading/row-time.js"
import { actionKey, controlActionKey } from "../../client/action-key.js"
import { WORKFLOW_CONTROL_TITLES, WorkflowCard } from "./card.js"
import { useWorkflows } from "./context.js"
import type { WorkflowReading } from "./inspection.js"
import { workflowSurfaceReads } from "../../../../src/protocol/client/work/workflow/workflow-surface.js"
import { agentGroupInFlight } from "../../../../src/protocol/client/work/agent-group-summary.js"
import { CARD_ACTION_COPY, CardActionHeader, type CardAction } from "../../app/transcript/blocks/agents/card-action-header.js"
import { childCancelRequest } from "../../app/controls/child-cancel.js"

/** Workflow cards read passive run cursors, never a session detail or transcript. */
export function WorkflowActivity(props: BlockProps) {
  const client = useWorkflows()
  const block = () => props.block.kind === "agentGroup" ? props.block : undefined
  const workflowId = createMemo(() => parseWorkflowLink(block()?.linkUri)?.workflowId)
  // A forked chat's copy follows no run (ARCH-SESSIONS-057): its block is all it draws.
  const ownRun = createMemo(() => block()?.copied ? undefined : workflowId())
  const [reading, setReading] = createSignal<WorkflowReading>({ detail: undefined, view: undefined, live: [] })
  const key = () => JSON.stringify([props.sessionId, block()?.id])
  const choices = () => client.choices(key())
  const surface = createMemo(() => ({ kind: "card" as const, status: block()?.status ?? "completed", hasChoices: choices() !== undefined, agentModels: workflowRunConfigurable(block()?.status ?? "completed") }),
    undefined, { equals: (before, after) => {
      const a = workflowSurfaceReads(before)
      const b = workflowSurfaceReads(after)
      return a.view === b.view && a.detail === b.detail && a.live === b.live
    } })
  createEffect(on(ownRun, id => {
    if (id === undefined) return
    const subscription = client.subscribe(id, setReading, untrack(surface))
    onCleanup(subscription)
    createEffect(on(surface, demand => subscription.update(demand), { defer: true }))
  }))
  const [now, setNow] = createSignal(Date.now())
  const active = createMemo(() => { const current = block(); return current !== undefined && agentGroupInFlight(current) })
  createEffect(() => {
    if (!active()) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  })
  const outline = createMemo(() => {
    const view = reading().view
    return view?.attemptsStatus === "loaded" ? workflowOutline(view, workflowCardCut(block()?.status ?? "completed"), reading().live, reading().detail ?? undefined) : undefined
  })
  const card = createMemo(() => {
    const current = block()
    const plan = outline()
    return current && plan && (active() || choices() !== undefined)
      ? workflowCard(plan, { settled: workflowCardSettled(current.status), choices: choices() })
      : current?.card
  })
  const agents = createMemo(() => new Map(outline()?.phases.flatMap(phase => phase.agents.map(agent => [agent.agentNodeId, agent] as const))))
  const sessions = createMemo(() => new Map([...agents()].flatMap(([agentNodeId, agent]) => agent.sessionId === undefined ? [] : [[agentNodeId, agent.sessionId] as const])))
  // The pair of each agent that has not started, from its run's settings.
  const pendingModel = (agentNodeId: string) => client.models.pendingLabel(reading().detail, agents().get(agentNodeId)?.definitionId)
  const roles = untrack(() => props.roleAssignments)
  const controls = () => {
    const status = block()?.status ?? "completed"
    return workflowCardControls(workflowSurfaceReads(surface()).detail && !childCardFinal(status) ? reading().detail : undefined, active(), status === "paused", reading().view)
  }
  const open = () => { const id = workflowId(); if (id !== undefined) client.open(id) }
  const parts = () => { const current = block(); return current ? workflowCardHeaderParts(current, now()) : [] }
  const actions = (): readonly CardAction[] => {
    const admitted = controls()
    const result: CardAction[] = []
    if (admitted.primary) {
      const kind = admitted.primary
      result.push({ kind, ...CARD_ACTION_COPY[kind], title: WORKFLOW_CONTROL_TITLES[kind],
        busyKey: controlActionKey(kind, workflowId() ?? ""), run: () => { const id = workflowId(); if (id) client.control(id, kind) } })
    }
    if (admitted.resumeBeside) result.push({ kind: "resume", ...CARD_ACTION_COPY.resume, title: workflowResumeBesideTitle(admitted.resumeBeside),
      busyKey: controlActionKey("resume", workflowId() ?? ""), run: () => { const id = workflowId(); if (id) client.control(id, "resume") } })
    if (admitted.stop) result.push({ kind: "stop", ...CARD_ACTION_COPY.stop, title: WORKFLOW_CONTROL_TITLES.stop,
      busyKey: actionKey("stop-tool", block()?.toolUseId ?? ""), run: () => {
        // Another chat can open before the person answers.
        const current = block()
        const parentSessionId = props.sessionId
        if (current) void client.host.confirm(childCancelRequest(current.label, { kind: "workflow", interruptible: admitted.primary === "interrupt" })).then(confirmed => { if (confirmed) props.onTerminateBackground(parentSessionId, current.toolUseId) })
      } })
    return result
  }
  return <Show when={block()}>{current => <div class="block agent-group-block chain">
    <RowTime timestamp={current().timestamp} />
    <CardActionHeader class="workflow-head" actions={actions()} working={props.working}>
      <button class="disclosure" classList={{ static: workflowId() === undefined }} title={workflowId() === undefined ? undefined : "Open this workflow"} onClick={open}>
        <span class="chevron"><span class="marker-dot" classList={{ live: active() }} /></span>
        <span class="agent-group-summary workflow-summary"><span class="tool-title"><span class="workflow-glyph">{WORKFLOW_TEXT_GLYPH} </span>{current().label}</span>
          <span class="tool-detail workflow-header-parts"><Index each={parts()}>{(part, index) => <span classList={{ [`tone-${part().tone}`]: part().tone !== "muted" }}>{index > 0 ? " · " : ""}{part().text}</span>}</Index></span>
        </span><Show when={workflowId() !== undefined}><span class="agent-open">{"\u2197"}<span class="control-word"> Open</span></span></Show>
      </button>
    </CardActionHeader>
    <Show when={card()}>{shown => <WorkflowCard card={shown()} outline={outline()} status={current().status} live={reading().live} choices={choices()} copy={current().copied ? { linked: workflowId() !== undefined } : undefined} now={now} sessions={sessions()} roles={roles} pendingModel={pendingModel}
      notice={workflowCardNotice(reading().detail, current(), shown())} onOpen={workflowId() === undefined ? undefined : open} onAction={action => {
        const id = workflowId()
        if (id === undefined) return
        if (action.kind === "agent") client.open(id, workflowAgentOpenTarget(action))
        else if (action.kind === "configure") { const view = reading().view; client.configure(id, view?.attemptsStatus === "loaded" ? workflowAgentRecord(view.tree, action.agentNodeId) : undefined) }
        else client.choose(key(), workflowCardChoice(choices(), action, card(), current().status))
      }} />}</Show>
    <Show when={workflowPlanAbsence(reading().detail, { ...current(), card: card() })}>{absence => <div class="group-loading" classList={{ "plan-notice": absence().notice }}>{absence().text}</div>}</Show>
  </div>}</Show>
}
