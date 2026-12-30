import { createEffect, createMemo, createSignal, Index, onCleanup, Show, untrack, type Accessor, type JSX } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { workflowAgentBand, workflowAgentHeaderDrops, workflowAgentLine, type WorkflowAgentFailure, type WorkflowAgentHeaderDrop, type WorkflowAgentLine, type WorkflowAgentModel } from "../../../../../src/protocol/client/work/workflow/workflow-agent.js"
import { workflowOutline } from "../../../../../src/protocol/client/work/workflow/workflow-outline.js"
import { workflowRunName } from "../../../../../src/protocol/client/work/workflow/workflow-card.js"
import { sessionControls, type ControlRow } from "../../../../../src/protocol/client/work/session-controls.js"
import { workflowAgentAddress } from "../../../../../src/protocol/client/work/workflow/workflow-addresses.js"
import type { ConversationInput, WebModuleClientHost } from "../../../web-module-client.js"
import { summaryOf } from "../../../client/session/view-state.js"
import { createSessionReading } from "../../../app/transcript/blocks/agents/session-reading.js"
import { sessionServingLabel, type RoleAssignmentView } from "../../../../../src/protocol/auth/role-protocol-types.js"
import { WORKFLOW_TEXT_GLYPH } from "../../../app/controls/icons.js"
import { WorkflowPlanChits } from "../card.js"
import { workflowCut, type WorkflowPlace } from "../navigation.js"
import { planOf, type WorkflowReading } from "../inspection.js"
import { hold, IDLE, READING, shownOf, type Held } from "../../../../../src/protocol/client/reading.js"
import "../../../styles/workflow-agent-header.css"

function HeaderPart(props: { readonly sep: "" | "·" | "›"; readonly class: string; readonly title?: string; readonly children: JSX.Element }) {
  return <span class={`workflow-agent-part-item ${props.class}`} title={props.title}><span class="workflow-agent-sep" aria-hidden="true">{props.sep}</span>{props.children}</span>
}
type AgentPlace = Extract<WorkflowPlace, { kind: "agent" }>
type AgentDrop = WorkflowAgentHeaderDrop<"agent">
const NO_DROPS: ReadonlySet<AgentDrop> = new Set()
const measurers = new WeakMap<Document, CanvasRenderingContext2D | null>()
function agentLineDrops(element: HTMLElement, line: WorkflowAgentLine): ReadonlySet<AgentDrop> {
  const width = element.clientWidth
  const host = element.ownerDocument.defaultView
  if (!measurers.has(element.ownerDocument)) measurers.set(element.ownerDocument, element.ownerDocument.createElement("canvas").getContext("2d"))
  const context = measurers.get(element.ownerDocument)
  if (!Number.isFinite(width) || width <= 0 || !host || !context) return NO_DROPS
  const style = host.getComputedStyle(element)
  const measure = (text: string, weight = style.fontWeight) => {
    context.font = style.fontSize ? [style.fontStyle, weight, style.fontSize, style.fontFamily].join(" ") : style.font
    return Math.ceil(context.measureText(text).width)
  }
  const sep = 2 * measure("0")
  const side = (widths: readonly number[]) => widths.length === 0 ? 0 : widths.reduce((sum, part) => sum + sep + part, -sep)
  // oxlint-disable-next-line unicorn/prefer-number-coercion -- boundary: a computed CSS length carries a unit suffix that only parseFloat skips
  const gap = Number.parseFloat(style.columnGap) || 0
  return workflowAgentHeaderDrops("agent", dropped => side([
    ...(line.phase === undefined ? [] : [measure(line.phase)]),
    ...(line.name === undefined ? [] : [measure(line.name, "600")]),
    ...line.how.filter(part => !dropped.has(part.kind)).map(part => measure(part.text)),
  ]) + gap + side(line.facts.filter(part => part.kind === "state" || !dropped.has(part.kind)).map(part => measure(part.text))) <= width)
}

/** Why the agent failed: the whole reason in the error color, and under it
 *  the provider's own text in muted text. Both wrap. */
export function AgentFailure(props: { readonly failure: WorkflowAgentFailure }) {
  return <div class="workflow-agent-failure">
    <p class="workflow-agent-failure-reason">{props.failure.reason}</p>
    <Show when={props.failure.providerDetail}>{detail => <p class="workflow-agent-failure-detail">{detail()}</p>}</Show>
  </div>
}

