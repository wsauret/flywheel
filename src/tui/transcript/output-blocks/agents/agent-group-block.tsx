/** @jsxImportSource @opentui/solid */
import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { StyledText, fg as stFg, bold as stBold, type MouseEvent, type TextChunk, type TextRenderable } from "@opentui/core"
import type { AgentGroupBlock as AgentGroupBlockModel } from "../../../../infra/substrate/events/output-blocks.js"
import { nestedAgentWords, type AgentEntry } from "../../../../protocol/client/work/background-index.js"
import { childCardFinal, dispatchInterrupt, resumeMutation, resumeNotice, subagentCardControls, type ChildCardStatus } from "../../../../protocol/client/work/session-controls.js"
import { ownsSubagent, subagentHeader, subagentLine } from "../../../../protocol/client/work/subagent-line.js"
import { agentGroupClockRuns, agentGroupInFlight } from "../../../../protocol/client/work/agent-group-summary.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { parseSessionLink, targetLink } from "../../../../protocol/client/session/session-links.js"
import { MARKS, markColor, RAILS } from "../../../components/activity/background-mark.js"
import { useClientExtensions } from "../../../context/agent-cards/client-extensions.js"
import { useNestedAgents } from "../../../context/agent-cards/nested-agents.js"
import { useNavigateUri } from "../../../context/navigation.js"
import { useLandingBackground } from "../../../context/transcript/landing-highlight.js"
import { useSubagentControls } from "../../../context/agent-cards/subagent-controls.js"
import { useTheme } from "../../../context/theme.js"
import { useRowWidth } from "../../../context/transcript/row-width.js"
import { createMeasuredWidth } from "../../../components/layout/create-measured-width.js"
import { hitsLabel } from "../../../terminal/content-hit.js"
import { bindStyledTextContent } from "../../../context/find/reactive-text.js"
import { BlockFrame, BLOCK_GUTTER_WIDTH } from "../block-frame.js"
import { childProcessControl, primaryProcessControl, processControlChunks, useProcessToggle, type RowProcessControl, rowProcessControl, type RowProcessControls } from "../stop-affordance.js"
import { useHeaderToggle } from "../use-body-toggle.js"
import { chunksWidth, fitChunks, textChunksEqual } from "../../../terminal/text.js"
import { useTickPool } from "../../../context/tick-pool-context.js"
import { wrapToolRowChunks } from "../tools/tool-row-wrap.js"
import { agentLineChunks, detailChunks } from "./agent-line.js"

export interface AgentGroupBlockProps {
  readonly block: AgentGroupBlockModel
  readonly childStatus?: (sessionId: string) => ChildCardStatus
  readonly processControls?: RowProcessControls
}

/** Modules render their own activity; ordinary subagents share one layout. */
export function AgentGroupBlock(props: AgentGroupBlockProps) {
  const clients = useClientExtensions()
  const extension = () => clients.find((client) => client.activity?.matches(props.block))?.activity
  return <Show when={extension()} fallback={<SubagentBlock {...props} />}>{(renderer) => renderer().render(props)}</Show>
}

