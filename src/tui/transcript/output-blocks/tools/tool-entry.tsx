/** @jsxImportSource @opentui/solid */

import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import { blockIdentity } from "../../../../protocol/transcript/block-identity.js"
import { toolActivity, toolProcess } from "../../../../protocol/client/chat/transcript/transcript-model.js"
import { showsMadePicture } from "../../../../protocol/client/chat/transcript/tool-run-category.js"
import { COMMAND_END_LABELS } from "../../../../protocol/client/work/background-index.js"
import { disclosedCommand, fileChangeDetail, fileDiffFiles, fileChangeHeading, fileChangeLines, isShellMutationEntry, isShellMutationRunning, mutationEvidenceNotices, presentsAsFileChange, presentsEvidence, rowHeadline, rowPresentation, rowWritePolicy, selectFileChangeBody, shellMutationFiles, showsShellMutationOutput } from "../../../../protocol/client/chat/transcript/file-change-body.js"
import { getToolDisplay } from "@infra/substrate/output/tools/tool-display-registry.js"
import { StyledText, bold as stBold, fg as stFg, type BoxRenderable, type MouseEvent, type TextChunk, type TextRenderable } from "@opentui/core"
import { highlightExecuteInputs, highlightToolDetail, linkifyChunks } from "@tui/adapters/tool-detail-highlight.js"
import { CollapsibleBox } from "@tui/components/layout/collapsible-box"
import { SyntaxCode, syntaxBodyStyledText } from "@tui/components/syntax-code.js"
import { useNavigateUri } from "@tui/context/navigation.js"
import { useTheme } from "@tui/context/theme"
import { useMutationEvidence } from "@tui/context/mutation-evidence.js"
import { useBodyToggle } from "@tui/transcript/output-blocks/use-body-toggle.js"
import { createMeasuredWidth } from "@tui/components/layout/create-measured-width.js"
import { bindSelectableStyledTextContent, bindStyledTextContent } from "@tui/context/find/reactive-text.js"
import { hitsDrawnContent, hitsLabel } from "@tui/terminal/content-hit.js"
import { stStrike } from "@tui/terminal/text-attributes.js"
import { BlankVerticalBarBorder, VerticalBarBorder } from "@tui/transcript/output-blocks/border"
import { type Accessor, batch, createEffect, createMemo, createSignal, For, Show } from "solid-js"
import { fileDisclosureKey, useBlockDisclosure } from "@tui/context/transcript/block-disclosure.js"
import { useLandingBackground } from "@tui/context/transcript/landing-highlight.js"
import type { DiffColorMode } from "../../../../orchestration/config/schema/schema.js"
import { BlockFrame, BLOCK_GUTTER_WIDTH } from "../block-frame.js"
import { useRowGeometry } from "@tui/context/transcript/row-geometry.js"
import { useRowWidth } from "@tui/context/transcript/row-width.js"
import { DiffPreview, MutationEvidencePreview, parseDiffs } from "./diff-preview.js"
import { Button } from "../../../components/controls/button.js"
import {
  getToolContentPreview,
  LIVE_EXECUTION_OUTPUT_TAIL_LIMIT,
  tailExecutionOutputLines,
  type ToolRenderEntry,
} from "../tool-entry-helpers.js"
import { wrapToolRowChunks } from "./tool-row-wrap.js"
import { useProcessToggle, processControlChunks, processorWaitChunks, rowProcessControl, rowWaitsForProcessor, type RowProcessControl, type RowProcessControls } from "../stop-affordance.js"
import { markToolResultMounted } from "../../../../infra/substrate/output/render-probe.js"
import { PreviewViewport } from "./preview-viewport.js"
import { MessageImages } from "../message-images.js"
import { ToolRow } from "./tool-row.js"
import { createLiveOutput, createOutputReading } from "./live-output.js"
import { createVisibleFetch } from "./visible-fetch.js"
import { disclosesAuthoredText, toolRowBody } from "./tool-row-body.js"
import type { MutationEvidenceHandle, MutationPatchHandle } from "../../../../protocol/client/chat/transcript/mutation-evidence.js"