/** Whether `place` shows an earlier run of its agent. The session of the last
 *  attempt is not one while a new attempt waits for its own. */
function showsEarlierRun(place: AgentPlace, model: WorkflowAgentModel | undefined): boolean {
  return place.target.historySessionId !== undefined && place.target.historySessionId !== model?.shownSessionId
}

/** Workflow chrome only. Transcript, status, models, and input belong to the selected session. */
export function AgentHeader(props: {
  readonly host: WebModuleClientHost
  readonly place: Accessor<AgentPlace>
  readonly reading: Accessor<WorkflowReading>
  readonly model: Accessor<WorkflowAgentModel | undefined>
  readonly back: () => void
  readonly move: (direction: 1 | -1) => void
  readonly history: (sessionId: string | undefined) => void
}) {
  const state = props.host.state
  /** The agent's own session, which the view shows, or undefined while the agent has none. */
  const shownSession = () => props.place().target.historySessionId ?? props.model()?.shownSessionId
  // Each view names its session, because the reading moves to another session only after the memo below has run.
  const roles = createSessionReading(shownSession, untrack(() => {
    const { roleAssignments, subscribeRoleAssignments } = state()
    return {
      get: (sessionId: string) => ({ sessionId, view: roleAssignments(sessionId) }),
      subscribe: (sessionId: string, listener: (of: { readonly sessionId: string; readonly view: RoleAssignmentView | undefined } | undefined) => void) =>
        subscribeRoleAssignments(sessionId, view => listener({ sessionId, view })),
    }
  }))
  // The label of one agent stays while the session of its new attempt is read. Another agent's never stands in.
  const seat = createMemo<{ readonly agent: string | undefined; readonly label: Held<string | undefined> }>((shown) => {
    const agent = props.model()?.agentNodeId
    const sessionId = shownSession()
    const answer = roles()
    const reading = answer?.view === undefined || answer.sessionId !== sessionId ? READING : { kind: "ready" as const, value: sessionServingLabel(answer.view) }
    return { agent, label: hold(shown.agent === agent ? shown.label : IDLE, sessionId, reading) }
  }, { agent: undefined, label: IDLE })
  const band = createMemo(() => {
    const reading = props.reading()
    const plan = planOf(reading)
    const parent = summaryOf(state(), props.place().chatSessionId)
    return workflowAgentBand(props.place().origin, { chat: parent?.title || "Session", workflow: workflowRunName(plan, reading.detail?.title) },
      plan && workflowOutline(plan, workflowCut(reading), reading.live))
  })
  const [now, setNow] = createSignal(Date.now())
  const clockRuns = createMemo(() => props.model()?.running === true)
  createEffect(() => {
    if (!clockRuns()) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    onCleanup(() => clearInterval(timer))
  })
  const line = createMemo(() => workflowAgentLine(props.model(), shownOf(seat().label), now()))
  const [element, setElement] = createSignal<HTMLElement>()
  const [resized, setResized] = createSignal(0)
  createEffect(() => {
    const target = element()
    const Observer = target?.ownerDocument.defaultView?.ResizeObserver
    if (!target || !Observer) return
    const observer = new Observer(() => setResized(value => value + 1))
    observer.observe(target)
    onCleanup(() => observer.disconnect())
  })
  const dropped = createMemo(() => { resized(); const target = element(); return target ? agentLineDrops(target, line()) : NO_DROPS })
  return <div class="workflow-agent-chrome">
    <div class="workflow-agent-band">
      <span class="workflow-agent-names">
        <button class="workflow-agent-back" title={`Back to ${band().back}`} onClick={props.back}>{`‹ ${band().back}`}</button>
        <span class="workflow-agent-workflow-name" title={band().name}><span class="workflow-glyph" aria-hidden="true">{`${WORKFLOW_TEXT_GLYPH} `}</span>{band().name}</span>
      </span>
      <Show when={band().progress}>{progress => <span class="workflow-agent-progress" role="progressbar" aria-valuemin={0} aria-valuemax={progress().counts.total} aria-valuenow={progress().counts.done} aria-label="Workflow progress">
        <span class="workflow-agent-drops"><span class="workflow-agent-drops-anchor" /><WorkflowPlanChits counts={progress().counts} /></span>
        <span class="workflow-agent-parts workflow-agent-count"><Index each={progress().label}>{(part, index) => <HeaderPart sep={index === 0 ? "" : "·"} class={`workflow-card-bar-part tone-${part().tone}`}>{part().text}</HeaderPart>}</Index></span>
      </span>}</Show>
    </div>
    <div class="workflow-agent-header">
      <p class="workflow-agent-line" ref={setElement}>
        <span class="workflow-agent-parts workflow-agent-who">
          <Show when={line().phase}>{phase => <HeaderPart sep="" class="workflow-agent-phase">{phase()}</HeaderPart>}</Show>
          <Show when={line().name}>{name => <HeaderPart sep={line().phase === undefined ? "" : "›"} class="workflow-agent-name" title={props.model()?.name}>{name()}</HeaderPart>}</Show>
          <Key each={line().how.filter(part => !dropped().has(part.kind))} by="kind">{part => <HeaderPart sep="·" class={`workflow-agent-part part-${part().kind}`}>{part().text}</HeaderPart>}</Key>
        </span>
        <span class="workflow-agent-parts workflow-agent-facts"><Key each={line().facts.filter(part => part.kind === "state" || !dropped().has(part.kind))} by="kind">{(part, index) =>
          <HeaderPart sep={index() === 0 ? "" : "·"} class={`workflow-agent-part part-${part().kind}${part().kind === "state" ? ` agent-${props.model()?.state ?? ""}` : ""}`}>{part().text}</HeaderPart>
        }</Key></span>
      </p>
      <span class="workflow-agent-controls">
        <Show when={props.model()}>{model => <>
          <button class="workflow-agent-next" title="Open the previous agent of the workflow ([)" aria-label="Previous agent" aria-keyshortcuts="[" onClick={() => props.move(-1)}>
            <span class="control-word">Previous agent</span><span class="workflow-agent-compact" aria-hidden="true">‹</span>
          </button>
          <span class="workflow-agent-compact workflow-agent-position" aria-hidden="true">{model().position}</span>
          <button class="workflow-agent-next" title="Open the next agent of the workflow (])" aria-label={model().next} aria-keyshortcuts="]" onClick={() => props.move(1)}>
            <span class="control-word">{model().next}</span><span class="workflow-agent-compact" aria-hidden="true">›</span>
          </button>
        </>}</Show>
        <Key each={props.model()?.history} by="sessionId">{(past, index) => <button class="workflow-agent-next" onClick={() => props.history(past().sessionId)}>{`Earlier run ${index() + 1}`}</button>}</Key>
        <Show when={showsEarlierRun(props.place(), props.model())}><button class="workflow-agent-next" onClick={() => props.history(undefined)}>Latest run</button></Show>
      </span>
    </div>
  </div>
}

