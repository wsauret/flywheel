/** @jsxImportSource @opentui/solid */

import { MessageImages } from "../message-images.js"
import { TOOL_PREVIEW_LINE_LIMIT, type ToolStreamingText } from "@infra/substrate/events/output-blocks"
import { getToolDisplay } from "@infra/substrate/output/tools/tool-display-registry.js"
import { StyledText, blink, bold as stBold, fg as stFg, type BoxRenderable, type MouseEvent, type TextChunk, type TextRenderable } from "@opentui/core"
import { displayWidth } from "@tui/terminal/text.js"
import { highlightExecuteInputs, highlightToolDetail, linkifyChunks } from "@tui/adapters/tool-detail-highlight.js"
import { isStretchNoticeEntry, watchDeliveryWindow } from "../../../../protocol/transcript/notice-rows.js"
import { isRefusedLaunchEntry } from "../../../../protocol/transcript/refused-launch.js"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"
import { FindBlockScope } from "@tui/context/find/find-highlight.js"
import { toolActivity, toolProcess } from "../../../../protocol/client/chat/transcript/transcript-model.js"
import { personShellStatus } from "../../../../protocol/client/chat/person-shell.js"
import { useNavigateUri } from "@tui/context/navigation.js"
import { useTheme } from "@tui/context/theme"
import type { TuiTheme } from "@tui/context/theme/tui-theme.js"
import { bindSelectableStyledTextContent, bindStyledTextContent } from "@tui/context/find/reactive-text.js"
import { hitsDrawnContent, hitsLabel } from "@tui/terminal/content-hit.js"
import { hasSelectedCells } from "@tui/terminal/selection.js"
import { stStrike } from "@tui/terminal/text-attributes.js"
import { useBodyToggle, useUnifiedToggle } from "@tui/transcript/output-blocks/use-body-toggle.js"
import { useBlockDisclosure } from "@tui/context/transcript/block-disclosure.js"
import { WatchFindContext, WatchVisibilityContext } from "@tui/context/transcript/transcript-viewport.js"
import { useLandingBackground } from "@tui/context/transcript/landing-highlight.js"
import { useRenderer } from "@opentui/solid"
import { batch, createEffect, createMemo, Show, useContext } from "solid-js"
import { chunkDisplayWidth, truncateChunks, wrapToolRowChunks } from "./tool-row-wrap.js"
import { processControlChunks, processorWaitChunks, reservedControlChunks, reservesProcessControl, rowProcessControl, rowWaitsForProcessor, type RowProcessControl, type RowProcessControls } from "../stop-affordance.js"
import { LIVE_EXECUTION_OUTPUT_TAIL_LIMIT, tailExecutionOutputLines, type ToolRenderEntry } from "../tool-entry-helpers.js"
import { syntaxBodyStyledText } from "@tui/components/syntax-code.js"
import { disclosedCommand, fileChangeDetail, fileChangeHeading, isShellMutationRunning, rowPresentation, rowWritePolicy, selectFileChangeBody } from "../../../../protocol/client/chat/transcript/file-change-body.js"
import { mergeableRead, readRowLabel, readSummaryLabel, type CallLine } from "../../../../protocol/client/chat/transcript/tool-run-category.js"
import { splitLines } from "../markdown/format-token.js"
import { liveExecutionOutput, toolRowBody } from "./tool-row-body.js"
import { createVisibleFetch } from "./visible-fetch.js"
import { MutationEvidencePreview } from "./diff-preview.js"
import { BlankVerticalBarBorder, TreeRailBorder } from "../border.js"

const BULLET = "•"

