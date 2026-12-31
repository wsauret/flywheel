import { createMemo, createSignal, Show, useContext } from "solid-js"
import { agentGroupClockRuns, agentGroupInFlight } from "../../../../../../src/protocol/client/work/agent-group-summary.js"
import { childCardFinal, childCardStatus, dispatchInterrupt, resumeMutation, resumeNotice, subagentCardControls } from "../../../../../../src/protocol/client/work/session-controls.js"
import { subagentCard } from "../../../../../../src/protocol/client/work/subagent-line.js"
import { parseSessionLink } from "../../../../../../src/protocol/client/session/session-links.js"
import type { FrontendOutputBlock, FrontendToolEntry } from "../../../../../../src/protocol/runtime/app-service-types.js"
import type { RoleAssignmentView } from "../../../../../../src/protocol/auth/role-protocol-types.js"
import type { StatusView } from "../../../../../../src/protocol/session/status-protocol-types.js"
import { blockEndTimes } from "../../../../client/session/residents/tool-runs.js"
import { RowTime, TranscriptClock } from "../../reading/row-time.js"
import { createSessionReading, type SessionReadingSource } from "../../../../client/reading/session-reading.js"
import { hold, IDLE, READING, type Held } from "../../../../../../src/protocol/runtime/reading.js"
import type { TranscriptView } from "../../../../../../src/protocol/client/chat/transcript/transcript-view.js"
import { ReadingView } from "../../../sheets/sheet.js"
import { CompactToolRows } from "../compact-tool-rows.js"
import { AgentLineCells } from "./agent-line.js"
import { SubagentHeader } from "./subagent-header.js"
import { ClientContext } from "../../../client-context.js"
import { childCancelRequest } from "../../../controls/child-cancel.js"
import { actionKey, controlActionKey } from "../../../../client/action-key.js"
import { CARD_ACTION_COPY, CardActionHeader, type CardAction } from "./card-action-header.js"
import "../../../../styles/workflow-card.css"

type AgentGroupBlock = Extract<FrontendOutputBlock, { kind: "agentGroup" }>