/** The input of an agent's view. It stays while the agent's row is read, or while a new attempt of the agent waits to
 *  start, and it sends nothing then. It hides as soon as the row or the workflow says that the agent takes no message.
 *  `retry` reads the plan again. */
export function agentInput(reading: WorkflowReading, place: WorkflowPlace | undefined, model: WorkflowAgentModel | undefined, row: ControlRow | undefined, retry: () => void): ConversationInput | undefined {
  if (place?.kind !== "agent") return undefined
  const plan = planOf(reading)
  const address = model && plan ? workflowAgentAddress(plan, model, workflowCut(reading)) : undefined
  const waiting = row === undefined || model?.sessionId === undefined
  // The live value names an activity of each agent that a runner holds, and of no other.
  const statusDue = reading.live.some(agent => agent.sessionId === model?.shownSessionId && (agent.runtimeActivity ?? agent.activity) !== undefined)
  const agentOf = (sessionId: string) => plan?.attempts.findLast(attempt => attempt.sessionId === sessionId)?.agentNodeId
  return {
    placeholder: address?.placeholder ?? "This agent is read-only", wordsOnly: true, waiting, statusDue, source: { reading: reading.plan, retry },
    hidden: showsEarlierRun(place, model) || model?.shownSessionId === undefined || address === undefined || (!waiting && !sessionControls(row).message),
    // A failed agent that runs again continues in its session, so the newest attempt decides.
    finished: sessionId => plan?.attempts.findLast(attempt => attempt.sessionId === sessionId)?.status === "completed",
    continues: (left, next) => !showsEarlierRun(place, model) && agentOf(left) !== undefined && agentOf(left) === agentOf(next),
  }
}