interface StreamingToolTextById { readonly [toolUseId: string]: ToolStreamingText }
interface ToolRowProps {
  tool: ToolRenderEntry
  /** The shared heading owns disclosure. This row only toggles its preview. */
  readSection?: boolean
  /** The row heads a line of calls that `tool` opened. The same row shows the
   *  single call before, so it updates in place as calls join. Its owner
   *  renders the calls of an open line below it. */
  line?: { readonly shared: CallLine; readonly open: boolean; readonly toggle: () => void }
  /** The row is the last of a group whose script has not ended, so the script's next call can join its line. */
  awaitsCall?: boolean
  streamingToolText?: StreamingToolTextById
  interrupted?: boolean
  connector?: string
  // Rendered at the start of each wrapped continuation line (padded to the
  // prefix width) so multi-line rows stay visually attached to the tree rail.
  continuationConnector?: string
  // Width of the list container, measured once by the parent list so a newly
  // mounted row wraps correctly on its first frame (no per-row measurement,
  // no blank-then-reflow flicker as calls arrive).
  availWidth: number
  // Left pad, in columns. Defaults to 1 (the bordered tool list insets one
  // column from its border). The flat explore list passes 0 so the connector
  // corner aligns under the first letter of the group header.
  padLeft?: number
  // Grouped children carry no success glyph; the heading owns the run status.
  hideStatusIcon?: boolean
  // Never expandable: subagent-group children stay compact one-line rows, so
  // command output (live or final) is not disclosed.
  hideOutput?: boolean
  /** Lazy full-body fetch for a row whose output the derived wire edge
   *  withheld (contentOmittedLines > 0): invoked with the row's durable block
   *  identity while the row is expanded. */
  onHydrateBody?: (blockId: string) => void
  /** Keep the rows that contain a call open when a reader opens or closes it. */
  onToggleOutput?: (open: boolean) => void
  rowControls?: RowProcessControls
  /** The call's process runs where this row offers no control of it, as in a
   *  subagent card that reads its child session's processes. */
  live?: boolean
}

