/** @jsxImportSource @opentui/solid */
import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { StyledText, fg as stFg, bold as stBold, type MouseEvent, type TextChunk, type TextRenderable } from "@opentui/core"
import type { AgentGroupBlock as AgentGroupBlockModel } from "../../../../infra/substrate/events/output-blocks.js"
import { nestedAgentWords, type AgentEntry } from "../../../../protocol/client/work/background-index.js"
import { childCardFinal, dispatchInterrupt, resumeMutation, resumeNotice, subagentCardControls, type ChildCardStatus } from "../../../../protocol/client/work/session-controls.js"
import { ownsSubagent, subagentLine } from "../../../../protocol/client/work/subagent-line.js"
import { agentGroupInFlight } from "../../../../protocol/client/work/agent-group-summary.js"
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
import { fitChunks, textChunksEqual } from "../../../terminal/text.js"
import { agentLineChunks } from "./agent-line.js"

export interface AgentGroupBlockProps {
  readonly block: AgentGroupBlockModel
  readonly childStatus?: (sessionId: string) => ChildCardStatus
  readonly processControls?: RowProcessControls
}

/** Modules render their own activity; an ordinary subagent is one line. */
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
  const nested = () => ownsSubagent(props.block) ? descendants() : []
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
  // The controls stand in for the fact while the pointer is on the line, so the row keeps its height and its goal.
  const [pointed, setPointed] = createSignal(false)
  const shownControls = createMemo(() => pointed() ? lineControls() : [])
  const content = createMemo(() => {
    const { fact } = line()
    const end = shownControls().flatMap(({ label }) => processControlChunks(theme, label, action.controlHovered(label)))
    const name = stFg(action.hovered() ? theme.textBright : theme.text)(goal())
    return new StyledText(agentLineChunks([action.hovered() ? stBold(name) : name], fact, measured.width(), theme, end.length === 0 ? undefined : end))
  })
  const quiet = createMemo(() => {
    const said = line().quiet
    if (said === undefined) return undefined
    const { text, detail } = said
    const chunks = [stFg(detail === undefined ? theme.textMuted : theme.textSubtle)(text), ...(detail === undefined ? [] : [stFg(theme.borderSubtle)(" · "), stFg(theme.textMuted)(detail)])]
    return new StyledText(fitChunks(chunks, measured.width()))
  })
  /** The mark, then the line from it to each nested agent. */
  const gutter = createMemo(() => {
    const { mark } = line()
    const below = nested()
    const rails = [
      ...(quiet() === undefined ? [] : [below.length > 0 ? "│" : ""]),
      ...below.map((entry) => entryRails(entry).slice(0, BLOCK_GUTTER_WIDTH)),
    ]
    return new StyledText([stFg(markColor(mark, theme))(MARKS[mark]), stFg(theme.textMuted)(rails.map((rail) => `\n${rail}`).join(""))])
  }, undefined, { equals: (a, b) => a !== undefined && b !== undefined && textChunksEqual(a.chunks, b.chunks) })
  const landingBackground = useLandingBackground(() => [props.block.id, props.block.toolUseId])
  function controlAt(event: MouseEvent): RowProcessControl | undefined {
    const text = content().chunks.map((chunk) => chunk.text).join("")
    return shownControls().find((control) => hitsLabel(event, lineText, text, control.label))
  }
  let lineText: TextRenderable | undefined
  return <BlockFrame gutter={gutter}><box flexDirection="column">
    <box flexDirection="column" backgroundColor={landingBackground() ?? action.background()} {...action.handlers}
      onMouseOver={(event) => { setPointed(event.target === lineText); action.handlers.onMouseOver(event) }}
      onMouseMove={(event) => { setPointed(event.target === lineText); action.handlers.onMouseMove(event) }}
      onMouseOut={(event) => { setPointed(false); action.handlers.onMouseOut(event) }}>
      <box ref={measured.ref} selectable={false} width="100%"><text ref={(el) => { lineText = el; bindStyledTextContent(content)(el) }} width="100%" overflow="hidden" wrapMode="none" /></box>
      <Show when={quiet() !== undefined}><text ref={bindStyledTextContent(() => quiet() ?? new StyledText([]))} overflow="hidden" wrapMode="none" /></Show>
    </box>
    <Key each={nested()} by={(entry) => entry.row.id}>{(entry) => <NestedAgent entry={entry()} width={measured.width()} />}</Key>
  </box></BlockFrame>
}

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
