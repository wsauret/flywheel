import { createEffect, createMemo, mapArray, on, Index, Match, Show, Switch, type Accessor, type JSX } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import type { FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import { workflowResumeBesideTitle, type WorkflowCardControls, type WorkflowControl } from "../../../../src/protocol/client/work/session-controls.js"
import { CARD_ACTION_COPY, type CardAction } from "../../app/work/card-action-header.js"
import { controlActionKey } from "../../client/action-key.js"
import type { WorkflowsClient } from "./context.js"
import { CHIT_SLOTS, workflowChits, type WorkflowUnitCounts } from "../../../../src/protocol/client/work/workflow/workflow-chits.js"
import { workflowCardLines, workflowCardSettled, workflowCardTime, workflowPhaseCount, type WorkflowAgentDetail, type WorkflowCardChoices, type WorkflowCardCopy, type WorkflowCardLine } from "../../../../src/protocol/client/work/workflow/workflow-card.js"
import { workflowAgentGlyph, workflowPhaseTitle, workflowResultCount, type WorkflowOutline } from "../../../../src/protocol/client/work/workflow/workflow-outline.js"
import { workflowSeatRoleText } from "../../../../src/protocol/client/work/workflow/workflow-agent.js"
import type { WorkflowAgentLive } from "../../../../src/protocol/session/workflow-view-protocol-types.js"
import "../../styles/workflow-card.css"
import { keyedRows } from "../../app/controls/keyed-rows.js"
import { focusUnconfirmed } from "../../app/controls/row-focus.js"
import { createSessionReading, type SessionReadingSource } from "../../client/reading/session-reading.js"
import type { RoleAssignmentView } from "../../../../src/protocol/auth/role-protocol-types.js"
import { READING, type Reading } from "../../../../src/protocol/runtime/reading.js"
import { createAgentModelLabels } from "../../../../src/protocol/client/work/workflow/workflow-agent-labels.js"

type AgentGroupBlock = Extract<FrontendOutputBlock, { kind: "agentGroup" }>
type WorkflowCardModel = NonNullable<AgentGroupBlock["card"]>
type PhaseLine = Extract<WorkflowCardLine, { kind: "phase" }>
type AgentLine = Extract<WorkflowCardLine, { kind: "agent" }>
type CountedLine = Extract<WorkflowCardLine, { kind: "counted" }>
type BarLine = Extract<WorkflowCardLine, { kind: "bar" }>
type TextLine = Extract<WorkflowCardLine, { kind: "notice" | "fold" }>

/** The class of a line of words: the one notice, or a fold of phases in the
 *  tone of what it folds. */
function textClass(line: TextLine, hasNext: boolean): string {
  switch (line.kind) {
    case "notice": return "workflow-card-notice"
    case "fold": return `workflow-card-fold tone-${line.tone}${hasNext && line.tone === "muted" ? " wide-only" : ""}`
  }
}

/** What each control of a whole workflow does, at both sizes of its card. */
export const WORKFLOW_CONTROL_TITLES = {
  interrupt: "Interrupt every agent of this workflow. Resume continues them.",
  resume: "Continue this workflow with no new message.",
  restart: "Run this workflow again from its recorded request.",
  stop: "Cancel this workflow for good. It cannot resume.",
} satisfies { readonly [Control in WorkflowControl | "stop"]: string }

/** The admitted controls of a whole workflow except Cancel, on its card and in the agents list. */
export function workflowControls(client: Pick<WorkflowsClient, "control">, workflowId: string, { primary, resumeBeside }: Omit<WorkflowCardControls, "stop">): readonly CardAction[] {
  const control = (kind: NonNullable<WorkflowCardControls["primary"]>, title: string): CardAction =>
    ({ kind, ...CARD_ACTION_COPY[kind], title, busyKey: controlActionKey(kind, workflowId), run: () => client.control(workflowId, kind) })
  return [
    ...(primary === undefined ? [] : [control(primary, WORKFLOW_CONTROL_TITLES[primary])]),
    ...(resumeBeside === undefined ? [] : [control("resume", workflowResumeBesideTitle(resumeBeside))]),
  ]
}

/** What a selection of a card line does: open an agent's view, expand or
 *  fold a phase, or list every agent of a phase in place. */
export type WorkflowCardAction =
  | { readonly kind: "agent"; readonly agentNodeId: string; readonly state: AgentLine["state"] }
  /** Opens the run's model settings at the record of an agent that has not started. */
  | { readonly kind: "configure"; readonly agentNodeId: string }
  | { readonly kind: "phase"; readonly key: string }
  | { readonly kind: "counted"; readonly key: string }

/** What the full-size card reads beyond the inline card's input: the
 *  outline that it folded, whose seats its lines name, and the line that the
 *  person chose, which can fold away. */
export interface WorkflowFullCard {
  readonly outline: WorkflowOutline
  readonly chosen: Accessor<string | undefined>
  readonly onSelect: (key: string) => void
}

/** The line that the keys act on. */
interface TreeSelection {
  readonly selected: Accessor<string | undefined>
  /** A line took the focus. */
  readonly focused: (key: string) => void
}

/** The line that holds the selection: the one that the person chose, else the
 *  line of its phase while a fold hides it, else the phase that runs, else the
 *  first one. */
function selectedLine({ outline, chosen }: WorkflowFullCard, shown: ReadonlySet<string>): string | undefined {
  const key = chosen()
  if (key !== undefined) {
    if (shown.has(key)) return key
    const phase = outline.phases.find(candidate => key === `counted:${candidate.key}` || candidate.agents.some(agent => key === `agent:${agent.agentNodeId}`))
    if (phase && shown.has(`phase:${phase.key}`)) return `phase:${phase.key}`
  }
  const phase = outline.phases.find(({ state }) => state === "running" || state === "parked") ?? outline.phases[0]
  return phase && `phase:${phase.key}`
}

/** The key of a line that a person can select on the full-size card. */
function lineKey(line: PhaseLine | AgentLine | CountedLine): string {
  switch (line.kind) {
    case "phase": return `phase:${line.key}`
    case "agent": return `agent:${line.agentNodeId}`
    case "counted": return `counted:${line.phaseKey}`
  }
}

/** What a selection of a line does. A phase of one agent has no agent line,
 *  so on either card its own line acts for its agent: an agent that started
 *  opens, and one that has not started opens the run's model settings at its
 *  record (PI-INTERACTION-170). */
function lineAction(line: PhaseLine | AgentLine | CountedLine): WorkflowCardAction | undefined {
  switch (line.kind) {
    case "phase": return line.toggles ? { kind: "phase", key: line.key } : line.agentNodeId === undefined ? undefined : agentAction({ ...line, agentNodeId: line.agentNodeId })
    case "agent": return agentAction(line)
    case "counted": return line.expands ? { kind: "counted", key: line.phaseKey } : undefined
  }
}

function agentAction(line: Pick<AgentLine, "agentNodeId" | "state" | "opens" | "configures">): WorkflowCardAction | undefined {
  if (line.opens) return { kind: "agent", agentNodeId: line.agentNodeId, state: line.state }
  return line.configures ? { kind: "configure", agentNodeId: line.agentNodeId } : undefined
}

/** A heading keeps its identity when the inline fold moves past its first phase. */
type CardRow =
  | { readonly kind: "heading"; readonly label: string }
  | { readonly kind: "line"; readonly line: TextLine }
  | { readonly kind: "phase"; readonly line: PhaseLine; readonly tree: (AgentLine | CountedLine)[] }

function cardRows(lines: readonly WorkflowCardLine[]): readonly CardRow[] {
  const out: CardRow[] = []
  for (const line of lines) {
    if (line.kind === "bar") continue
    if (line.kind === "agent" || line.kind === "counted") {
      const last = out.at(-1)
      if (last?.kind === "phase") last.tree.push(line)
      continue
    }
    if (line.kind === "phase" && line.sectionStart && line.section) out.push({ kind: "heading", label: line.section })
    out.push(line.kind === "phase" ? { kind: "phase", line, tree: [] } : { kind: "line", line })
  }
  return out
}

const counted = (line: AgentLine | CountedLine): CountedLine | undefined => line.kind === "counted" ? line : undefined
const agentLine = (line: AgentLine | CountedLine): AgentLine | undefined => line.kind === "agent" ? line : undefined
const heading = (row: CardRow) => row.kind === "heading" ? row : undefined
const phaseRow = (row: CardRow) => row.kind === "phase" ? row : undefined
const plainLine = (row: CardRow) => row.kind === "line" ? row.line : undefined

function rowKey(row: CardRow): string {
  switch (row.kind) {
    case "heading": return `heading:${row.label}`
    case "phase": return lineKey(row.line)
    // Both ends of the plan can fold, and the tone names the end that a fold stands for.
    case "line": return row.line.kind === "fold" ? `fold:${row.line.tone}` : row.line.kind
  }
}

/** The attributes of a line that a person can select on the full-size
 *  card: one item of the tree, which the keys move to and focus. */
interface TreeItemAttributes {
  readonly role?: "treeitem"
  readonly "aria-selected"?: boolean
  readonly tabindex?: number
  readonly ref?: (element: HTMLElement) => void
  readonly onFocus?: () => void
}

function treeItem(key: string, tree: TreeSelection | undefined, items: Map<string, HTMLElement>): TreeItemAttributes {
  if (tree === undefined) return {}
  const selected = tree.selected() === key
  return { role: "treeitem", "aria-selected": selected, tabindex: selected ? 0 : -1, ref: (element) => { items.set(key, element) }, onFocus: () => tree.focused(key) }
}

/** The chits of `counts` in `slots`: each takes the colour of its state. */
export function WorkflowChits(props: { readonly counts: WorkflowUnitCounts; readonly slots: number; readonly class?: string }) {
  const chits = createMemo(() => workflowChits(props.counts, props.slots).flatMap(({ tone, chits: count }) => Array.from({ length: count }, () => tone)))
  return (
    <span class={`workflow-chits ${props.class ?? ""}`} aria-hidden="true">
      <Index each={chits()}>{(tone) => <span class={`workflow-chit tone-${tone()}`} />}</Index>
    </span>
  )
}

/** The live outline also names phases outside the inline fold. A stored
 *  summary alone knows only the number of later phases. */
function nextPhases(card: WorkflowCardModel, outline: WorkflowOutline | undefined) {
  const phases = outline?.phases ?? card.phases
  return phases.filter(phase =>
    (phase.state === "queued" || phase.state === "waiting" || phase.state === "conditional")
    && phase.done === 0 && phase.failed === 0
    && ("expanded" in phase
      ? !phase.stop && !(phase.form === "list" && phase.expanded && phase.agents.length === 0)
      : !phase.detail && phase.agentCount !== 0))
}

/** The same head and tree serve inline and full-size cards. */
function PhaseView(props: { readonly line: PhaseLine; readonly upcoming: boolean; readonly tree: readonly (AgentLine | CountedLine)[]; readonly now: Accessor<number>; readonly act: (event: MouseEvent, line: PhaseLine | AgentLine | CountedLine) => void; readonly full: TreeSelection | undefined; readonly items: Map<string, HTMLElement> }) {
  const countOnly = () => {
    const counts = props.line.chits
    return counts && counts.done === counts.total && props.line.detail?.text === workflowResultCount(counts.total) && !props.line.failure
  }
  const content = () => <>
    <span class="workflow-card-head">
      <span class="workflow-card-glyph">{workflowAgentGlyph(props.line.state)}</span>
      <span class="workflow-card-id">{props.line.title}</span>
      <Show when={props.line.toggles}><span class="workflow-card-choice">{props.line.expanded ? " ▾" : " ▸"}</span></Show>
      <span class="workflow-card-chits">{chits()}</span>
    </span>
    <span class="workflow-card-summary">
      <span class="workflow-card-model">{props.line.model ?? ""}</span>
      <span class="workflow-card-placement">{props.line.environment ?? ""}</span>
      <span class={`workflow-card-detail tone-${props.line.detail?.tone ?? "muted"}${countOnly() ? " wide-only" : ""}`}>
        <Show when={props.line.activity} fallback={
          <Show when={props.line.agentNames} fallback={<>{props.line.detail?.text ?? ""}<Show when={props.line.failure}>{failure => <span class="tone-failed">{failure()}</span>}</Show></>}>
            {(names) => <Index each={names()}>{(name, index) => <>{index === 0 ? "" : " · "}<span class="workflow-card-agent-name">{name()}</span></>}</Index>}
          </Show>
        }>{(activity) => <><span class="workflow-card-tool">{activity().name}</span> {activity().detail}</>}</Show>
      </span>
    </span>
    <span class="workflow-card-count" classList={{ "wide-only": !!props.line.chits && props.line.state !== "running" && props.line.state !== "parked" }}>
      {workflowPhaseCount(props.line, CHIT_SLOTS.web.phase)}
    </span>
    <span class="workflow-card-time">{workflowCardTime(props.line, props.now())}</span>
  </>
  const chits = () => <Show when={props.line.chits}>{(counts) =>
    <WorkflowChits counts={counts()} slots={CHIT_SLOTS.web.phase} class="wide-only" />
  }</Show>
  const title = () => props.line.name === props.line.title ? undefined : props.line.name
  const opens = () => lineAction(props.line) !== undefined
  const renderEntry = (entry: Accessor<AgentLine | CountedLine>) => (
            <Switch>
              <Match when={counted(entry())}>
                {(line) => <button type="button" class="workflow-card-agent workflow-card-counted last"
                  aria-disabled={!line().expands || undefined} tabindex={line().expands ? 0 : -1} {...treeItem(lineKey(line()), props.full, props.items)} onClick={(event) => props.act(event, line())}>
                  <span class="workflow-card-branch" />
                  <span class="workflow-card-more wide-only">{line().text}</span>
                  <span class="workflow-card-more phone-only">{line().short}</span>
                </button>}
              </Match>
              <Match when={agentLine(entry())}>
                {(agent) => {
                  const acts = () => lineAction(agent()) !== undefined
                  return <button type="button" class={`workflow-card-agent state-${agent().state}`} classList={{ last: agent().last }}
                    aria-disabled={!acts() || undefined} tabindex={acts() ? 0 : -1}
                    title={agent().configures ? "Choose the model this agent starts with" : undefined}
                    {...treeItem(lineKey(agent()), props.full, props.items)}
                    onClick={(event) => props.act(event, agent())}>
                    <AgentLineCells glyph={workflowAgentGlyph(agent().state)} label={agent().label} detail={agent().detail}
                      time={workflowCardTime(agent(), props.now())}
                      beforeDetail={<>
                        <Show when={props.full}><span class="workflow-card-role">{workflowSeatRoleText(agent().seat)}</span></Show>
                        <span class="workflow-card-model">{agent().model ?? ""}</span>
                        <span class="workflow-card-placement">{agent().environment ?? ""}</span>
                      </>} />
                  </button>
                }}
              </Match>
            </Switch>
  )
  return <>
    <button type="button" class={`workflow-card-phase state-${props.line.state}${props.upcoming ? " wide-only" : ""}`} aria-disabled={!opens() || undefined} tabindex={opens() ? 0 : -1}
      data-section={props.line.section} aria-expanded={props.line.toggles ? props.line.expanded : undefined} title={title()}
      {...treeItem(lineKey(props.line), props.full, props.items)}
      onClick={(event) => props.act(event, props.line)}>{content()}</button>
    <Show when={props.tree.length > 0}>
      <div class={props.upcoming ? "workflow-card-tree wide-only" : "workflow-card-tree"} role={props.full === undefined ? undefined : "group"}
        ref={(parent) => keyedRows(parent, () => props.tree, lineKey, renderEntry)} />
    </Show>
  </>
}

/** The plan bar's label, long on a desktop and short on a phone. Each part
 *  is one item that wraps out of the label's one line whole, so a label
 *  that does not fit drops whole parts and never cuts a word; a phone drops
 *  the units that run or an interrupt holds first, which the chits already
 *  colour. */
function BarLabel(props: { readonly parts: BarLine["label"]; readonly short: boolean }) {
  return (
    <span class={`workflow-card-bar-label ${props.short ? "phone-only" : "wide-only"}`}>
      <Index each={props.parts}>
        {(part, index) => <span class={`workflow-card-bar-part tone-${part().tone}`} classList={{ active: index > 0 && part().tone === "plain" }}>{`${index > 0 ? " · " : ""}${props.short ? part().short : part().text}`}</span>}
      </Index>
    </span>
  )
}

/** The box of a workflow card: one line for each phase with its chits,
 *  what it does, its count, and its time; the agents of a phase that runs
 *  as a tree under it, with a counted line for the rest; and the plan bar
 *  with its count. A click on a phase line expands or folds it, on an agent
 *  line or the line of a phase of one agent opens that agent, and on the
 *  counted line lists every agent in
 *  place. In the parent chat, any other click opens the workflow.
 *
 *  With `full`, it is the full-size card: every phase, every agent of an
 *  expanded phase in item order with its brief, persona, and model, and the plan bar pinned under the
 *  lines. It is one tree: Up, Down, Home, and End move the selection, Enter
 *  acts on the selected line, Right expands a phase, and Left folds it or
 *  moves from an agent to its phase. */
export function WorkflowCard(props: {
  readonly outline?: WorkflowOutline | undefined
  readonly card: WorkflowCardModel
  readonly status: AgentGroupBlock["status"]
  readonly live: readonly WorkflowAgentLive[]
  readonly choices?: WorkflowCardChoices | undefined
  readonly notice?: string | undefined
  /** Present on a forked chat's copy, whose lines at most open agents. */
  readonly copy?: WorkflowCardCopy | undefined
  readonly now: Accessor<number>
  readonly sessions: ReadonlyMap<string, string>
  readonly roles: SessionReadingSource<RoleAssignmentView>
  /** The pair that an agent that has not started starts with, by agent
   *  node id, which a line asks for only while its agent `configures`. */
  readonly pendingModel?: (agentNodeId: string) => Reading<string | undefined>
  /** Opens the workflow. The full-size card passes none, since the
   *  workflow is open, and neither does a card whose run is gone. */
  readonly onOpen?: (() => void) | undefined
  readonly onAction: (action: WorkflowCardAction) => void
  readonly full?: WorkflowFullCard
}) {
  // A session keeps one reading across attention reorders and shared/mixed transitions.
  const shownSessions = () => {
    const outline = props.full?.outline ?? props.outline
    if (!outline || (!props.card.before && !props.card.after)) return [...new Set(props.sessions.values())]
    const shown = new Set(props.card.phases.map(phase => phase.key))
    const ids = new Set<string>()
    for (const phase of outline.phases) {
      if (!shown.has(phase.key)) continue
      for (const agent of phase.agents) {
        const id = props.sessions.get(agent.agentNodeId)
        if (id) ids.add(id)
      }
    }
    return [...ids]
  }
  const readings = mapArray(shownSessions, id => {
    return [id, createSessionReading(() => id, props.roles)] as const
  })
  const bySession = createMemo(() => new Map(readings()))
  const labels = createAgentModelLabels()
  const lines = createMemo(() => workflowCardLines(props.card, {
    status: props.status,
    live: props.live,
    notice: props.notice,
    copy: props.copy,
    ...(props.choices === undefined ? {} : { choices: props.choices }),
    outline: props.full?.outline ?? props.outline,
    modelLabel: (id, configures) => labels(id, {
      sessionId: props.sessions.get(id),
      roles: (session) => bySession().get(session)?.(),
      pending: () => configures && props.pendingModel ? props.pendingModel(id) : READING,
    }),
  }))
  const upcoming = createMemo(() => {
    if (props.full || workflowCardSettled(props.status)) return
    const phases = nextPhases(props.card, props.outline)
    if (!phases.length) return
    const names = phases.map(phase => workflowPhaseTitle(phase))
    if (!props.outline && props.card.after) names.push(`${props.card.after} more`)
    const keys = new Set(phases.map(phase => phase.key))
    const visibleSections = new Set<string>()
    for (const line of lines()) {
      if (line.kind === "phase" && line.section && !keys.has(line.key)) visibleSections.add(line.section)
    }
    return { keys, visibleSections, label: `Next: ${names.join(", ")}` }
  })
  const bar = createMemo(() => lines().find((line): line is BarLine => line.kind === "bar"))
  const selectable = createMemo(() => lines().filter((line): line is PhaseLine | AgentLine | CountedLine => line.kind === "phase" || line.kind === "agent" || line.kind === "counted"))
  // The element of each selectable line, so a key moves the focus with the
  // selection.
  const items = new Map<string, HTMLElement>()
  const selected = createMemo(() => props.full && selectedLine(props.full, new Set(selectable().map(lineKey))))
  let focusedLine: string | undefined
  // The focus is a choice, except where the selection already stands in for a line that a fold hides.
  const tree = props.full && {
    selected,
    focused: (key: string) => {
      focusedLine = key
      if (props.full?.chosen() === undefined || key !== selected()) props.full?.onSelect(key)
    },
  }
  // A line that leaves with the focus gives it to the line that took the selection.
  createEffect(on(selected, (key, previous) => {
    if (key === undefined || previous === undefined || focusedLine !== previous || items.get(previous)?.isConnected !== false) return
    const { activeElement, body } = items.get(key)?.ownerDocument ?? {}
    const item = items.get(key)
    if (item && (!activeElement || activeElement === body)) focusUnconfirmed(item)
  }))
  /** Acts for a click on `line`. A line that acts on nothing leaves the click
   *  to the card, which opens the workflow. */
  const act = (event: MouseEvent, line: PhaseLine | AgentLine | CountedLine): void => {
    const action = lineAction(line)
    if (action === undefined) return
    event.stopPropagation()
    props.full?.onSelect(lineKey(line))
    props.onAction(action)
  }
  /** Moves the selection to `key` and the focus with it. */
  const select = (key: string | undefined): void => {
    if (key === undefined) return
    props.full?.onSelect(key)
    const item = items.get(key)
    item?.focus()
    item?.scrollIntoView({ block: "nearest" })
  }
  const onKeyDown = (event: KeyboardEvent): void => {
    const all = selectable()
    const at = all.findIndex((line) => lineKey(line) === selected())
    const line = all[at]
    const run = (action: WorkflowCardAction) => {
      if (line) props.full?.onSelect(lineKey(line))
      props.onAction(action)
    }
    switch (event.key) {
      case "ArrowDown": select(lineKey(all[Math.min(all.length - 1, at + 1)] ?? all[0]!)); break
      case "ArrowUp": select(lineKey(all[Math.max(0, at - 1)] ?? all[0]!)); break
      case "Home": select(all[0] === undefined ? undefined : lineKey(all[0])); break
      case "End": select(all.at(-1) === undefined ? undefined : lineKey(all.at(-1)!)); break
      case "Enter": {
        const action = line === undefined ? undefined : lineAction(line)
        if (action !== undefined) run(action)
        break
      }
      case "ArrowRight":
        if (line?.kind === "phase" && line.toggles && !line.expanded) run({ kind: "phase", key: line.key })
        break
      case "ArrowLeft":
        if (line?.kind === "agent" || line?.kind === "counted") select(`phase:${line.phaseKey}`)
        else if (line?.kind === "phase" && line.toggles && line.expanded) run({ kind: "phase", key: line.key })
        break
      default: return
    }
    event.preventDefault()
  }
  const planBar = () => <Show when={bar()}>
    {(plan) => (
      <div class="workflow-card-bar" role="progressbar" aria-valuemin={0} aria-valuemax={plan().counts.total} aria-valuenow={plan().counts.done} aria-label="Workflow progress">
        <WorkflowChits counts={plan().counts} slots={CHIT_SLOTS.web.plan} class="wide-only" />
        <WorkflowChits counts={plan().counts} slots={CHIT_SLOTS.phone.plan} class="phone-only" />
        <BarLabel parts={plan().label} short={false} />
        <BarLabel parts={plan().label} short />
      </div>
    )}
  </Show>

  return (
    // A pointer convenience over the inline card: the header's link is the
    // keyboard's way into the workflow.
    <div class="workflow-card" classList={{ settled: workflowCardSettled(props.status), opens: props.onOpen !== undefined, full: props.full !== undefined }}
      role={props.full === undefined ? undefined : "tree"} aria-label={props.full === undefined ? undefined : "Workflow plan"}
      onClick={() => props.onOpen?.()} onKeyDown={props.full === undefined ? undefined : onKeyDown}>
      <Show when={props.full === undefined}>{planBar()}</Show>
      {/* Lines keep their place as the run moves, so a live update rewrites
          only the text that changed and a pointer keeps its hover. */}
      <Key each={cardRows(lines())} by={rowKey}>
        {(row) => (
          <Switch>
            <Match when={heading(row())}>{(section) =>
              <div class={upcoming()?.visibleSections.has(section().label) === false ? "workflow-card-section wide-only" : "workflow-card-section"}
                onClick={event => event.stopPropagation()}>{section().label}</div>
            }</Match>
            <Match when={phaseRow(row())}>{(phase) => <PhaseView line={phase().line} upcoming={upcoming()?.keys.has(phase().line.key) === true} tree={phase().tree} now={props.now} act={act} full={tree} items={items} />}</Match>
            <Match when={plainLine(row())}>{(line) => <div class={textClass(line(), !!upcoming())} role={line().kind === "notice" ? "status" : undefined}>{line().text}</div>}</Match>
          </Switch>
        )}
      </Key>
      <Show when={upcoming()}>{next =>
        <button type="button" class="workflow-card-next phone-only" disabled={!props.onOpen}>
          <span aria-hidden="true">{workflowAgentGlyph("queued")}</span>
          <span class="workflow-card-more">{next().label}</span>
        </button>}
      </Show>
      <Show when={props.full !== undefined}>{planBar()}</Show>
    </div>
  )
}

/** The cells of a workflow agent's line. The caller owns the row, its
 *  grid, navigation, and any full-size workflow figures. */
function AgentLineCells(props: {
  readonly glyph: string
  readonly label?: string
  readonly detail: WorkflowAgentDetail | undefined
  readonly time?: string
  readonly beforeDetail?: JSX.Element
}) {
  return <>
    <span class="workflow-card-head">
      <span class="workflow-card-branch" /><span class="workflow-card-glyph">{props.glyph}</span>
      <Show when={props.label !== undefined}>
        <span class="workflow-card-label" classList={{ "keep-end": /[/\\]|\)$/.test(props.label ?? "") }} title={props.label}><bdi>{props.label}</bdi></span>
      </Show>
    </span>
    {props.beforeDetail}
    <span class="workflow-card-detail" classList={{ "tone-failed": props.detail?.kind === "reason" }}>
      {props.detail?.environment === undefined ? "" : `${props.detail.environment} · `}<span class="workflow-card-tool">{props.detail?.kind === "activity" ? props.detail.tool : ""}</span>{props.detail?.kind === "activity" ? " " : ""}{props.detail?.text ?? ""}
    </span>
    <Show when={props.time !== undefined}><span class="workflow-card-time">{props.time}</span></Show>
  </>
}
