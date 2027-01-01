import { createEffect, createMemo, createSignal, Index, onCleanup, Show, type JSX } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { runnerHoldsAgent, workflowAgentHeaderDrops, type WorkflowAgentFailure, type WorkflowAgentHeaderDrop, type WorkflowAgentLine, type WorkflowAgentModel } from "../../../../../src/protocol/client/work/workflow/workflow-agent.js"
import { sessionControls, type ControlRow } from "../../../../../src/protocol/client/work/session-controls.js"
import { CHIT_SLOTS } from "../../../../../src/protocol/client/work/workflow/workflow-chits.js"
import { workflowAgentAddress } from "../../../../../src/protocol/client/work/workflow/workflow-addresses.js"
import type { ConversationInput } from "../../../web-module-client.js"
import { keptWithPlace, type HeaderPlace } from "../../../app/toolbar/header-place.js"
import { WORKFLOW_TEXT_GLYPH } from "../../../app/controls/icons.js"
import { showsEarlierRun, type WorkflowAgentDescription } from "./agent-description.js"
import { WorkflowChits } from "../card.js"
import { workflowCut, type WorkflowPlace } from "../navigation.js"
import { planOf, type WorkflowReading } from "../inspection.js"
import "../../../styles/workflow-agent-header.css"

function HeaderPart(props: { readonly sep: "" | "·" | "›"; readonly class: string; readonly title?: string; readonly children: JSX.Element }) {
  return <span class={`workflow-agent-part-item ${props.class}`} title={props.title}><span class="workflow-agent-sep" aria-hidden="true">{props.sep}</span>{props.children}</span>
}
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
  return <div class="block system error workflow-agent-failure">
    <p class="workflow-agent-failure-reason">{props.failure.reason}</p>
    <Show when={props.failure.providerDetail}>{detail => <p class="workflow-agent-failure-detail">{detail()}</p>}</Show>
  </div>
}

/** Workflow chrome only, for a wide pane: a narrow one shows the agent in the
 *  session header (PI-INTERACTION-304). Transcript, status, models, and input
 *  belong to the selected session. */
export function AgentHeader(props: {
  readonly agent: WorkflowAgentDescription
  readonly place?: HeaderPlace | undefined
  readonly back: () => void
  readonly move: (direction: 1 | -1) => void
  readonly history: (sessionId: string | undefined) => void
}) {
  const band = () => props.agent.band()
  const place = () => props.place
  const line = keptWithPlace(place, () => props.agent.line())
  const model = keptWithPlace(place, () => props.agent.model())
  const historical = keptWithPlace(place, () => props.agent.historical())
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
        <span class="workflow-agent-drops"><span class="workflow-agent-drops-anchor" /><WorkflowChits counts={progress().counts} slots={CHIT_SLOTS.web.plan} /></span>
        <span class="workflow-agent-parts workflow-agent-count"><Index each={progress().label}>{(part, index) => <HeaderPart sep={index === 0 ? "" : "·"} class={`workflow-card-bar-part tone-${part().tone}`}>{part().text}</HeaderPart>}</Index></span>
      </span>}</Show>
    </div>
    <div class="workflow-agent-header">
      <p class={place()?.updating ? "workflow-agent-line reading-muted" : "workflow-agent-line"} ref={setElement}>
        <span class="workflow-agent-parts workflow-agent-who">
          <Show when={line().phase}>{phase => <HeaderPart sep="" class="workflow-agent-phase">{phase()}</HeaderPart>}</Show>
          <Show when={line().name}>{name => <HeaderPart sep={line().phase === undefined ? "" : "›"} class="workflow-agent-name" title={model()?.name}>{name()}</HeaderPart>}</Show>
          <Key each={line().how.filter(part => !dropped().has(part.kind))} by="kind">{part => <HeaderPart sep="·" class={`workflow-agent-part part-${part().kind}`}>{part().text}</HeaderPart>}</Key>
        </span>
        <span class="workflow-agent-parts workflow-agent-facts"><Key each={line().facts.filter(part => part.kind === "state" || !dropped().has(part.kind))} by="kind">{(part, index) =>
          <HeaderPart sep={index() === 0 ? "" : "·"} class={`workflow-agent-part part-${part().kind}${part().kind === "state" ? ` agent-${model()?.state ?? ""}` : ""}`}>{part().text}</HeaderPart>
        }</Key></span>
      </p>
      <span class="workflow-agent-controls">
        <Show when={model()}>{shown => <>
          <button class="workflow-agent-next" title="Open the previous agent of the workflow ([)" aria-label="Previous agent" aria-keyshortcuts="[" onClick={() => props.move(-1)}>Previous agent</button>
          <button class="workflow-agent-next" title="Open the next agent of the workflow (])" aria-label={shown().next} aria-keyshortcuts="]" onClick={() => props.move(1)}>{shown().next}</button>
        </>}</Show>
        <Key each={model()?.history} by="sessionId">{(past, index) => <button class="workflow-agent-next" disabled={place()?.updating} onClick={() => props.history(past().sessionId)}>{`Earlier run ${index() + 1}`}</button>}</Key>
        <Show when={historical()}><button class="workflow-agent-next" disabled={place()?.updating} onClick={() => props.history(undefined)}>Latest run</button></Show>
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
  const statusDue = runnerHoldsAgent(reading.live, model?.shownSessionId)
  const agentOf = (sessionId: string) => plan?.attempts.findLast(attempt => attempt.sessionId === sessionId)?.agentNodeId
  return {
    placeholder: address?.placeholder ?? "This agent is read-only", wordsOnly: true, waiting, statusDue, source: { reading: reading.plan, retry },
    hidden: showsEarlierRun(place, model) || model?.shownSessionId === undefined || address === undefined || (!waiting && !sessionControls(row).message),
    // A failed agent that runs again continues in its session, so the newest attempt decides.
    finished: sessionId => plan?.attempts.findLast(attempt => attempt.sessionId === sessionId)?.status === "completed",
    continues: (left, next) => !showsEarlierRun(place, model) && agentOf(left) !== undefined && agentOf(left) === agentOf(next),
  }
}