export function ToolRow(props: ToolRowProps) {
  const themeCtx = useTheme()
  const { theme } = themeCtx
  const navigateUri = useNavigateUri()
  const renderer = useRenderer()
  const isInterrupted = () => props.line ? !props.line.shared.reads && (props.line.shared.status === "interrupted" || (props.interrupted === true && props.line.shared.status === "active"))
    : props.tool.status === "interrupted" || (props.interrupted === true && props.tool.status !== "completed" && props.tool.status !== "error" && props.tool.status !== "blocked")

  const navigableLinkUri = createMemo(() => props.tool.linkUri?.startsWith("flywheel://") ? props.tool.linkUri : undefined)
  const action = createMemo(() => getToolDisplay(props.tool.name).action)
  const isWrite = () => props.tool.fileChangeKind === "create" || action() === "file_write"
  /** The call whose process the row controls. An open line leaves that to the rows below it. */
  const controlled = () => props.line === undefined ? props.tool : props.line.open ? undefined : props.line.shared.running
  const activeProcessControl = () => rowProcessControl(props.rowControls, controlled()?.id)
  const active = createMemo(() => props.line ? props.line.shared.status === "active" : props.live === true || toolActivity(props.tool, toolProcess(props.rowControls?.status(), props.tool.id)).active)
  const runningLine = () => isShellMutationRunning(props.tool, active())
  // A row that shows its call's summary shows the command it hides when it opens (PI-INTERACTION-198).
  const command = createMemo(() => props.hideOutput ? undefined : disclosedCommand(props.tool))
  const watchHit = useContext(WatchFindContext)
  // The body changes with every streamed chunk; the primitive memos below stop
  // that churn, so formatting reruns only when what it reads changes.
  const rowBody = createMemo(() => toolRowBody(props.tool, { hideOutput: props.hideOutput, streamingToolText: props.streamingToolText }))
  const authored = createMemo(() => rowBody().disclosesInvocation)
  const liveOutput = createMemo(() => authored() ? undefined : liveExecutionOutput(props.tool, props.streamingToolText))
  const hasInlineInvocationBody = createMemo(() => props.line === undefined && rowBody().inline)
  const hasExpandableOutput = createMemo(() => props.line === undefined && rowBody().expandable)
  const identity = createMemo(() => rowBody().identity)
  const outputKey = createMemo(() => rowBody().key)
  // Disclosure lives in the transcript-scoped store (see block-disclosure.ts):
  // virtualization unmounts far rows, and a remounted row must restore the
  // output the user left disclosed.
  const disclosure = useBlockDisclosure()
  const reportWatch = useContext(WatchVisibilityContext)
  const landingBackground = useLandingBackground(() => props.line === undefined ? [props.tool.id] : props.line.open ? [] : props.line.shared.members.map(member => member.id))
  const outputExpanded = () => props.readSection || (disclosure.disclosure(outputKey()) ?? !!props.tool.personShell)
  const contentKey = () => `${identity()}#content`
  const contentExpanded = () => disclosure.disclosure(contentKey()) === true
  const presentation = createMemo(() => {
    const tool = props.tool
    if (props.line) {
      const { presentation: shared, reads } = props.line.shared
      return reads || tool.presentation.summary === undefined ? shared : { ...shared, summary: shared.detail }
    }
    if (tool.watchCommand) return tool.presentation
    if (!mergeableRead(tool)) {
      const row = rowPresentation(tool, active())
      return { ...row, detail: fileChangeHeading(tool, selectFileChangeBody(tool, undefined)) ?? row.detail }
    }
    const detail = tool.status === "error" ? tool.presentation.detail : outputExpanded() ? readRowLabel(tool) : readSummaryLabel(tool)
    return { name: props.readSection ? "" : tool.presentation.name, detail }
  })
  const outputLines = createMemo(() => {
    if (!hasExpandableOutput() || !outputExpanded()) return { before: [], match: undefined }
    const liveContent = liveOutput()
    const content = authored() ? props.tool.invocationBody?.content : liveContent ?? props.tool.content
    const watch = props.tool.watchCommand
    // A person's command previews its latest lines, running or ended, so its final summary stays in view.
    const tail = props.tool.personShell !== undefined && !contentExpanded()
    if (!watch && !tail && (liveContent === undefined || props.readSection)) {
      const text = !authored() && content?.endsWith("\n") ? content.slice(0, -1) : content
      const before = text ? text.split("\n", contentExpanded() ? undefined : TOOL_PREVIEW_LINE_LIMIT + 1) : []
      return { before, match: undefined }
    }
    const lines = tailExecutionOutputLines(content, liveContent !== undefined ? LIVE_EXECUTION_OUTPUT_TAIL_LIMIT : undefined)
    const hit = watch && watchHit?.()
    if (watch && hit?.watch?.toolUseId === props.tool.id) {
      const parts = watchDeliveryWindow(watch.lineCount, lines, hit)
      if (parts) return { before: parts.before, match: { delivery: parts.delivery, after: parts.after, id: blockIdentity(hit) } }
    }
    const omitted = (watch?.lineCount ?? 0) - lines.length
    if (omitted > 0 && (content !== undefined || !props.tool.contentOmittedLines)) {
      lines.unshift(`${omitted} ${omitted === 1 ? "line" : "lines"} omitted`)
    }
    return { before: lines, match: undefined }
  })

  const visibleFetch = createVisibleFetch()
  // Hydration keys off the disclosed state, not the expanding click: a repave
  // can strip an already-expanded row's body down to a wire-omitted count
  // (e.g. the tool completes and the durable view replaces the live block),
  // and an expanded row must always show its lines. setBlockBody clears the
  // count, so a successful fetch never refires; the store reads a failed one
  // again by itself. A person's command carries its latest lines, so only a
  // deliberate expansion reads the rest.
  createEffect(() => {
    visibleFetch.hold(undefined)
    if (!outputExpanded() || !hasExpandableOutput()) return
    const omitted = authored() ? props.tool.invocationBodyOmittedBytes : props.tool.contentOmittedLines
    const omitsImages = (props.tool.imageCount ?? 0) > 0 && props.tool.images === undefined
    if ((!omitted && !omitsImages) || !props.onHydrateBody) return
    const hydrate = props.onHydrateBody
    if ((!props.readSection && !props.tool.personShell) || contentExpanded()) {
      hydrate(identity())
      return
    }
    if (props.tool.personShell) return
    // A body fetch returns the entire result. Wait for the preview to reach
    // the viewport, except when Find has already expanded its full content.
    const id = identity()
    visibleFetch.hold(() => hydrate(id))
  })

  const handleHeaderClick = () => {
    if (props.line) return props.line.toggle()
    if (hasExpandableOutput()) {
      const open = !outputExpanded()
      batch(() => {
        props.onToggleOutput?.(open)
        disclosure.setDisclosure(outputKey(), open)
      })
      return
    }
    const uri = navigableLinkUri()
    if (uri && navigateUri) navigateUri(uri)
  }

  const isClickable = () => props.line !== undefined || !props.readSection && (hasExpandableOutput() || navigableLinkUri() != null)
  // Nested rows light their connector. A standalone Watch has no connector
  // and uses the same background as the other top-level entries.
  const toggle = useUnifiedToggle(isClickable, handleHeaderClick, () => hasExpandableOutput() && outputExpanded(), (event) => controlAt(event) !== undefined || hitsDrawnContent(event))
  // Bold alone rarely thickens box-drawing characters.
  const railChunk = (text: string, running = false) => {
    const hovered = toggle.hovered()
    const color = running ? theme.success : hovered ? theme.primary : theme.textMuted
    return running || hovered
      ? stBold(stFg(color)(text.replace("│", "┃").replace("├", "┣").replace("└", "┗")))
      : stFg(color)(text)
  }

  const compactMutationDetail = createMemo(() => {
    if (!props.hideOutput || props.tool.presentation.detail !== "") return undefined
    const mutationEvidence = props.tool.mutationEvidence
    if (mutationEvidence !== undefined) return fileChangeDetail({ kind: "actual", mutationEvidence })
    return undefined
  })

  const bodyChunks = createMemo(() => {
    const line = props.line
    const chunks = toolBodyChunks({ ...props.tool, presentation: presentation() }, theme, {
      line: line !== undefined,
      interrupted: isInterrupted(),
      active: active(),
      runningLine: runningLine(),
      // Inline invocation rows carry their chevron after the source body;
      // disclosure-only invocation rows use the ordinary header chevron.
      expandable: line !== undefined || (!props.readSection && hasExpandableOutput() && !hasInlineInvocationBody()),
      expanded: line?.open ?? outputExpanded(),
      hovered: toggle.hovered(),
      linkUri: line ? undefined : navigableLinkUri(),
    }, compactMutationDetail())
    // Hover lights the plain-text chunks alongside the rail and chevron;
    // warnings, muted errors and shell highlights keep their colors.
    const light = (parts: TextChunk[]) => toggle.hovered()
      ? parts.map((c) => c.fg === theme.text ? { ...c, fg: theme.textBright } : c)
      : parts
    return { detail: light(chunks.detail), suffix: light(chunks.suffix) }
  })

  // Gutter rendered on the first line only; its display width sets the hanging
  // indent so wrapped detail lines align under the start of the detail.
  const prefixChunks = createMemo<TextChunk[]>(() => {
    const watch = props.tool.watchCommand
    const displayName = watch ? "Watch" : presentation().name
    const chunks: TextChunk[] = []
    const live = !isInterrupted() && active()
    const head: TextChunk[] = []
    if (props.connector) chunks.push(railChunk(props.connector, live))
    else if (live && !props.tool.personShell) head.push(blink(stFg(theme.success)("●")))
    else if (!props.hideStatusIcon) head.push(stFg(theme.warning)(BULLET))
    if (displayName) {
      const nameChunk = stFg(theme.chatCodeType)(displayName)
      head.push(isInterrupted() ? stStrike(nameChunk) : nameChunk)
    }
    for (const [idx, c] of head.entries()) {
      if (idx > 0) chunks.push(stFg(theme.text)(" "))
      chunks.push(c)
    }
    if (head.length > 0 && (bodyChunks().detail.length > 0 || bodyChunks().suffix.length > 0 || hasInlineInvocationBody())) chunks.push(stFg(theme.text)(" "))
    return chunks
  })

  // Wrap width is the parent list's laid-out width minus this row's paddingLeft.
  // Until the parent's first layout the width is unknown (availWidth stays 0);
  // render blank for that frame instead of an unwrapped line that visibly
  // re-wraps once measured.
  const continuationChunks = createMemo<TextChunk[]>(() => {
    // The last railed row has no resting continuation rail; on hover the bar
    // materializes into the blank indent column so every layout shows the same
    // full-height bracket. Rows without a connector (e.g. subagent-group
    // children) have no rail to extend and get none.
    const rail = props.continuationConnector ?? (props.connector && toggle.hovered() ? "│" : undefined)
    return rail ? [railChunk(rail)] : []
  })
  /** The count of a line, what its rows end with, then how many calls failed.
   *  A narrow row cuts the shared text first, then the ending, and never the
   *  count or the failures. */
  const lineCountChunks = (room: number): TextChunk[] => {
    const { count, ending, failures } = props.line?.shared ?? {}
    const text = (part: string) => {
      const chunk = stFg(toggle.hovered() ? theme.textBright : theme.text)(part)
      return isInterrupted() ? stStrike(chunk) : chunk
    }
    const counted = count ? [text(bodyChunks().detail.length > 0 ? ` ${count}` : count)] : []
    const failed = failures ? [stFg(theme.textMuted)(` ${failures}`)] : []
    const cut = Math.max(0, room - chunkDisplayWidth(counted) - chunkDisplayWidth(failed))
    return [...counted, ...(ending ? truncateChunks([text(` ${ending}`)], cut, stFg(theme.textMuted)("…")) : []), ...failed]
  }
  const rowChunks = createMemo(() => {
    const avail = Math.max(0, props.availWidth - (props.padLeft ?? 1))
    const body = bodyChunks()
    const suffix = [...body.suffix]
    const process = controlled()
    if (!isInterrupted() && process && rowWaitsForProcessor(props.rowControls, process)) suffix.push(...processorWaitChunks(theme))
    const control = activeProcessControl()
    if (control !== undefined) suffix.push(...processControlChunks(theme, control.label))
    else if (!isInterrupted() && (props.line && !props.line.open && props.awaitsCall ? reservesProcessControl(props.rowControls, props.tool, true) : reservesProcessControl(props.rowControls, process))) suffix.push(...reservedControlChunks(theme))
    if (avail === 0) return []
    const count = lineCountChunks(avail - chunkDisplayWidth(prefixChunks()) - chunkDisplayWidth(suffix))
    const wrapped = props.line || isRefusedLaunchEntry(props.tool)
      ? [...truncateChunks([...prefixChunks(), ...body.detail].map(singleLineChunk), avail - chunkDisplayWidth(count) - chunkDisplayWidth(suffix), stFg(theme.textMuted)("…")), ...count, ...suffix]
      : wrapToolRowChunks(prefixChunks(), body.detail, avail, continuationChunks(), props.tool.runCategoryOverride === "execute" ? 2 : undefined, suffix)
    // When the hover rail continues below this row's first line (wrapped
    // continuation lines, or an expanded output body), a terminating corner
    // becomes a tee so the bracket stays connected. At rest the last row has
    // no rail below and keeps its corner.
    if (toggle.hovered() && props.connector?.includes("└")) {
      const railBelow = wrapped.some((c) => c.text.includes("\n")) || (hasExpandableOutput() && outputExpanded())
      const first = wrapped[0]
      if (railBelow && first?.text.includes("┗")) {
        wrapped[0] = { ...first, text: first.text.replace("┗", "┣") }
      }
    }
    return wrapped
  })
  const rowContent = createMemo(() => new StyledText(rowChunks()))
  let rowText: TextRenderable | undefined
  const prefixWidth = createMemo(() => chunkDisplayWidth(prefixChunks()))
  // Expanded output lines carry the tree rail (or plain indent) as text, so
  // the rail stays unbroken through the output and survives in copied text.
  const outputPrefixChunks = createMemo<TextChunk[]>(() => {
    const rail = continuationChunks()
    // A row in a run hangs its output at the connector, under the first column
    // of its tool name, so a long name never pushes the output to the right
    // and every row of the run lines its output up in one column.
    const hangWidth = props.tool.personShell ? 2 : props.readSection ? 4 : props.connector ? displayWidth(props.connector) : prefixWidth()
    const pad = " ".repeat(Math.max(0, hangWidth - chunkDisplayWidth(rail)))
    return pad.length > 0 ? [...rail, stFg(theme.textMuted)(pad)] : [...rail]
  })
  // Keep the sliding tail in one renderable. Only Find splits it around
  // a delivery, so the selected text keeps its own occurrence numbers.
  /** Each logical body line wrapped under the output rail. The prefix is
   *  cloned per line: one TextChunk instance must not repeat in a
   *  StyledText, and wrapToolRowChunks spreads the prefix uncloned. */
  const wrapBodyLines = (lines: readonly TextChunk[][]): TextChunk[][] => {
    const avail = Math.max(0, props.availWidth - (props.padLeft ?? 1))
    return lines.map((line) => wrapToolRowChunks(outputPrefixChunks().map((chunk) => ({ ...chunk })), line, avail, continuationChunks()))
  }
  // The command a summary stands in for formats only while the row is open
  // and when the command changes, never on an update of the output tail.
  const commandLines = createMemo(() => {
    const shown = command()
    return shown === undefined || !outputExpanded() ? [] : wrapBodyLines(splitLines(toolDetailChunks({ ...props.tool, presentation: { name: "", detail: shown } }, theme, undefined, undefined)))
  })
  const wrapOutput = (lines: readonly string[]) => wrapBodyLines(lines.map(line => line ? [stFg(theme.textMuted)(line)] : []))
  const wrapAuthored = (lines: readonly string[]) => wrapBodyLines(splitLines(syntaxBodyStyledText({ content: lines.join("\n"), filetype: props.tool.invocationBody?.filetype, theme }).chunks))
  const previewLines = (lines: readonly string[], wrap: (lines: readonly string[]) => TextChunk[][]) => {
    if (!lines.length) return { lines: [], truncated: false }
    const live = () => liveOutput() !== undefined && !props.readSection
    const bounded = !contentExpanded() && !props.tool.watchCommand && (!live() || props.tool.personShell)
    const preview = <T,>(items: readonly T[]) => live() || props.tool.personShell ? items.slice(-TOOL_PREVIEW_LINE_LIMIT) : items.slice(0, TOOL_PREVIEW_LINE_LIMIT)
    // The wire can carry a person's tail alone and count the lines before it.
    const remote = props.tool.personShell !== undefined && (props.tool.contentOmittedLines ?? 0) > 0
    const visible = bounded ? preview(lines) : lines
    const wrapped = wrap(visible)
    if (!bounded) return { lines: wrapped, truncated: false }
    const rows = wrapped.flatMap(splitLines)
    return { lines: preview(rows), truncated: remote || lines.length > visible.length || rows.length > TOOL_PREVIEW_LINE_LIMIT }
  }
  // A script stands above its result, and each has its own preview, so a long script never hides its error.
  const resultLines = createMemo(() => {
    const content = authored() && outputExpanded() && props.tool.name !== "message_session" ? props.tool.content : undefined
    return content ? content.replace(/\n$/, "").split("\n", contentExpanded() ? undefined : TOOL_PREVIEW_LINE_LIMIT + 1) : []
  })
  const outputPreview = createMemo(() => {
    const { before } = outputLines()
    const result = previewLines(resultLines(), wrapOutput)
    const body = previewLines(before, authored() ? wrapAuthored : wrapOutput)
    const gap = body.lines.length > 0 && result.lines.length > 0 ? wrapOutput([""]) : []
    return { lines: [...body.lines, ...gap, ...result.lines], truncated: body.truncated || result.truncated }
  })
  const styledLines = (lines: TextChunk[][]) => {
    const chunks: TextChunk[] = []
    for (const line of lines) {
      if (chunks.length > 0) chunks.push({ __isChunk: true, text: "\n" })
      chunks.push(...line)
    }
    return new StyledText(chunks)
  }
  const outputContent = createMemo(() => styledLines([...commandLines(), ...outputPreview().lines]))
  const canTogglePreview = () => contentExpanded() || outputPreview().truncated
  const bodyToggle = useBodyToggle(canTogglePreview, () => disclosure.setDisclosure(contentKey(), !contentExpanded()))
  // An invocation body (a code script) folds into the row itself: the first
  // source line follows the label on the header line, continuation lines
  // carry the tree rail with a hanging indent so the run's rail never breaks,
  // and the disclosure chevron trails the last line so expanding reads as
  // "show this script's result". Each source line pre-wraps through
  // wrapToolRowChunks so soft-wrapped continuations also carry the rail;
  // the renderer's wrapMode never creates a rail-less line.
  const invocationRowContent = createMemo(() => {
    const body = hasInlineInvocationBody() ? props.tool.invocationBody : undefined
    if (body === undefined) return new StyledText([])
    const avail = Math.max(0, props.availWidth - (props.padLeft ?? 1))
    const styled = syntaxBodyStyledText({ content: body.content, filetype: body.filetype, theme, colors: isWrite() ? themeCtx.writeSyntaxColors : undefined })
    // Split the highlighted body into logical source lines so each line wraps
    // with its own rail prefix.
    const lines = splitLines(styled.chunks)
    const chunks: TextChunk[] = []
    for (const [idx, lineChunks] of lines.entries()) {
      const prefix = idx === 0
        ? [...prefixChunks(), ...bodyChunks().detail, ...bodyChunks().suffix, ...(bodyChunks().detail.length + bodyChunks().suffix.length > 0 ? [stFg(theme.text)(" ")] : [])]
        // Clone per line: one TextChunk instance must not repeat in a StyledText.
        : outputPrefixChunks().map((c) => ({ ...c }))
      if (idx > 0) chunks.push({ __isChunk: true, text: "\n" })
      chunks.push(...wrapToolRowChunks(prefix, lineChunks, avail, continuationChunks()))
    }
    if (hasExpandableOutput()) {
      const chevron = outputExpanded() ? "▾" : "▸"
      chunks.push(stFg(theme.text)(" "), toggle.hovered() ? stBold(stFg(theme.primaryBright)(chevron)) : stFg(theme.primary)(chevron))
    }
    // The hover rail continues below the first line, so a terminating corner
    // becomes a tee (same rule as rowChunks).
    if (toggle.hovered() && props.connector?.includes("└")) {
      const railBelow = chunks.some((c) => c.text.includes("\n")) || (hasExpandableOutput() && outputExpanded())
      const first = chunks[0]
      if (railBelow && first?.text.includes("┗")) {
        chunks[0] = { ...first, text: first.text.replace("┗", "┣") }
      }
    }
    return new StyledText(chunks)
  })

  function controlAt(event: MouseEvent): RowProcessControl | undefined {
    const control = activeProcessControl()
    return control !== undefined && hitsLabel(event, rowText, rowChunks().map((chunk) => chunk.text).join(""), control.label) ? control : undefined
  }

  function handleMouseUp(event: MouseEvent): void {
    const control = controlAt(event)
    if (control === undefined) {
      toggle.handlers.onMouseUp(event)
      return
    }
    if (hasSelectedCells(renderer.getSelection())) return
    event.stopPropagation()
    control.dispatch()
  }
  /** Names the heading a landing brings into view. The heading of a shared line
   *  has none, because its call has a row of its own below it. */
  const headingId = () => props.line ? undefined : `call-row:${props.tool.id}`
  return (
    <box
      flexDirection="column"
      ref={visibleFetch.observe}
      backgroundColor={landingBackground() ?? (props.connector ? undefined : toggle.background())}
      {...toggle.handlers}
      onMouseUp={handleMouseUp}
    >
      <Show
        when={hasInlineInvocationBody()}
        fallback={
          <box paddingLeft={props.padLeft ?? 1} ref={(header: BoxRenderable) => {
            // Text skips renderAfter. Its enclosing box spans just the wrapped header.
            // oxlint-disable-next-line solid/reactivity -- boundary: OpenTUI reads the current entry at paint time.
            header.renderAfter = function () {
              const watch = props.tool.watchCommand
              if (watch) reportWatch?.(props.tool.id, watch.lineCount, this)
            }
          }}>
            <text
              id={headingId()}
              ref={(el) => { rowText = el; bindStyledTextContent(rowContent)(el) }}
              wrapMode="word"
            />
          </box>
        }
      >
        <box paddingLeft={props.padLeft ?? 1}>
          <text id={headingId()} ref={bindSelectableStyledTextContent(invocationRowContent)} wrapMode="word" />
        </box>
      </Show>
      <Show when={hasExpandableOutput() && outputExpanded()}>
        {/* Hover lights the whole rail, but the inner toggle owns every body click. */}
        <box ref={(box: BoxRenderable) => { toggle.body(box); bodyToggle.body(box) }}
          {...bodyToggle.handlers} backgroundColor={props.readSection ? bodyToggle.background() : undefined}
          paddingLeft={props.padLeft ?? 1} flexDirection="column">
          <MessageImages images={props.tool.images} />
          <Show when={rowBody().disclosesEvidence ? props.tool.mutationEvidence : undefined} fallback={<>
            <Show when={!outputLines().match || outputContent().chunks.length}>
              <text ref={bindSelectableStyledTextContent(outputContent)} wrapMode="word" />
            </Show>
            <Show when={canTogglePreview()}>
              <text selectable={false} ref={bindStyledTextContent(() => styledLines(wrapOutput([contentExpanded() ? "(click to collapse)" : "... more content (click to expand)"])))} />
            </Show>
            <Show when={outputLines().match}>{hit => <>
              <FindBlockScope value={() => hit().id}>
                <text ref={bindStyledTextContent(() => styledLines(wrapOutput(hit().delivery)))} wrapMode="word" />
              </FindBlockScope>
              <Show when={hit().after.length}>
                <text ref={bindStyledTextContent(() => styledLines(wrapOutput(hit().after)))} wrapMode="word" />
              </Show>
            </>}</Show>
          </>}>
            {(evidence) => (
              // The rail runs on beside the evidence to the next row of the run.
              <box paddingLeft={1} flexShrink={0} border={["left"]} borderColor={theme.textMuted}
                customBorderChars={props.continuationConnector ? TreeRailBorder : BlankVerticalBarBorder}>
                <MutationEvidencePreview ownerId={identity()} evidence={evidence()} expanded writes={rowWritePolicy(props.tool)} />
              </box>
            )}
          </Show>
        </box>
      </Show>
    </box>
  )
}