/** Ordinary delegated activity opens its real child session. Modules render their own activity. */
export function AgentGroup(props: {
  block: AgentGroupBlock
  children?: { readonly children: readonly FrontendToolEntry[]; readonly total: number } | undefined
  /** The read of `children`, while it runs or when it failed. */
  request?: TranscriptView["groupRequests"][string] | undefined
  onSelectSession: (sessionId: string, label: string) => void
  onTerminateBackground: (sessionId: string, toolUseId: string) => void
  working: (key: string) => boolean
  onHydrateGroup: (groupBlockId: string) => void
  roleAssignments: SessionReadingSource<RoleAssignmentView>
  statuses: SessionReadingSource<StatusView>
  sessionId: string
  onOpenFile?: ((path: string, executionCwd: string | undefined) => void) | undefined
}) {
  const [open, setOpen] = createSignal(false)
  const count = () => props.block.totalToolCount
  const loaded = () => props.children ?? (props.block.children.length === count() ? { children: props.block.children, total: count() } : undefined)
  const reading = createMemo((): Held<NonNullable<ReturnType<typeof loaded>>> => {
    const group = loaded()
    return hold(IDLE, props.block.id, group !== undefined ? { kind: "ready", value: group }
      : props.request?.kind === "failed" ? { kind: "failed", cause: props.request.message } : READING)
  })
  const active = () => agentGroupInFlight(props.block)
  const client = useContext(ClientContext)
  const clock = useContext(TranscriptClock)
  const now = () => agentGroupClockRuns(props.block) ? clock?.now() ?? Date.now() : 0
  const linkedSession = createMemo(() => parseSessionLink(props.block.linkUri)?.sessionId)
  const roles = createSessionReading(linkedSession, props.roleAssignments)
  const status = createSessionReading(() => active() ? linkedSession() : undefined, props.statuses)
  const child = createMemo(() => childCardStatus(status(), props.sessionId))
  const card = createMemo(() => subagentCard(props.block, { roles: roles(), child: child(), now: now() }))
  const initializing = () => card().initializing
  const line = () => card().line
  const parts = () => card().header
  const heldSession = createMemo(() => props.block.copied || childCardFinal(props.block.status) ? undefined : linkedSession())
  const row = createSessionReading(heldSession, {
    get: id => client?.session.workspace.sessionDetail(id),
    subscribe: (id, listener) => client?.session.workspace.subscribeSessionDetail(id, listener) ?? (() => {}),
  })
  const controls = () => subagentCardControls(row(), active())
  const control = (kind: "interrupt" | "resume") => {
    const target = row()
    if (client === undefined || target === undefined) return
    void client.actions.run(controlActionKey(kind, target.id), async () => {
      if (kind === "interrupt") {
        const refusal = await dispatchInterrupt(client.connection, target)
        if (refusal) throw new Error(refusal.reason)
      } else {
        const result = await client.connection.dispatch(resumeMutation(target))
        if (!result.ok) throw new Error(result.error)
        const notice = resumeNotice(result)
        if (notice) client.report("info", notice)
      }
    })
  }
  const actions = (): readonly CardAction[] => {
    if (initializing()) return []
    const admitted = controls()
    const result: CardAction[] = []
    if (admitted.primary) {
      const kind = admitted.primary
      result.push({ kind, ...CARD_ACTION_COPY[kind],
        title: kind === "interrupt" ? "Interrupt this subagent. Resume continues it." : "Continue this subagent with no new message.",
        busyKey: controlActionKey(kind, linkedSession() ?? ""), run: () => control(kind) })
    }
    if (admitted.stop && client !== undefined) result.push({ kind: "stop", ...CARD_ACTION_COPY.stop, title: "Cancel this subagent for good. It cannot resume.",
      busyKey: actionKey("stop-tool", props.block.toolUseId), run: () => {
        // Another chat can open before the person answers.
        const parentSessionId = props.sessionId
        const toolUseId = props.block.toolUseId
        void client.confirm(childCancelRequest(props.block.label, { kind: "subagent", interruptible: admitted.primary === "interrupt" })).then(confirmed => { if (confirmed) props.onTerminateBackground(parentSessionId, toolUseId) })
      } })
    return result
  }
  // The operations of a copied card stay in its run's own session.
  const discloses = () => !props.block.copied && count() > 0
  const expandable = () => !initializing() && (linkedSession() !== undefined || (!active() && discloses()))
  const select = () => { const id = linkedSession(); if (id !== undefined) props.onSelectSession(id, props.block.label) }
  const ends = createMemo(() => blockEndTimes(loaded()?.children ?? []))
  return <div class="block agent-group-block chain">
    <RowTime timestamp={props.block.timestamp} duration={line().time || undefined} always={active()} />
    <CardActionHeader class="subagent-head" actions={actions()} working={props.working}>
      <button class="disclosure" classList={{ static: !expandable() }}
        title={!initializing() && linkedSession() !== undefined ? "Open this run" : undefined}
        data-expansion-pending={loaded() === undefined || undefined}
        aria-expanded={linkedSession() !== undefined || !expandable() ? undefined : open()}
        onClick={() => {
          if (initializing()) return
          if (linkedSession() !== undefined) { select(); return }
          if (!expandable()) return
          setOpen(value => !value)
          if (open() && loaded() === undefined) props.onHydrateGroup(props.block.id)
        }}>
        <span class="chevron">{active() ? <span class="marker-dot live" /> : linkedSession() !== undefined || (!open() && !discloses()) ? <span class="marker-dot" /> : open() ? "▾" : "▸"}</span>
        <SubagentHeader parts={parts()} />
        <Show when={!initializing() && linkedSession() !== undefined}><span class="agent-open">{"\u2197 Open"}</span></Show>
      </button>
    </CardActionHeader>
    <div class={`subagent-line workflow-card-agent last state-${line().state} tone-${line().tone}`}>
      <AgentLineCells glyph={line().glyph} detail={line().detail} tone={line().tone} />
    </div>
    <Show when={line().failureDetail}>{detail => <div class="subagent-line subagent-failure"><span class="subagent-line-detail">{detail()}</span></div>}</Show>
    <Show when={open() && !active()}><div class="group-body">
      <ReadingView of={reading()} what="what this agent did" remark="group-loading" onRetry={() => props.onHydrateGroup(props.block.id)}>{group => <>
        <CompactToolRows blocks={group().children} onOpenFile={props.onOpenFile} endOf={id => ends().get(id)} />
        <Show when={group().children.length < group().total}><div class="group-loading">{group().total - group().children.length} more not shown</div></Show>
      </>}</ReadingView>
    </div></Show>
  </div>
}
