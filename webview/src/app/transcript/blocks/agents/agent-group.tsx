import { createMemo, createSignal, createUniqueId, Index, Show, useContext } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { agentGroupClockRuns, agentGroupInFlight } from "../../../../../../src/protocol/client/work/agent-group-summary.js"
import { MARK_LABELS, nestedAgentWords, type AgentEntry } from "../../../../../../src/protocol/client/work/background-index.js"
import { childCardFinal, childCardStatus, subagentCardControls } from "../../../../../../src/protocol/client/work/session-controls.js"
import { ownsSubagent, subagentHeader, subagentLine } from "../../../../../../src/protocol/client/work/subagent-line.js"
import { parseSessionLink } from "../../../../../../src/protocol/client/session/session-links.js"
import type { FrontendOutputBlock } from "../../../../../../src/protocol/runtime/app-service-types.js"
import type { RoleAssignmentView } from "../../../../../../src/protocol/auth/role-protocol-types.js"
import type { StatusView } from "../../../../../../src/protocol/session/status-protocol-types.js"
import type { WorkflowAgentDetail } from "../../../../../../src/protocol/client/work/workflow/workflow-card.js"
import { RowTime, TranscriptClock } from "../../reading/row-time.js"
import { createSessionReading, type SessionReadingSource } from "../../../../client/reading/session-reading.js"
import { ClientContext, useClientExtensions } from "../../../client-context.js"
import { childCancelRequest } from "../../../controls/child-cancel.js"
import { subagentControl } from "../../../work/subagent-control.js"
import { WorkMark } from "../../../work/work-mark.js"
import { actionKey } from "../../../../client/action-key.js"
import { CARD_ACTION_COPY, CardActionButton, createCardActionMenu, revealOnPress, type CardAction } from "../../../work/card-action-header.js"
import "../../../../styles/workflow-card.css"
import "../../../../styles/agent-line.css"

type AgentGroupBlock = Extract<FrontendOutputBlock, { kind: "agentGroup" }>

/** One subagent as a line that opens its session, with its own agents under it (PI-INTERACTION-150). Modules render
 *  their own activity. The line keeps its nodes through every state of the run. */