function singleLineChunk(chunk: TextChunk): TextChunk {
  return { ...chunk, text: chunk.text.replace(/\s+/g, " ") }
}

function toolBodyChunks(
  tool: ToolRenderEntry,
  theme: TuiTheme,
  state: { line: boolean; interrupted: boolean; active: boolean; runningLine: boolean; expandable: boolean; expanded: boolean; hovered: boolean; linkUri: string | undefined },
  detailFallback: string | undefined,
) {
  // A running shell mutation's detail is a status line, and a summary shown in
  // place of a command is plain words: neither is a command to highlight.
  // Read labels already distinguish a linked file from a linked skill resource.
  const plain = tool.presentation.summary ?? (state.runningLine || mergeableRead(tool) ? tool.presentation.detail : undefined)
  const detail = plain !== undefined ? [stFg(theme.text)(plain)] : toolDetailChunks(tool, theme, state.linkUri, detailFallback)
  const status: TextChunk[] = []
  const watch = tool.watchCommand
  if (watch) {
    status.push(stFg(theme.textMuted)(` · ${watch.lineCount} ${watch.lineCount === 1 ? "line" : "lines"}`))
    if (watch.dropped) status.push(stFg(theme.warning)(` · ${watch.dropped} dropped`))
    if (watch.outcome) status.push(stFg(theme.text)(` · ${watch.outcome}`))
  }
  if (tool.personShell) {
    const label = personShellStatus(tool, state.active)
    const color = state.active ? theme.textSubtle : tool.personShell.outcome === "failed" || (tool.exitCode ?? 0) !== 0
      ? theme.error : tool.exitCode === 0 ? theme.success : theme.textMuted
    status.push(stFg(color)(` ·\u00a0${label.replace(" ", "\u00a0")}`))
    if (tool.executionCwd) status.push(stFg(theme.textMuted)(` ·\u00a0${tool.executionCwd}`))
  } else if (!watch?.outcome && !state.line) {
    // The one line of a refused launch keeps its chevron whole, so its reason
    // joins the detail, which the width cuts (PI-INTERACTION-224).
    appendToolExitAndError(isRefusedLaunchEntry(tool) ? detail : status, tool, theme)
  }
  const suffix = state.interrupted ? interruptedToolChunks(status, theme, state) : disclosureToolChunks(status, theme, state)
  if (suffix.length > 0 && detail.length > 0 && !suffix[0]?.text.startsWith(" ")) suffix.unshift(stFg(theme.text)(" "))
  return {
    detail: state.interrupted ? detail.map(stStrike) : detail,
    suffix,
  }
}

