import { createEffect, createMemo, createSignal, onCleanup, Show, untrack, type Accessor } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { LoadedWorkflowView } from "../../../../../src/protocol/session/workflow-view-protocol-types.js"
import { formatCostSplit, formatElapsed } from "../../../../../src/protocol/client/format.js"
import { activeTimeMs } from "../../../../../src/protocol/client/work/session-time.js"
import { childCardFinal, workflowCardControls, workflowResumeBesideTitle, workflowResumeTitle } from "../../../../../src/protocol/client/work/session-controls.js"
import { workflowCard, workflowCardChoice, workflowCardNotice, workflowCardSettled, workflowRunConfigurable, workflowRunName, workflowRunState, type WorkflowCardChoices } from "../../../../../src/protocol/client/work/workflow/workflow-card.js"
import { workflowOutline } from "../../../../../src/protocol/client/work/workflow/workflow-outline.js"
import { workflowAgentOpenTarget } from "../../../../../src/protocol/client/work/workflow/workflow-agent.js"
import { workflowAgentRecord } from "../../../../../src/protocol/client/work/workflow/workflow-model-settings.js"
import { actionKey, controlActionKey } from "../../../client/action-key.js"
import type { WorkflowAgentViewTarget } from "../navigation.js"
import { WORKFLOW_CONTROL_TITLES, WorkflowCard } from "../card.js"
import { childCancelRequest } from "../../../app/controls/child-cancel.js"
import { Icon, ICONS } from "../../../app/controls/icons.js"
import { CARD_ACTION_COPY, CardActionButton, createCardActionMenu, type CardAction } from "../../../app/transcript/blocks/agents/card-action-header.js"
import { useWorkflows } from "../context.js"
import type { WorkflowReading } from "../inspection.js"
import type { WorkflowDetail } from "../../../../../src/protocol/modules/workflows.js"

/** The run's cost as the terminal's header splits it, without a part that
 *  rounds to no cent, and nothing while the totals still load. */
function runCost(run: WorkflowDetail | undefined): string {
  if (run === undefined || run.totalsLoading) return ""
  const cents = (usd: number) => usd < 0.005 ? 0 : usd
  const billed = cents(run.totals.totalBilledCost)
  return formatCostSplit(billed + cents(run.totals.totalCost - run.totals.totalBilledCost), billed)
}

/** A workflow's full-size card: its whole plan, in place of a transcript,
 *  in the pane of the selected workflow. The header names the workflow, its
 *  way back to the session, its state, time, and cost, and the actions its
 *  row admits: Interrupt, Resume, or Restart, then the others. A narrow
 *  header takes two lines and moves the others into its `⋯` menu
 *  (PI-INTERACTION-169). Every phase follows in run order, with every agent of an
 *  expanded phase in item order, and the plan bar stays at the foot of the
 *  scroller. The card is one tree that the keys move through; a selection
 *  of an agent opens its agent view. */