/** How far a settled call's evidence is from taking the place of the proposal on screen. */
interface ProposalHandover {
  readonly handle: MutationEvidenceHandle
  /** The evidence can draw every row that the proposal shows, or is unavailable for good. */
  readonly ready: boolean
  readonly failed: boolean
  /** The patches of expanded files that are still short, each with the rows that it lacks. */
  readonly patches: readonly { readonly patch: MutationPatchHandle; readonly missingRows: number }[]
}

interface StreamingToolTextById { readonly [toolUseId: string]: ToolStreamingText }
interface ToolEntryProps {
  block: ToolRenderEntry
  /** Live partial tool-input text keyed by toolUseId; delivered by the output
   *  sync so per-token deltas bypass the block tree entirely. */
  streamingToolText?: StreamingToolTextById
  interrupted?: boolean
  diffColors?: Accessor<DiffColorMode>
  /** Lazy full-body fetch for a wire-truncated block: invoked with the block's
   *  durable identity while a disclosed body has remote-omitted lines. */
  onHydrateBody?: (blockId: string) => void
  rowControls?: RowProcessControls
  /** Non-tool client views retain their own block identity and do not mark a tool result as mounted. */
  disclosureId?: string
}

export function ToolEntry(props: ToolEntryProps) {
  return <Show when={props.block.personShell} fallback={<AgentToolEntry {...props} />}>
    <PersonShellRow {...props} />
  </Show>
}

function PersonShellRow(props: ToolEntryProps) {
  const rowWidth = useRowWidth()
  const measured = createMeasuredWidth(() => rowWidth.width() - BLOCK_GUTTER_WIDTH)
  return <BlockFrame active={() => toolProcess(props.rowControls?.status(), props.block.id).managed}>
    <box ref={measured.ref}>
      <ToolRow tool={props.block} streamingToolText={props.streamingToolText} rowControls={props.rowControls}
        onHydrateBody={props.onHydrateBody} availWidth={measured.width()} padLeft={0} hideStatusIcon />
    </box>
  </BlockFrame>
}