/** One subagent (PI-INTERACTION-150): its line, its quiet line, and its own agents on the line that leaves its mark. */
function SubagentBlock(props: AgentGroupBlockProps) {
  const { theme } = useTheme()
  const navigate = useNavigateUri()
  const rowWidth = useRowWidth()
  const measured = createMeasuredWidth(() => rowWidth.width() - BLOCK_GUTTER_WIDTH)
  const active = () => agentGroupInFlight(props.block)
  const sessionId = () => parseSessionLink(props.block.linkUri)?.sessionId
  const child = () => { const id = sessionId(); return id === undefined ? undefined : props.childStatus?.(id) }
  const line = createMemo(() => subagentLine(props.block, child()))
  const goal = createMemo(() => line().goal)
  const descendants = useNestedAgents(() => props.block.toolUseId)
  const nested = createMemo(() => ownsSubagent(props.block) ? descendants() : [])
  const initializing = createMemo(() => line().initializing === true)
  const controls = useSubagentControls()
  const heldChild = createMemo(() => initializing() || !ownsSubagent(props.block) || childCardFinal(props.block.status) ? undefined : sessionId())
  createEffect(on(heldChild, (id) => {
    if (id === undefined || controls === undefined) return
    const hold = controls.details.retain(id)
    onCleanup(() => hold.release())
  }))
  const row = () => { const id = heldChild(); return id === undefined ? undefined : controls?.details.view(id)?.row }
  const canOpen = () => !initializing() && props.block.linkUri !== undefined && navigate !== undefined
  const action = useProcessToggle(canOpen, () => { if (props.block.linkUri) navigate?.(props.block.linkUri) }, () => false, controlAt)
  const offered = () => subagentCardControls(row(), active())
  const stop = () => initializing() ? undefined : childProcessControl(props.processControls, props.block.toolUseId, goal(), sessionId() !== undefined, offered().stop, { kind: "subagent", interruptible: offered().primary === "interrupt" })
    ?? (active() ? rowProcessControl(props.processControls, props.block.toolUseId) : undefined)
  const lineControls = createMemo(() => {
    const items: RowProcessControl[] = []
    if (initializing()) return items
    const current = row()
    const primary = offered().primary
    if (primary !== null && current !== undefined && controls !== undefined) {
      items.push(primaryProcessControl(primary, () => {
        if (primary === "interrupt") void dispatchInterrupt(controls.client, current).then((refusal) => { if (refusal) controls.report(refusal.reason, refusal.variant) })
        else void controls.client.dispatch(resumeMutation(current))
          .then((result) => {
            if (!result.ok) controls.report(result.error, "error")
            const notice = resumeNotice(result)
            if (notice) controls.report(notice, "info")
          })
          .catch((cause: unknown) => controls.report(errorMessage(cause), "error"))
      }))
    }
    const ending = stop()
    if (ending) items.push(ending)
    return items
  })
  const [pointed, setPointed] = createSignal(false)
  const shownControls = createMemo(() => pointed() ? lineControls() : [])
  const controlChunks = () => shownControls().flatMap(({ label }) => processControlChunks(theme, label, action.controlHovered(label)))
  const clock = useTickPool().createSharedTick(1000, () => agentGroupClockRuns(props.block))
  const identity = createMemo(() => {
    clock()
    const id = sessionId()
    const roles = id !== undefined && ownsSubagent(props.block) ? controls?.roleView?.(id) : undefined
    const parts = subagentHeader(props.block, goal(), Date.now(), roles)
    const chunks: TextChunk[] = []
    for (const part of parts) {
      if (part.kind === "persona") chunks.push(stBold(stFg(theme.accent)(part.text)))
      else {
        chunks.push(stFg(theme.textSubtle)(" · "))
        const color = part.kind === "goal" ? action.hovered() ? theme.textBright : theme.text : theme.textSubtle
        chunks.push(stFg(color)(part.text))
      }
    }
    return wrapToolRowChunks([], chunks, measured.width())
  })
  /** The controls follow the identity on its last line, which gives up its end to them when it is full, so the row keeps its height. */
  const header = createMemo(() => {
    const chunks = identity()
    const end = controlChunks()
    const last = chunks.findLastIndex(({ text }) => text === "\n") + 1
    return new StyledText([...chunks.slice(0, last), ...fitChunks(chunks.slice(last), Math.max(0, measured.width() - chunksWidth(end))), ...end])
  })
  const content = createMemo(() => {
    const { mark, fact } = line()
    const prefix = [stFg(theme.borderSubtle)("└ "), stFg(markColor(mark, theme))(`${MARKS[mark]} `)]
    const detail = detailChunks(fact, theme, theme.textSubtle)
    if (mark === "done") return new StyledText(wrapToolRowChunks(prefix, detail, measured.width()))
    return new StyledText(fitChunks([...prefix, ...detail], measured.width()))
  })
  const quiet = createMemo(() => {
    const said = line().quiet
    if (said === undefined) return undefined
    const { text, detail } = said
    const chunks = [stFg(detail === undefined ? theme.textMuted : theme.textSubtle)(text)]
    if (detail !== undefined) chunks.push(stFg(theme.borderSubtle)(" · "), stFg(theme.textMuted)(detail))
    return new StyledText(props.block.status === "partial" ? wrapToolRowChunks([], chunks, measured.width()) : fitChunks(chunks, measured.width()))
  })
  const parentRows = createMemo(() => nested().length ? lineCount(header()) + lineCount(content()) + lineCount(quiet()) : 0)
  /** Continue the parent rail past every wrapped line before the first child. */
  const gutter = createMemo(() => {
    const below = nested()
    const dot = stFg(theme.textSubtle)("•")
    if (!below.length) return new StyledText([dot])
    const rails = below.map((entry) => `\n${entryRails(entry).slice(0, BLOCK_GUTTER_WIDTH)}`).join("")
    return new StyledText([dot, stFg(theme.textMuted)("\n│".repeat(parentRows() - 1) + rails)])
  }, undefined, { equals: (a, b) => a !== undefined && b !== undefined && textChunksEqual(a.chunks, b.chunks) })
  const landingBackground = useLandingBackground(() => [props.block.id, props.block.toolUseId])
  function controlAt(event: MouseEvent): RowProcessControl | undefined {
    const text = header().chunks.map((chunk) => chunk.text).join("")
    return shownControls().find((control) => hitsLabel(event, headerText, text, control.label))
  }
  let headerText: TextRenderable | undefined
  return <BlockFrame gutter={gutter}><box flexDirection="column">
    <box flexDirection="column" backgroundColor={landingBackground() ?? action.background()} {...action.handlers}
      onMouseOver={(event) => { setPointed(true); action.handlers.onMouseOver(event) }}
      onMouseMove={(event) => { setPointed(true); action.handlers.onMouseMove(event) }}
      onMouseOut={(event) => { setPointed(false); action.handlers.onMouseOut(event) }}>
      <box ref={measured.ref} selectable={false} width="100%" flexDirection="column">
        <text ref={(el) => { headerText = el; bindStyledTextContent(header)(el) }} width="100%" overflow="hidden" wrapMode="none" />
        <text ref={bindStyledTextContent(content)} width="100%" overflow="hidden" wrapMode="none" />
      </box>
      <Show when={quiet() !== undefined}><text ref={bindStyledTextContent(() => quiet() ?? new StyledText([]))} overflow="hidden" wrapMode="none" /></Show>
    </box>
    <Key each={nested()} by={(entry) => entry.row.id}>{(entry) => <NestedAgent entry={entry()} width={measured.width()} />}</Key>
  </box></BlockFrame>
}