export function AgentGroup(props: {
  block: AgentGroupBlock
  onSelectSession: (sessionId: string, label: string) => void
  onTerminateBackground: (sessionId: string, toolUseId: string) => void
  working: (key: string) => boolean
  roleAssignments: SessionReadingSource<RoleAssignmentView>
  statuses: SessionReadingSource<StatusView>
  /** The agents that hang under a subagent, by the call that launched it. */
  nestedAgents: SessionReadingSource<readonly AgentEntry[]>
  sessionId: string
}) {
  const client = useContext(ClientContext)
  const clock = useContext(TranscriptClock)
  const active = () => agentGroupInFlight(props.block)
  const linkedSession = createMemo(() => parseSessionLink(props.block.linkUri)?.sessionId)
  const status = createSessionReading(() => active() ? linkedSession() : undefined, props.statuses)
  const child = createMemo(() => childCardStatus(status(), props.sessionId))
  const line = createMemo(() => subagentLine(props.block, child()))
  const roles = createSessionReading(() => ownsSubagent(props.block) ? linkedSession() : undefined, props.roleAssignments)
  const header = createMemo(() => {
    const now = agentGroupClockRuns(props.block) ? clock?.now() ?? Date.now() : 0
    return subagentHeader(props.block, line().goal, now, roles())
  })
  const nested = createSessionReading(() => ownsSubagent(props.block) ? props.block.toolUseId : undefined, props.nestedAgents)
  const initializing = createMemo(() => line().initializing === true)
  const heldSession = createMemo(() => !ownsSubagent(props.block) || childCardFinal(props.block.status) ? undefined : linkedSession())
  const row = createSessionReading(heldSession, {
    get: id => client?.session.workspace.sessionDetail(id),
    subscribe: (id, listener) => client?.session.workspace.subscribeSessionDetail(id, listener) ?? (() => {}),
  })
  const actions = (): readonly CardAction[] => {
    if (initializing() || client === undefined) return []
    const admitted = subagentCardControls(row(), active())
    const result: CardAction[] = []
    const id = linkedSession()
    if (admitted.primary && id !== undefined) result.push(subagentControl(client, admitted.primary, id))
    if (admitted.stop) result.push({ kind: "stop", ...CARD_ACTION_COPY.stop, title: "Cancel this subagent for good. It cannot resume.",
      busyKey: actionKey("stop-tool", props.block.toolUseId), run: () => {
        // Another chat can open before the person answers.
        const parentSessionId = props.sessionId
        const toolUseId = props.block.toolUseId
        void client.confirm(childCancelRequest(line().goal, { kind: "subagent", interruptible: admitted.primary === "interrupt" })).then(confirmed => { if (confirmed) props.onTerminateBackground(parentSessionId, toolUseId) })
      } })
    return result
  }
  const opens = () => !initializing() && linkedSession() !== undefined
  const open = () => { const id = linkedSession(); if (opens() && id !== undefined) props.onSelectSession(id, line().goal) }

  let root!: HTMLDivElement
  let head!: HTMLDivElement
  let main!: HTMLButtonElement
  const menu = createCardActionMenu({ get actions() { return actions() }, working: key => props.working(key), root: () => root, origin: () => main })
  revealOnPress(() => head, { holds: target => target.closest(".agent-line-open") !== null, admits: () => actions().length > 0, reveal: menu.reveal })
  const [acted, setActed] = createSignal(false)
  const quietId = createUniqueId()
  const beside = () => { const id = linkedSession(); return id !== undefined && client?.openChild() === id }

  return <div class="block subagent-block" data-opens={nested()?.length ? "" : undefined}>
    <RowTime timestamp={props.block.timestamp} />
    <div class="agent-line-own" data-beside={beside() || undefined}>
      <div class="agent-line-root" ref={element => { root = element }}>
        <div class="agent-line" ref={element => { head = element }} data-menu={menu.open() || undefined} data-acted={acted() || undefined} onPointerLeave={() => setActed(false)}>
          <button type="button" class="agent-line-open" ref={element => { main = element }} aria-current={beside() || undefined} aria-disabled={!opens() || undefined}
            title={opens() ? "Open this agent" : undefined} aria-describedby={line().quiet === undefined ? undefined : quietId} onClick={open}>
            <span class="agent-line-header">
              <Key each={header()} by={part => part.kind}>{part => <>
                {part().kind === "persona" ? "" : " ·\xa0"}<span class={`agent-line-${part().kind}`}>{part().text}</span>
              </>}</Key>
            </span>
            <span class="agent-line-status">
              <WorkMark mark={line().mark} label={MARK_LABELS[line().mark]} />
              <AgentFact fact={line().fact} />
            </span>
          </button>
          <span class="agent-line-controls" onClick={event => { if (event.detail > 0) setActed(true) }}><Index each={actions()}>{action => <CardActionButton action={action()} working={key => props.working(key)} />}</Index></span>
          <Show when={actions().length}><span class="agent-line-menu">{menu.trigger()}</span></Show>
        </div>
        {menu.view()}
      </div>
      <Show when={line().quiet}>{quiet => <div class="agent-line-quiet" id={quietId} classList={{ detailed: quiet().detail !== undefined }}
        title={[quiet().text, quiet().detail].filter(Boolean).join(" · ")}>
        {quiet().text}<Show when={quiet().detail}>{detail => <span class="agent-line-provider">{` · ${detail()}`}</span>}</Show>
      </div>}</Show>
    </div>
    <Key each={nested()} by={entry => entry.row.id}>{entry => <NestedAgent entry={entry()} onSelectSession={props.onSelectSession} />}</Key>
  </div>
}

/** One node takes each step and each state in turn. */
function AgentFact(props: { readonly fact: WorkflowAgentDetail }) {
  return <span class="agent-line-fact" data-fact={props.fact.kind}>
    {props.fact.environment === undefined ? "" : `${props.fact.environment} · `}<span class="workflow-card-tool">{props.fact.kind === "activity" ? `${props.fact.tool} ` : ""}</span>{props.fact.text}
  </span>
}

/** An agent that the subagent above started, at any depth. */
function NestedAgent(props: { readonly entry: AgentEntry; readonly onSelectSession: (sessionId: string, label: string) => void }) {
  const client = useContext(ClientContext)
  const extensions = useClientExtensions()
  const row = () => props.entry.row
  const words = createMemo(() => nestedAgentWords(row()))
  const open = () => {
    const { target } = row()
    if (target?.kind === "session") props.onSelectSession(target.sessionId, words().goal)
    else if (target !== undefined) extensions.some(extension => extension.openTarget?.(target))
  }
  const beside = () => { const { target } = row(); return target?.kind === "session" && client?.openChild() === target.sessionId }
  return <div class="agent-line nested" data-beside={beside() || undefined} data-opens={props.entry.opens ? "" : undefined}>
    <Index each={props.entry.rails}>{rail => <span class="agent-rail" data-rail={rail()} />}</Index>
    <button type="button" class="agent-line-open" aria-current={beside() || undefined} aria-disabled={row().target === undefined || undefined} title={row().target === undefined ? undefined : "Open this agent"} onClick={open}>
      <WorkMark mark={words().mark} label={MARK_LABELS[words().mark]} />
      <span class="agent-line-goal">{words().goal}</span>
      <AgentFact fact={{ kind: words().failed ? "reason" : "state", text: words().fact }} />
    </button>
  </div>
}