export function WorkflowCardScreen(props: {
  /** The workflow's view, or undefined when its plan is unavailable, such
   *  as saved progress that cannot be read. The header, its controls, and
   *  the notice still show, so Restart stays in reach. */
  readonly view: Accessor<LoadedWorkflowView | undefined>
  /** Opens an agent's view over the card. */
  readonly onOpen: (target: WorkflowAgentViewTarget) => void
  readonly workflowId: string
  readonly reading: Accessor<WorkflowReading>
  readonly onBack: () => void
}) {
  const client = useWorkflows()
  const sessionId = () => props.workflowId
  const row = () => props.reading().detail
  const live = () => props.reading().live
  const run = createMemo(() => workflowRunState(props.view()?.state, row(), live()))
  const parked = () => run().parked
  const status = () => run().status
  const stateWord = () => run().label
  const outline = createMemo(() => { const view = props.view(); return view === undefined ? undefined : workflowOutline(view, stateWord(), live(), row() ?? undefined) })
  const [choices, setChoices] = createSignal<WorkflowCardChoices>()
  const card = createMemo(() => {
    const folded = outline()
    const chosen = choices()
    return folded === undefined ? undefined : workflowCard(folded, { settled: workflowCardSettled(status()), size: "full", ...(chosen === undefined ? {} : { choices: chosen }) })
  })
  const sessions = createMemo(() => new Map(outline()?.phases.flatMap(phase =>
    phase.agents.flatMap(agent => agent.sessionId === undefined ? [] : [[agent.agentNodeId, agent.sessionId] as const]))))
  const agents = createMemo(() => new Map(outline()?.phases.flatMap(phase => phase.agents.map(agent => [agent.agentNodeId, agent] as const))))
  // The pair of each agent that has not started, from the run's settings.
  const pendingModel = (agentNodeId: string) => client.models.pendingLabel(row(), agents().get(agentNodeId)?.definitionId)
  const roles = untrack(() => ({ get: client.host.state().roleAssignments, subscribe: client.host.state().subscribeRoleAssignments }))

  // The selected line. With none chosen yet, the phase that runs, else the
  // first phase.
  const [chosenKey, setChosenKey] = createSignal<string>()
  const selected = () => chosenKey() ?? (() => {
    const phases = outline()?.phases ?? []
    const running = phases.find(({ state: phase }) => phase === "running" || phase === "parked") ?? phases[0]
    return running === undefined ? undefined : `phase:${running.key}`
  })()

  // The time ticks while the run goes on.
  const [now, setNow] = createSignal(Date.now())
  createEffect(() => {
    if (status() !== "active") return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  })
  const stateText = () => { const word = stateWord() ?? ""; return `${word.slice(0, 1).toUpperCase()}${word.slice(1)}` }
  const time = createMemo(() => {
    // The time the workflow worked, as its inline card and the terminal
    // count it: an interrupt adds none.
    const detail = row()
    const elapsed = detail ? activeTimeMs(detail.durationMs, detail.streamingStartedAt, now()) : 0
    return elapsed >= 1000 ? formatElapsed(elapsed) : ""
  })
  const cost = createMemo(() => runCost(row()))
  const name = () => workflowRunName(props.view(), row()?.title)
  // A final run offers nothing, whatever an older held row still admits.
  const controls = () => workflowCardControls(childCardFinal(status()) ? undefined : row(), false, parked(), props.view())
  const working = (key: string) => client.host.actions.working(key)
  const primary = (): CardAction | undefined => {
    const kind = controls().primary
    return kind && { kind, ...CARD_ACTION_COPY[kind], title: kind === "resume" ? workflowResumeTitle(props.view()?.state) : WORKFLOW_CONTROL_TITLES[kind],
      busyKey: controlActionKey(kind, sessionId()), run: () => client.control(sessionId(), kind) }
  }
  /** The actions beside the main one: buttons where the header has room, and
   *  the rows of its menu where it has none. */
  const others = createMemo((): readonly CardAction[] => {
    const { resumeBeside, stop } = controls()
    const result: CardAction[] = []
    if (resumeBeside) result.push({ kind: "resume", ...CARD_ACTION_COPY.resume, title: workflowResumeBesideTitle(resumeBeside),
      busyKey: controlActionKey("resume", sessionId()), run: () => client.control(sessionId(), "resume") })
    if (stop) result.push({ kind: "stop", ...CARD_ACTION_COPY.stop, title: WORKFLOW_CONTROL_TITLES.stop, busyKey: actionKey("stop", sessionId()), run: () => {
      // The card can show another workflow before the person answers.
      const workflowId = sessionId()
      void client.host.confirm(childCancelRequest(name())).then(confirmed => { if (confirmed) client.control(workflowId, "stop") })
    } })
    if (workflowRunConfigurable(status())) result.push({ kind: "models", word: "Models", meaning: "Choose each agent's model.",
      title: "Choose the model and effort of each agent of this workflow", run: () => client.configure(sessionId()) })
    return result
  })
  let menuRoot!: HTMLDivElement
  const menu = createCardActionMenu({ get actions() { return others() }, working, root: () => menuRoot })

  return (
    <div class="workflow-card-screen">
      <div class="workflow-card-screen-head">
        <div class="workflow-card-screen-title">
          <button type="button" class="workflow-agent-back" aria-label="Back to session" onClick={props.onBack}>
            <span class="workflow-card-screen-arrow"><Icon path={ICONS.chevronLeft} /></span><span class="control-word">Back to session</span>
          </button>
          <strong>{row() === undefined && props.view() === undefined ? "Loading workflow…" : name()}</strong>
          <Show when={others().length > 0}>
            <div class="workflow-card-screen-menu" ref={element => { menuRoot = element }}>{menu.trigger()}{menu.view()}</div>
          </Show>
        </div>
        <div class="workflow-card-screen-run">
          <span class="workflow-card-screen-stats">
            <span class="workflow-card-screen-state"><span class="workflow-card-screen-word">{stateText()}</span><span>{time()}</span></span>
            <span>{cost()}</span>
          </span>
          <Show when={primary()}>{action => <CardActionButton action={action()} working={working} />}</Show>
          <span class="card-inline-actions"><Key each={others()} by="kind">{action => <CardActionButton action={action()} working={working} />}</Key></span>
        </div>
      </div>
      <div class="workflow-card-screen-scroll">
        <Show when={card() !== undefined && outline() !== undefined ? { card: card()!, outline: outline()! } : undefined} fallback={
          <>
            <Show when={workflowCardNotice(row(), { status: status() }, undefined)}>{(notice) => <div class="workflow-card-notice" role="status">{notice()}</div>}</Show>
            <p class="workflow-agent-empty workflow-card-screen-unavailable">This workflow's plan is unavailable.</p>
          </>
        }>{(shown) => <WorkflowCard
          card={shown().card}
          status={status()}
          live={live()}
          choices={choices()}
          notice={workflowCardNotice(row(), { status: status() }, shown().card)}
          now={now}
          sessions={sessions()}
          roles={roles}
          pendingModel={pendingModel}
          full={{
            outline: shown().outline,
            selected,
            onSelect: setChosenKey,
          }}
          onAction={(action) => {
            switch (action.kind) {
              case "agent": props.onOpen(workflowAgentOpenTarget(action)); return
              case "configure": client.configure(props.workflowId, workflowAgentRecord(props.view()?.tree, action.agentNodeId)); return
              case "phase":
              case "counted": setChoices(workflowCardChoice(choices(), action, shown().card, status()))
            }
          }}
        />}</Show>
      </div>
    </div>
  )
}