const lineCount = (text: StyledText | undefined) => text === undefined ? 0 : 1 + text.chunks.filter(chunk => chunk.text === "\n").length
const entryRails = ({ rails }: AgentEntry): string => rails.map((rail) => RAILS[rail][0]).join("")

/** An agent that the subagent above started, at any depth. The gutter draws the first columns of its rails. */
function NestedAgent(props: { readonly entry: AgentEntry; readonly width: number }) {
  const { theme } = useTheme()
  const navigate = useNavigateUri()
  const uri = () => { const { target } = props.entry.row; return target === undefined ? undefined : targetLink(target) }
  const action = useHeaderToggle(() => navigate !== undefined && uri() !== undefined, () => { const link = uri(); if (link !== undefined) navigate?.(link) })
  const content = createMemo(() => {
    const { row } = props.entry
    const { mark, goal, fact, failed } = nestedAgentWords(row)
    const name = stFg(action.hovered() ? theme.textBright : theme.text)(goal)
    const left: TextChunk[] = [
      stFg(theme.textMuted)(entryRails(props.entry).slice(BLOCK_GUTTER_WIDTH)), stFg(markColor(mark, theme))(MARKS[mark]), stFg(theme.text)(" "),
      action.hovered() ? stBold(name) : name,
    ]
    return new StyledText(agentLineChunks(left, { kind: failed ? "reason" : "state", text: fact }, props.width, theme))
  })
  return <box selectable={false} width="100%" backgroundColor={action.background()} {...action.handlers}>
    <text ref={bindStyledTextContent(content)} overflow="hidden" wrapMode="none" />
  </box>
}