function AgentToolEntry(props: ToolEntryProps) {
  const themeCtx = useTheme()
  const { theme } = themeCtx
  const navigateUri = useNavigateUri()
  const openEvidence = useMutationEvidence()
  const evidence = () => props.block.mutationEvidence

  const rowWidth = useRowWidth()
  const measured = createMeasuredWidth(() => rowWidth.width() - BLOCK_GUTTER_WIDTH)
  const disclosure = useBlockDisclosure()
  const landingBackground = useLandingBackground(() => [props.block.id])
  const identity = () => props.disclosureId ?? blockIdentity(props.block)
  // A watched mutation has one disclosure, owned by its Watch row.
  const bodyKey = () => props.block.watchCommand ? toolRowBody(props.block, {}).key : `${identity()}#body`
  const toolAction = () => getToolDisplay(props.block.name).action
  /** The row starts open, and the reader has not chosen otherwise. */
  const opensItself = () => disclosure.disclosure(bodyKey()) === undefined && showsMadePicture({ action: toolAction(), imageCount: props.block.imageCount })
  const bodyExpanded = () => disclosure.disclosure(bodyKey()) ?? opensItself()
  const setBodyExpanded = (expanded: boolean) => disclosure.setDisclosure(bodyKey(), expanded)
  // Byte publications keep the metadata view, so they leave the file list and its dependents alone.
  const evidenceHandle = () => {
    const manifest = bodyExpanded() ? evidence()?.manifest : undefined
    return manifest === undefined ? undefined : openEvidence(identity(), manifest, props.block.executionCwd)
  }
  const evidenceMetadata = createMemo(() => evidenceHandle()?.files)
  const evidenceFiles = createMemo(() => evidenceMetadata()?.files.filter(entry => entry.kind === "applied" || entry.kind === "display") ?? [])
  const contentKey = () => `${identity()}#content`
  const isWrite = () => props.block.fileChangeKind === "create" || toolAction() === "file_write"
  const isFileChange = () => props.block.fileChangeKind !== undefined
  /** When false, the call's result text is not the body of the file either. */
  const presentsDiff = () => presentsEvidence(props.block)
  const isShellMutation = () => isShellMutationEntry(props.block)
  const showsSettledShellOutput = () => !props.block.watchCommand && showsShellMutationOutput(props.block, activeProcessControl() !== undefined)
  const presentsEdit = () => presentsAsFileChange(props.block)
  const previewsMutation = () => presentsEdit() || toolAction() === "file_edit"
  const fileRow = () => previewsMutation() || isWrite()
  const previewedEvidence = () => presentsDiff() ? evidence() : undefined
  const hasDiff = () => (previewedEvidence()?.applied ?? 0) > 0 || (previewedEvidence()?.omissions ?? 0) > 0 || (previewedEvidence()?.notApplied ?? 0) > 0
    || diffFiles().length > 0
  const fileCount = () => evidence()?.applied ?? diffFiles().length
  const hasFileDiffDisclosure = () => {
    const retained = evidence()
    return previewsMutation() && (retained === undefined ? diffFiles().length > 0 : retained.retainedFiles > 0)
  }
  const isMutationArtifact = () => presentsDiff() && !previewsMutation() && props.block.mutationEvidence !== undefined
  const authored = createMemo(() => disclosesAuthoredText(props.block))
  const inlineBody = () => authored() ? undefined : props.block.invocationBody
  const messageOutcome = () => props.block.name === "message_session"
  const hasOutcome = () => messageOutcome() && (props.block.status === "error" || props.block.status === "blocked")
  const content = () => authored() ? props.block.invocationBody?.content : hasOutcome() ? undefined : props.block.content
  const hasContent = () => (!presentsEdit() || showsSettledShellOutput()) && !!content()
  const streamingText = () => {
    if (props.block.status !== "streaming" || props.block.id === undefined) return undefined
    return props.streamingToolText?.[props.block.id]
  }
  const selectedFileBody = createMemo(() => selectFileChangeBody(props.block, streamingText()))
  const advisoryBody = createMemo(() => {
    const body = selectedFileBody()
    return body.kind === "advisory" ? body : undefined
  })
  const suppressesFileBody = () => isFileChange()
    && (props.block.status === "error" || selectedFileBody().kind === "advisory")
  const fileKey = (file: { readonly id: string; readonly path?: string }) =>
    fileDisclosureKey(disclosure, blockIdentity(props.block), file, props.block.fileChangeKind === "create" || props.block.fileChangeKind === "replace")
  /** A collapsed file needs only its page preview. An expanded one needs as many patch rows as its proposal shows.
   *  Once ready, the evidence stays on screen, so a file that is expanded later never brings the proposal back. */
  const handover = createMemo<ProposalHandover | undefined>((previous) => {
    const selected = selectedFileBody()
    const handle = evidenceHandle()
    if (selected.kind !== "actual" || selected.pendingProposal === undefined || handle === undefined) return undefined
    if (previous?.ready && previous.handle === handle) return previous
    const { files } = handle
    if (files.files.length === 0 && files.status !== "ready" && files.status !== "unavailable") {
      return { handle, ready: false, failed: files.status === "error", patches: [] }
    }
    const patches = fileDiffFiles(selected.pendingProposal).flatMap((proposed) => {
      const key = fileKey(proposed)
      if (disclosure.disclosure(key) !== true) return []
      const entry = files.files.find(candidate => (candidate.kind === "applied" || candidate.kind === "display")
        && fileKey({ id: candidate.file.path, path: candidate.file.displayPath }) === key)
      const patch = entry && handle.patch(entry)
      if (entry === undefined || patch === undefined || patch.view.status === "unavailable") return []
      const actual = fileDiffFiles(selected, true, "none", { files: { ...files, files: [entry] }, patch: patch.view })
      const loadedRows = actual.reduce((sum, file) => sum + file.rows.filter(row => !row.partial).length, 0)
      const missingRows = patch.view.complete ? 0 : proposed.renderedLines - loadedRows
      return patch.view.status === "ready" && missingRows <= 0 ? [] : [{ patch, missingRows }]
    })
    return { handle, ready: patches.length === 0, failed: patches.some(({ patch }) => patch.view.status === "error"), patches }
  })
  /** The proposal on screen: the call's own, and after the call settles the last one, until its evidence takes its place. */
  const proposal = createMemo(() => {
    const selected = selectedFileBody()
    return selected.kind === "proposed" ? selected : selected.kind === "actual" && handover()?.ready === false ? selected.pendingProposal : undefined
  })
  /** Continues what the evidence lacks. A failed read waits for the person's Retry. */
  const readEvidence = (retry: boolean) => {
    const current = handover()
    if (current === undefined || current.ready) return
    const { files } = current.handle
    if (files.files.length === 0 && (files.status === "idle" || (retry && files.status === "error"))) void current.handle.loadFiles()
    for (const { patch, missingRows } of current.patches) {
      const { status } = patch.view
      if (status === "idle" || status === "ready" || (retry && status === "error")) void patch.continue(missingRows)
    }
  }
  createEffect(() => readEvidence(false))
  // The evidence can have another height than the proposal, and a row that unmounts stops reading.
  // eslint-disable-next-line solid/reactivity -- the row reads the hold in its own geometry memo
  useRowGeometry().hold(() => handover()?.ready !== false || handover()?.failed === true)
  const proposedFiles = () => presentsEdit() ? proposal()?.proposedDiff.files ?? [] : []
  const diffFiles = createMemo((): readonly { readonly id: string; readonly path?: string }[] =>
    presentsEdit() && proposal() === undefined && selectedFileBody().kind === "actual" ? evidenceFiles().map(({ file }) => ({ id: file.path, path: file.displayPath })) : proposedFiles())
  const activeProcessControl = () => rowProcessControl(props.rowControls, props.block.id)
  const isActive = () => !isInterrupted() && toolActivity(props.block, {
    held: false,
    managed: toolProcess(props.rowControls?.status(), props.block.id).managed,
  }).active
  const shownLive = createLiveOutput(() => props.block, () => props.streamingToolText, bodyExpanded)
  const reading = createOutputReading(() => authored() ? undefined : shownLive())
  const executionOutput = reading.live
  const hasStreamingContent = () => !presentsEdit() && !!streamingText()?.content
  const hasExecutionOutput = () => (!presentsEdit() || showsSettledShellOutput()) && !!executionOutput()
  // Lines the derived-history wire edge omitted from this block; the full body
  // is fetched lazily on expand (onHydrateBody).
  const remoteContentOmitted = () => suppressesFileBody() || (isShellMutation() && !showsSettledShellOutput()) || authored() || hasOutcome() ? 0 : props.block.contentOmittedLines ?? 0
  const hasImages = () => (props.block.imageCount ?? 0) > 0
  const hasRemoteBody = () => remoteContentOmitted() > 0 || (props.block.invocationBodyOmittedBytes ?? 0) > 0
  const activeRowPresentation = createMemo(() => rowPresentation(props.block, activeProcessControl() !== undefined))
  // A row that shows its call's summary shows the command it hides in its body (PI-INTERACTION-198).
  const headline = createMemo(() => fileChangeHeading(props.block, selectedFileBody()) ?? (rowHeadline(activeRowPresentation()) || fileChangeDetail(selectedFileBody())))
  const changedLines = createMemo(() => fileChangeLines(props.block, selectedFileBody()))
  // Keyed by the command's text, so an update of the row's output never highlights it again.
  const command = createMemo(() => props.block.watchCommand ? undefined : disclosedCommand(props.block))
  const commandChunks = createMemo(() => {
    const text = command()
    return text === undefined ? undefined : highlightToolDetail(toolAction(), text, theme)
  })
  const commandContent = createMemo(() => new StyledText(commandChunks() ?? []))
  const hasExpandable = () => hasDiff() || hasContent() || hasStreamingContent() || hasExecutionOutput() || hasRemoteBody() || hasOutcome() || hasImages() || commandChunks() !== undefined
  const isInterrupted = () => props.block.status === "interrupted" || (props.interrupted === true && props.block.status !== "completed" && props.block.status !== "error" && props.block.status !== "blocked")

  createEffect(() => {
    const block = props.block
    if (props.disclosureId === undefined && block.status !== "pending" && block.status !== "streaming") markToolResultMounted(block.id)
  })

  // Disclosure lives in the transcript-scoped store, keyed by durable block
  // identity. Virtualization can unmount rows, so every file facet must restore.
  const fileDiffKey = (index: number) => {
    // A single-file header can be disclosed before its first metadata page.
    const samplePath = evidence()?.samples[index]?.path
    const source: { readonly id: string; readonly path?: string } = diffFiles()[index] ?? { id: samplePath ?? "file", ...(samplePath === undefined ? {} : { path: samplePath }) }
    return fileKey(source)
  }
  const fileDiffExpanded = (index: number) => disclosure.disclosure(fileDiffKey(index)) === true
  const setFileDiffExpanded = (index: number, expanded: boolean) => disclosure.setDisclosure(fileDiffKey(index), expanded)
  const contentExpanded = () => disclosure.disclosure(contentKey()) === true
  const setContentExpanded = (expanded: boolean) => disclosure.setDisclosure(contentKey(), expanded)
  // Mutation artifacts have no collapsed preview. Their existing body toggle
  // parses the complete diff when the user discloses it.
  const diffExpanded = () => contentExpanded() || (isMutationArtifact() && bodyExpanded())
  const hidesSingleHeading = () => previewsMutation() && !props.block.watchCommand
  const parsedDiff = createMemo(() => parseDiffs(
    bodyExpanded() ? proposedFiles() : [],
    hasFileDiffDisclosure() ? fileDiffExpanded : diffExpanded(),
    rowWritePolicy(props.block),
    hidesSingleHeading(),
  ))

  const [contentOverflow, setContentOverflow] = createSignal(false)
  // Each diff file view owns whether its collapsed preview hides content and reports it here.
  const [diffTruncation, setDiffTruncation] = createSignal<readonly boolean[]>([])
  const setFileTruncated = (index: number, truncated: boolean) => setDiffTruncation(previous => {
    if ((previous[index] === true) === truncated) return previous
    const next = [...previous]
    next[index] = truncated
    return next
  })
  const reportDiffTruncated = (index: number, truncated: boolean) => {
    setFileTruncated(index, truncated)
    return () => { setFileTruncated(index, false) }
  }
  const fileDiffTruncated = (index: number) => diffTruncation()[index] === true
  const diffTruncated = () => diffTruncation().some(Boolean)
  const anyFileDiffExpanded = () => diffFiles().some((_, index) => fileDiffExpanded(index))

  const keepsPreviewVisible = () => !fileRow() && !messageOutcome() && !authored() && !inlineBody() && hasStreamingContent()
  const showsBody = () => keepsPreviewVisible() || bodyExpanded()
  const contentPreview = createMemo(() => getToolContentPreview(showsBody() && hasContent() ? content() : undefined))
  const contentLineNumberDigits = createMemo(() => Math.max(1, String(contentPreview().totalLines).length))

  const renderedContent = createMemo(() =>
    contentExpanded() ? content() ?? "" : contentPreview().content
  )

  const executionOutputLines = createMemo(() => tailExecutionOutputLines(executionOutput(), LIVE_EXECUTION_OUTPUT_TAIL_LIMIT))

  // Live execution output and settled plain content share ONE renderable and
  // ONE StyledText memo: at completion the element's content is overwritten in
  // place. Two <Show> branches would unmount the live text and mount the final
  // body a frame later - a visible remove-and-replace flicker.
  const showsPlainContent = () => hasContent() && !hasExecutionOutput()
  const outputBodyVisible = () => hasExecutionOutput() || showsPlainContent()
  const outputBodyContent = createMemo<StyledText>(() => {
    if (!showsBody()) return new StyledText([])
    if (hasExecutionOutput()) return new StyledText([stFg(theme.textMuted)(executionOutputLines().join("\n"))])
    if (inlineBody() || !presentsDiff()) return new StyledText([stFg(theme.textMuted)(renderedContent())])
    return syntaxBodyStyledText({
      content: renderedContent(),
      filetype: authored() ? props.block.invocationBody?.filetype : props.block.filetype,
      theme,
      lineNumbers: !authored(),
      lineNumberWidth: contentLineNumberDigits(),
    })
  })
  const invocationBodyContent = createMemo(() => syntaxBodyStyledText({
    content: inlineBody()?.content ?? "",
    filetype: inlineBody()?.filetype,
    theme,
    colors: isWrite() ? themeCtx.writeSyntaxColors : undefined,
  }))

  const contentTruncated = () => contentPreview().truncated || (hasContent() && remoteContentOmitted() > 0) || contentOverflow()
  // Mutation artifacts use one body toggle: hidden, then complete. Other preview
  // content keeps the existing truncated-preview expansion behavior.
  const previewExpandable = () => !isMutationArtifact()
    && !hasFileDiffDisclosure()
    && (contentExpanded() || diffTruncated() || contentTruncated())

  const headerChevron = createMemo(() => {
    if (keepsPreviewVisible() && previewExpandable()) return contentExpanded() ? "▾" : "▸"
    if (!keepsPreviewVisible() && hasExpandable()) return bodyExpanded() ? "▾" : "▸"
    return null
  })

  const visibleFetch = createVisibleFetch()
  // A repave can strip an open body back to wire-omitted counts. Restore
  // what is visible, not an expansion remembered inside a closed file row.
  createEffect(() => {
    visibleFetch.hold(undefined)
    if (!showsBody()) return
    const revealed = () => hasFileDiffDisclosure() ? anyFileDiffExpanded() : contentExpanded() || !keepsPreviewVisible()
    if (!(hasImages() && props.block.images === undefined) && !(hasRemoteBody() && revealed())) return
    const id = identity()
    const hydrate = props.onHydrateBody
    if (opensItself()) visibleFetch.hold(() => hydrate?.(id))
    else hydrate?.(id)
  })

  const togglePreview = () => {
    batch(() => {
      // Keep an explicitly inspected live preview open when the result settles.
      if (keepsPreviewVisible()) setBodyExpanded(true)
      setContentExpanded(!contentExpanded())
    })
  }

  const canToggleHeader = () => headerChevron() !== null
  const navigableLinkUri = () => props.block.linkUri?.startsWith("flywheel://") ? props.block.linkUri : undefined

  const handleHeaderClick = () => {
    if (canToggleHeader()) {
      if (keepsPreviewVisible()) togglePreview()
      else {
        if (!bodyExpanded() && hasExecutionOutput()) setContentExpanded(true)
        setBodyExpanded(!bodyExpanded())
      }
      return
    }
    const uri = navigableLinkUri()
    if (uri && navigateUri) navigateUri(uri)
  }

  const headerClickable = () => canToggleHeader() || navigableLinkUri() != null

  // The header opens the row, not the whole patch. The file under the pointer
  // owns expansion; a lone file also takes clicks on the surrounding padding.
  const toggle = useProcessToggle(headerClickable, handleHeaderClick, () => hasExpandable() && showsBody(),
    controlAt, (event) => event.target === headerText && hitsDrawnContent(event))
  const bodyToggle = useBodyToggle(
    () => hasFileDiffDisclosure() ? fileCount() === 1 && (fileDiffTruncated(0) || fileDiffExpanded(0)) : previewExpandable(),
    () => {
      if (hasFileDiffDisclosure()) setFileDiffExpanded(0, !fileDiffExpanded(0))
      else togglePreview()
    },
  )

  const headerChunks = createMemo(() => {
    const hovered = toggle.hovered()
    const active = activeProcessControl() !== undefined
    const presentation = activeRowPresentation()
    // A shell mutation's detail names its files once they land, so it highlights
    // as a file tool's does; while it runs it is a plain status line, as a
    // summary shown in place of the command is.
    const plainLine = isShellMutationRunning(props.block, active) || presentation.summary !== undefined
    const detailAction = isShellMutation() && shellMutationFiles(props.block) !== undefined ? getToolDisplay("edit").action : toolAction()
    const label = presentation.name
    const prefix: TextChunk[] = []
    if (label) {
      const nameChunk = stFg(theme.chatCodeType)(label)
      prefix.push(isInterrupted() ? stStrike(nameChunk) : nameChunk)
    }

    const chunks: TextChunk[] = []
    const detail = headline()
    if (detail) {
      if (prefix.length > 0) prefix.push(stFg(theme.text)(" "))
      const uri = navigableLinkUri()
      // Nested Code Mode rows carry `[key=value, ...]` input summaries, not a
      // command line; route them by the row, not the (fallback) action.
      const highlighted = plainLine
        ? [stFg(theme.text)(detail)]
        : props.block.runCategoryOverride === "execute" && !isShellMutation()
          ? highlightExecuteInputs(detail.replace(/\s+/g, " "), theme)
          : highlightToolDetail(detailAction, detail, theme, props.block.linkUri)
      const styled = uri ? linkifyChunks(highlighted, uri) : highlighted
      // Hover lights the plain-text detail chunks; accent-colored chunks keep
      // their meaning.
      const lit = hovered ? styled.map((c) => c.fg === theme.text ? { ...c, fg: theme.textBright } : c) : styled
      chunks.push(...lit.map((c) => isInterrupted() ? stStrike(c) : c))
    }

    const lines = changedLines()
    const counts: TextChunk[] = []
    if (lines?.added) counts.push(stFg(theme.success)(` ${lines.added}`))
    if (lines?.removed) counts.push(stFg(theme.error)(` ${lines.removed}`))

    const suffix: TextChunk[] = []
    if (props.block.exitCode != null && props.block.exitCode !== 0) {
      suffix.push(stFg(theme.textMuted)(` (exit ${props.block.exitCode})`))
    }
    if (props.block.endedAs) suffix.push(stFg(theme.textMuted)(` · ${COMMAND_END_LABELS[props.block.endedAs]}`))

    if (props.block.status === "error" && !messageOutcome()) {
      suffix.push(stFg(theme.text)(" "), stFg(theme.textMuted)(props.block.errorMessage))
    }

    if (props.block.status === "blocked" && !messageOutcome()) {
      suffix.push(stFg(theme.text)(" "), stFg(theme.warning)(props.block.statusMessage))
    }

    const chevron = headerChevron()
    if (chevron) {
      suffix.push(stFg(theme.text)(" "), hovered
        ? stBold(stFg(theme.primaryBright)(chevron))
        : stFg(theme.primary)(chevron))
    }
    return { prefix, detail: chunks, counts, suffix }
  })
  const visibleHeaderChunks = createMemo(() => {
    const { prefix, detail, counts, suffix } = headerChunks()
    const control = activeProcessControl()
    const waiting = !isInterrupted() && rowWaitsForProcessor(props.rowControls, props.block)
    const end = [...suffix, ...(waiting ? processorWaitChunks(theme) : []), ...(control === undefined ? [] : processControlChunks(theme, control.label, toggle.controlHovered(control.label)))]
    const wrapped = (maxLines: number | undefined, tail: readonly TextChunk[]) => wrapToolRowChunks(prefix, detail, measured.width(), [], maxLines, tail)
    const limit = props.block.runCategoryOverride === "execute" ? 2 : undefined
    if (counts.length === 0) return wrapped(limit, end)
    // A message of any length can follow the counts, and a cut must not take the names to make room for it.
    if (props.block.status === "error" || props.block.status === "blocked") return wrapped(limit, [...counts, ...end])
    // The counts never add a line: the names give up the room that the counts need.
    const height = wrapped(limit, end).filter(chunk => chunk.text === "\n").length + 1
    return wrapped(height, [...counts, ...end])
  })
  const headerContent = createMemo(() => new StyledText(visibleHeaderChunks()))
  let headerText: TextRenderable | undefined

  // The whole body is the toggle target, so the note doubles
  // as the affordance hint in both directions.
  const contentTruncationNote = createMemo(() =>
    new StyledText([stFg(theme.textMuted)(
      contentExpanded() ? "  (click to collapse)" : contentOverflow()
        ? "  ... more content (click to expand)"
        : `  ... ${contentPreview().omitted + remoteContentOmitted()} more lines (click to expand)`,
    )])
  )

  function controlAt(event: MouseEvent): RowProcessControl | undefined {
    const control = activeProcessControl()
    return control !== undefined && hitsLabel(event, headerText, visibleHeaderChunks().map((chunk) => chunk.text).join(""), control.label) ? control : undefined
  }

  const header = () => (
    <box selectable={false} backgroundColor={toggle.background()}>
      <text
        ref={(el) => { headerText = el; bindStyledTextContent(headerContent)(el) }}
        overflow="hidden"
        wrapMode="none"
      />
    </box>
  )

  return <BlockFrame active={isActive}>
    <box
      ref={(box: BoxRenderable) => { measured.ref(box); visibleFetch.observe(box) }}
      flexDirection="column"
      backgroundColor={landingBackground()}
      {...toggle.handlers}
    >
      {/* A watched edit keeps its file previews below the same command row as a grouped watch. */}
      <Show when={props.block.watchCommand} fallback={header()}>
        <ToolRow
          tool={props.block}
          streamingToolText={props.streamingToolText}
          rowControls={props.rowControls}
          onHydrateBody={props.onHydrateBody}
          availWidth={measured.width()}
          padLeft={0}
          hideStatusIcon
        />
      </Show>
      <Show when={inlineBody() && !suppressesFileBody()}>
        <box paddingLeft={2} flexDirection="column">
          <text ref={bindSelectableStyledTextContent(invocationBodyContent)} wrapMode="word" />
        </box>
      </Show>
      <Show when={advisoryBody()}>
        {(advisory) => (
          <box paddingLeft={2}>
            <text fg={theme.warning} wrapMode="word">Preview check: {advisory().message}</text>
          </box>
        )}
      </Show>
      <For each={mutationEvidenceNotices(evidence())}>
        {(notice) => (
          <box paddingLeft={2}>
            <text fg={theme.warning} wrapMode="word">{notice}</text>
          </box>
        )}
      </For>
      <Show when={hasExpandable()}>
        <CollapsibleBox
          ref={bodyToggle.body}
          handlers={bodyToggle.handlers}
          expanded={showsBody()}
          border={["left"]}
          borderColor={theme.primary}
          customBorderChars={toggle.hovered() || bodyToggle.hovered() ? VerticalBarBorder : BlankVerticalBarBorder}
          paddingTop={proposal() === undefined ? 1 : 0}
          paddingBottom={1}
          paddingLeft={1}
          paddingRight={1}
        >
          {/* The label stands on the row that is blank otherwise, so no row moves when the evidence takes the place of the proposal. */}
          <Show when={proposal() !== undefined}>
            <box flexDirection="row" flexShrink={0}>
              <text fg={theme.textMuted} selectable={false}>Proposed changes</text>
              <Show when={handover()?.failed}>
                <text fg={theme.textMuted}> · Could not load change evidence.</text>
                <Button label="Retry" onPress={() => readEvidence(true)} />
              </Show>
            </box>
          </Show>
          <Show when={commandChunks() !== undefined}>
            <text ref={bindSelectableStyledTextContent(commandContent)} wrapMode="word" />
          </Show>
          <MessageImages images={props.block.images} />
          <Show when={messageOutcome() && props.block.status === "error" ? props.block.errorMessage : undefined}>
            {(message) => <text fg={theme.textMuted} wrapMode="word">{message()}</text>}
          </Show>
          <Show when={messageOutcome() && props.block.status === "blocked" ? props.block.statusMessage : undefined}>
            {(message) => <text fg={theme.warning} wrapMode="word">{message()}</text>}
          </Show>
          <Show when={proposedFiles().length > 0}>
            <DiffPreview
              parsed={parsedDiff()}
              onToggleFile={hasFileDiffDisclosure()
                ? (index) => setFileDiffExpanded(index, !fileDiffExpanded(index))
                : undefined}
              diffColors={props.diffColors}
              onTruncated={reportDiffTruncated}
            />
          </Show>
          <Show when={proposal() === undefined && previewedEvidence()}>
            {(manifest) => <MutationEvidencePreview
              ownerId={identity()}
              executionCwd={props.block.executionCwd}
              evidence={manifest()}
              expanded={hasFileDiffDisclosure() ? fileDiffExpanded : diffExpanded()}
              writes={rowWritePolicy(props.block)}
              hideSingleHeading={hidesSingleHeading()}
              showActions={presentsEdit()}
              onToggleFile={hasFileDiffDisclosure() ? (index) => setFileDiffExpanded(index, !fileDiffExpanded(index)) : undefined}
              diffColors={props.diffColors}
              onTruncated={reportDiffTruncated}
            />}
          </Show>
          <PreviewViewport
            expanded={contentExpanded() || hasExecutionOutput()}
            onOverflow={setContentOverflow}
          >
            <Show when={hasStreamingContent() && !hasContent()}>
              <SyntaxCode
                content={streamingText()?.content ?? ""}
                filetype={streamingText()?.filetype ?? props.block.filetype}
                lineNumbers
                streaming
                colors={isWrite() ? themeCtx.writeSyntaxColors : undefined}
              />
            </Show>
            <Show when={outputBodyVisible()}>
              <text ref={reading.bind(outputBodyContent, () => ({ source: hasExecutionOutput() ? executionOutputLines() : renderedContent().split("\n") }))} wrapMode="word" />
            </Show>
          </PreviewViewport>
          <Show when={(hasContent() || hasStreamingContent()) && !hasExecutionOutput()}>
            <Show when={contentExpanded() || contentTruncated()}>
              <text selectable={false} ref={bindStyledTextContent(contentTruncationNote)} />
            </Show>
          </Show>
        </CollapsibleBox>
      </Show>
    </box>
  </BlockFrame>
}