function toolDetailChunks(tool: ToolRenderEntry, theme: TuiTheme, linkUri: string | undefined, detailFallback: string | undefined): TextChunk[] {
  const detail = tool.presentation.detail || detailFallback
  if (!detail) return []
  // Nested Code Mode rows carry `[key=value, ...]` input summaries, and the
  // rows of a notice and a refused launch carry prose, not a command line:
  // route them by the row, not by the registry's fallback action for a name
  // it does not know.
  const styled = tool.runCategoryOverride === "execute"
    ? highlightExecuteInputs(detail.replace(/\s+/g, " "), theme)
    : highlightToolDetail(isStretchNoticeEntry(tool) || isRefusedLaunchEntry(tool) ? "ui_meta" : getToolDisplay(tool.name).action, detail, theme, tool.linkUri)
  return linkUri ? linkifyChunks(styled, linkUri) : styled
}

function appendToolExitAndError(chunks: TextChunk[], tool: ToolRenderEntry, theme: TuiTheme): void {
  if (tool.exitCode != null && tool.exitCode !== 0) chunks.push(stFg(theme.textMuted)(` (exit ${tool.exitCode})`))
  if (tool.status === "error") {
    if (chunks.length > 0) chunks.push(stFg(theme.text)(" "))
    chunks.push(stFg(theme.textMuted)(tool.errorMessage))
  }
  if (tool.status === "blocked") {
    if (chunks.length > 0) chunks.push(stFg(theme.text)(" "))
    chunks.push(stFg(theme.warning)(tool.statusMessage))
  }
}

function interruptedToolChunks(chunks: TextChunk[], theme: TuiTheme, state: { expandable: boolean; expanded: boolean; hovered: boolean }): TextChunk[] {
  const interruptedChunks = chunks.map(stStrike)
  if (interruptedChunks.length > 0) interruptedChunks.push(stFg(theme.text)(" "))
  interruptedChunks.push(stFg(theme.error)("Interrupted"))
  return disclosureToolChunks(interruptedChunks, theme, state)
}

function disclosureToolChunks(chunks: TextChunk[], theme: TuiTheme, state: { expandable: boolean; expanded: boolean; hovered: boolean }): TextChunk[] {
  if (!state.expandable) return chunks
  chunks.push(stFg(theme.text)(" "))
  const chevron = state.expanded ? "▾" : "▸"
  chunks.push(state.hovered ? stBold(stFg(theme.primaryBright)(chevron)) : stFg(theme.primary)(chevron))
  return chunks
}
