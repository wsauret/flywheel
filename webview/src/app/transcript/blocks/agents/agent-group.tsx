import { createMemo, createSignal, createUniqueId, Index, Show, useContext } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { agentGroupClockRuns, agentGroupInFlight } from "../../../../../../src/protocol/client/work/agent-group-summary.js"
import { MARK_LABELS } from "../../../../../../src/protocol/client/work/background-index.js"
import type { NestedAgents } from "../../../../../../src/protocol/client/work/nested-agents.js"
import { childCardFinal, childCardStatus, subagentCardControls } from "../../../../../../src/protocol/client/work/session-controls.js"
import { ownsSubagent, subagentHeader, subagentLine, type SubagentLine } from "../../../../../../src/protocol/client/work/subagent-line.js"
import { parseSessionLink } from "../../../../../../src/protocol/client/session/session-links.js"
import type { FrontendOutputBlock } from "../../../../../../src/protocol/runtime/app-service-types.js"
import type { RoleAssignmentView } from "../../../../../../src/protocol/auth/role-protocol-types.js"
import type { StatusView } from "../../../../../../src/protocol/session/status-protocol-types.js"
import { RowTime, TranscriptClock } from "../../reading/row-time.js"
import { createSessionReading, type SessionReadingSource } from "../../../../client/reading/session-reading.js"
import { ClientContext } from "../../../client-context.js"
import { childCancelRequest } from "../../../controls/child-cancel.js"
import { subagentControl } from "../../../work/subagent-control.js"
import { WorkMark } from "../../../work/work-mark.js"
import { actionKey } from "../../../../client/action-key.js"
import { CARD_ACTION_COPY, CardActionButton, createCardActionMenu, revealOnPress, type CardAction } from "../../../work/card-action-header.js"
import { NestedLines } from "./nested-lines.js"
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
  nestedAgents: SessionReadingSource<NestedAgents>
  sessionId: string
}) {
  const client = useContext(ClientContext)
  const clock = useContext(TranscriptClock)
  const active = () => agentGroupInFlight(props.block)
  const linkedSession = createMemo(() => parseSessionLink(props.block.linkUri)?.sessionId)
  const status = createSessionReading(() => active() ? linkedSession() : undefined, props.statuses)
  const child = createMemo(() => childCardStatus(status(), props.sessionId))
  const nested = createSessionReading(() => ownsSubagent(props.block) ? props.block.toolUseId : undefined, props.nestedAgents)
  const line = createMemo(() => subagentLine(props.block, child(), nested()))
  const roles = createSessionReading(() => ownsSubagent(props.block) ? linkedSession() : undefined, props.roleAssignments)
  const header = createMemo(() => {
    const now = agentGroupClockRuns(props.block) ? clock?.now() ?? Date.now() : 0
    return subagentHeader(props.block, line().goal, now, roles())
  })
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

  return <div class="block subagent-block" data-opens={nested() === undefined ? undefined : ""}>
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
    <NestedLines lines={nested()?.lines} onSelectSession={props.onSelectSession} />
  </div>
}

/** One node takes each step, each state and the tally of the agents under the line in turn. */
function AgentFact(props: { readonly fact: SubagentLine["fact"] }) {
  const tool = () => props.fact.kind === "activity" ? `${props.fact.tool} ` : ""
  const parts = () => props.fact.kind === "tally" ? props.fact.parts : [{ text: props.fact.text, failed: false }]
  return <span class="agent-line-fact" data-fact={props.fact.kind}>
    {props.fact.environment === undefined ? "" : `${props.fact.environment} · `}<span class="workflow-card-tool">{tool()}</span>
    <Index each={parts()}>{(part, index) => <>{index === 0 ? "" : " ·\xa0"}<span class="agent-line-part" data-failed={part().failed || undefined}>{part().text}</span></>}</Index>
  </span>
}
