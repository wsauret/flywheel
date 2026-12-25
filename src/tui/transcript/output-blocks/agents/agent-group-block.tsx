/** @jsxImportSource @opentui/solid */
import { createEffect, createMemo, on, onCleanup, Show } from "solid-js"
import { StyledText, bg as stBg, fg as stFg, bold as stBold, type MouseEvent, type TextChunk, type TextRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import type { AgentGroupBlock as AgentGroupBlockModel } from "../../../../infra/substrate/events/output-blocks.js"
import type { RoleAssignmentView } from "../../../../protocol/auth/role-protocol-types.js"
import { agentGroupClockRuns, agentGroupInFlight } from "../../../../protocol/client/work/agent-group-summary.js"
import { childCardFinal, dispatchInterrupt, resumeMutation, resumeNotice, subagentCardControls, type ChildCardStatus } from "../../../../protocol/client/work/session-controls.js"
import { subagentCard, subagentHeaderDropRank } from "../../../../protocol/client/work/subagent-line.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { parseSessionLink } from "../../../../protocol/client/session/session-links.js"
import { useClientExtensions } from "../../../context/agent-cards/client-extensions.js"
import { useNavigateUri } from "../../../context/navigation.js"
import { useLandingBackground } from "../../../context/transcript/landing-highlight.js"
import { useSubagentControls } from "../../../context/agent-cards/subagent-controls.js"
import { useTheme } from "../../../context/theme.js"
import { useTickPool } from "../../../context/tick-pool-context.js"
import { useRowWidth } from "../../../context/transcript/row-width.js"
import { useUnifiedToggle } from "../use-body-toggle.js"
import { createMeasuredWidth } from "../../../components/layout/create-measured-width.js"
import { hitsDrawnContent, hitsLabel } from "../../../terminal/content-hit.js"
import { bindStyledTextContent } from "../../../context/find/reactive-text.js"
import { hasSelectedCells } from "../../../terminal/selection.js"
import { displayWidth, truncateToWidth } from "../../../terminal/text.js"
import { BlockFrame, BLOCK_GUTTER_WIDTH } from "../block-frame.js"
import { childProcessControl, processControlChunks, rowProcessControl, type RowProcessControls } from "../stop-affordance.js"
import { chunkDisplayWidth, wrapToolRowChunks } from "../tools/tool-row-wrap.js"
import { subagentLineChunks } from "./agent-line.js"

export interface AgentGroupBlockProps {
  readonly block: AgentGroupBlockModel
  readonly roleView?: (sessionId: string) => RoleAssignmentView | undefined
  readonly childStatus?: (sessionId: string) => ChildCardStatus
  readonly processControls?: RowProcessControls
  /** The session whose transcript holds the card. */
  readonly sessionId?: string | undefined
}

/** Modules render their own activity; ordinary child runs share the kernel's compact activity row. */
export function AgentGroupBlock(props: AgentGroupBlockProps) {
  const clients = useClientExtensions()
  const extension = () => clients.find((client) => client.activity?.matches(props.block))?.activity
  return <Show when={extension()} fallback={<ChildActivityBlock {...props} />}>{(renderer) => renderer().render(props)}</Show>
}

function ChildActivityBlock(props: AgentGroupBlockProps) {
  const { theme } = useTheme()
  const renderer = useRenderer()
  const navigate = useNavigateUri()
  const rowWidth = useRowWidth()
  const measured = createMeasuredWidth(() => rowWidth.width() - BLOCK_GUTTER_WIDTH)
  const active = () => agentGroupInFlight(props.block)
  const clock = useTickPool().createSharedTick(1000, () => agentGroupClockRuns(props.block))
  const sessionId = () => parseSessionLink(props.block.linkUri)?.sessionId
  const role = () => { const id = sessionId(); return id === undefined ? undefined : props.roleView?.(id) }
  const child = () => { const id = sessionId(); return id === undefined ? undefined : props.childStatus?.(id) }
  const card = createMemo(() => { clock(); return subagentCard(props.block, { roles: role(), child: child(), now: Date.now(), timedHeader: true }) })
  const initializing = () => card().initializing
  const controls = useSubagentControls()
  const heldChild = createMemo(() => initializing() || props.block.copied || childCardFinal(props.block.status) ? undefined : sessionId())
  createEffect(on(heldChild, (id) => {
    if (id === undefined || controls === undefined) return
    const hold = controls.details.retain(id)
    onCleanup(() => hold.release())
  }))
  const row = () => { const id = heldChild(); return id === undefined ? undefined : controls?.details.view(id)?.row }
  const canOpen = () => !initializing() && sessionId() !== undefined && navigate !== undefined
  const action = useUnifiedToggle(() => canOpen(), () => { if (props.block.linkUri) navigate?.(props.block.linkUri) }, () => active(), (event) => controlAt(event) !== undefined || hitsDrawnContent(event))
  const offered = () => subagentCardControls(row(), active())
  const stop = () => initializing() ? undefined : childProcessControl(props.processControls, props.block.toolUseId, props.block.label, sessionId() !== undefined, offered().stop)
    ?? (active() ? rowProcessControl(props.processControls, props.block.toolUseId) : undefined)
  const headerControls = createMemo(() => {
    const items: { label: string; chunks: readonly TextChunk[]; dispatch: () => void }[] = []
    if (initializing()) return items
    const current = row()
    const primary = offered().primary
    if (primary !== null && current !== undefined && controls !== undefined) {
      const label = `\u00a0${primary}\u00a0`
      items.push({ label, chunks: [stFg(theme.text)("  "), stBg(theme.primary)(stFg(theme.background)(label))], dispatch: () => {
        if (primary === "interrupt") void dispatchInterrupt(controls.client, current).then((refusal) => { if (refusal) controls.report(refusal.reason, refusal.variant) })
        else void controls.client.dispatch(resumeMutation(current))
          .then((result) => {
            if (!result.ok) controls.report(result.error, "error")
            const notice = resumeNotice(result)
            if (notice) controls.report(notice, "info")
          })
          .catch((cause: unknown) => controls.report(errorMessage(cause), "error"))
      } })
    }
    const ending = stop()
    if (ending) items.push({ ...ending, chunks: processControlChunks(theme, ending.label) })
    return items
  })
  const line = () => card().line
  const header = createMemo(() => {
    const open = action.hovered() ? stBold(stFg(theme.primaryBright)("  ↗ Open")) : stFg(theme.primary)("  ↗ Open")
    const suffix = [...(canOpen() ? [open] : []), ...headerControls().flatMap(({ chunks }) => chunks)]
    const room = measured.width() - chunkDisplayWidth(suffix)
    const separator = " · "
    const parts = card().header.map(part => ({
      ...part, width: displayWidth(part.text) + (part.kind === "persona" ? 0 : separator.length),
    }))
    const through = subagentHeaderDropRank(parts, room)
    const shown = parts.filter(part => part.rank > through)
    const goalRoom = room - shown.reduce((sum, part) => part.kind === "goal" ? sum : sum + part.width, 0) - separator.length
    const chunks: TextChunk[] = []
    for (const part of shown) {
      if (part.kind === "persona") chunks.push(stBold(stFg(action.hovered() ? theme.textBright : theme.text)(part.text)))
      else {
        const text = part.kind === "goal" ? truncateToWidth(part.text, goalRoom, "…") : part.text
        if (text) chunks.push(stFg(theme.textSubtle)(separator + text))
      }
    }
    return new StyledText(wrapToolRowChunks([], [...chunks, ...suffix], measured.width()))
  })
  const lineContent = createMemo(() => new StyledText(subagentLineChunks(line(), measured.width(), theme)))
  const landingBackground = useLandingBackground(() => [props.block.id, props.block.toolUseId])
  function controlAt(event: MouseEvent) {
    const content = header().chunks.map((chunk) => chunk.text).join("")
    return headerControls().find((control) => hitsLabel(event, headerText, content, control.label))
  }
  function press(event: MouseEvent): void {
    const control = controlAt(event)
    if (control === undefined) action.handlers.onMouseUp(event)
    else if (!hasSelectedCells(renderer.getSelection())) { event.stopPropagation(); control.dispatch() }
  }
  let headerText: TextRenderable | undefined
  return <BlockFrame active={active}><box flexDirection="column" backgroundColor={landingBackground() ?? action.background()} {...action.handlers} onMouseUp={press}>
    <box ref={measured.ref} selectable={false} width="100%"><text ref={(el) => { headerText = el; bindStyledTextContent(header)(el) }} overflow="hidden" wrapMode="none" /></box>
    <Show when={!initializing()}><text ref={bindStyledTextContent(lineContent)} overflow="hidden" wrapMode="none" /></Show>
    <Show when={line().failureDetail}>{(detail) => <box paddingLeft={4}><text fg={theme.textMuted} overflow="hidden" wrapMode="none">{detail()}</text></box>}</Show>
  </box></BlockFrame>
}
