/** @jsxImportSource @opentui/solid */
import type { ChildCardStatus } from "../../../protocol/client/work/session-controls.js"
import type { ToolStreamingText } from "@infra/substrate/events/output-blocks"
import { chatInputImages } from "@infra/substrate/events/chat-input.js"
import type { BoxRenderable, Renderable, ScrollBoxRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { OpaqueBox } from "@tui/components/layout/opaque-box"
import { ShimmerText } from "@tui/components/activity/shimmer-text"
import { Spinner } from "@tui/components/activity/spinner"
import { ScrollPreserveProvider } from "@tui/context/transcript/scroll-preserve.js"
import { RowWidthProvider } from "@tui/context/transcript/row-width.js"
import { TranscriptViewportHeightProvider, WatchFindContext, WatchVisibilityContext } from "@tui/context/transcript/transcript-viewport.js"
import { watchRowView, type StretchNotice } from "../../../protocol/transcript/notice-rows.js"
import { ImageClipBottomProvider } from "@tui/context/attachment-images.js"
import { BlockDisclosureProvider } from "@tui/context/transcript/block-disclosure.js"
import { LandingTargetProvider } from "@tui/context/transcript/landing-highlight.js"
import { createFindHighlight, findColors, FindHighlightProvider, type FindSpot } from "@tui/context/find/find-highlight.js"
import type { FindMatcher } from "../../../protocol/transcript/transcript-find.js"
import type { FindLanding } from "./create-find-bar.js"
import { parseSessionLink } from "../../../protocol/client/session/session-links.js"
import { useTheme } from "@tui/context/theme"
import { type Accessor, createEffect, createMemo, createSignal, Index, type JSX, on, onCleanup, Show, untrack } from "solid-js"
import { probe } from "../../../infra/substrate/output/render-probe.js"
import { noticeText } from "../../../infra/substrate/events/session-notice.js"
import type { DiffColorMode } from "../../../orchestration/config/schema/schema.js"
import { createOutputScrollController, type OutputScrollControllerDeps } from "./create-output-scroll-controller.js"
import type { TranscriptSelectionAutoScroll } from "./transcript-selection-auto-scroll.js"
import type { WheelProfile } from "./output-window-wheel.js"
import type { OutputTranscriptView, TranscriptSnapshot } from "../transcript-store/output-transcript-cache-types.js"
import { snapshotSeeded } from "../transcript-store/output-transcript-cache-types.js"
import { BlockRenderer } from "../output-blocks/block-renderer.js"
import type { RowProcessControls } from "../output-blocks/stop-affordance.js"
import { toolRunDisclosureKey } from "../output-blocks/visible-output-blocks.js"
import { callLineKey, toolRowBody } from "../output-blocks/tools/tool-row-body.js"
import { createOutputWindowRenderDiagnostics } from "./output-window-diagnostics.js"
import { createTranscriptWindowProjector, insetRow, targetTimelineRow, type InsetRow, type TranscriptWindowProjection } from "./output-window-projection.js"
import { TranscriptViewport } from "./output-window-viewport.js"
import { createMountedRowRegistry, createSlotSignal, type TranscriptLayoutSlot } from "./output-window-scroll.js"
import { SessionIntroBlock, type SessionIntroProps } from "../welcome-notice.js"
import { shownQueuedRows, undeliveredNotice, type LocalChatSubmission } from "../../../protocol/client/chat/chat-submissions.js"
import { UserMessageBlock } from "../output-blocks/messages/user-message-block.js"
import { Button } from "../../components/controls/button.js"
import type { TuiTranscriptInset } from "../../tui-module.js"
import { returnToLatestLabel, unseenMessageCount } from "../../../protocol/client/chat/transcript/return-to-latest.js"
import { blockIdentity } from "../../../protocol/transcript/block-identity.js"

export type OutputWindowCommandType = "page-up" | "page-down" | "half-page-up" | "half-page-down" | "top" | "bottom"
export type OutputWindowCommand =
  | { readonly id: number; readonly type: OutputWindowCommandType }
  | { readonly id: number; readonly type: "block"; readonly entryId: string; readonly question?: AbortSignal }

/** How long the card a block command lands on keeps its highlight. */
const LANDING_HIGHLIGHT_MS = 3000

interface StreamingToolTextById { readonly [toolUseId: string]: ToolStreamingText }
interface OutputWindowProps {
  transcript: OutputTranscriptView
  /** Per-session layout memory (measured heights + scroll position). Survives
   *  the keyed remount so a tab switch back re-renders at exact positions. */
  layoutSlot: TranscriptLayoutSlot
  sessionIntro: SessionIntroProps
  /** The session's agent is working. An empty transcript then shows that a
   *  worker is starting instead of nothing. */
  running: boolean
  /** The shell keeps this viewport mounted while an overlay hides it. */
  covered?: boolean
  showThinking?: boolean
  streamingToolText?: StreamingToolTextById
  diffColors?: Accessor<DiffColorMode>
  command?: OutputWindowCommand
  onNearEdge?: OutputScrollControllerDeps["onNearEdge"]
  captureScrollbox?: (el: ScrollBoxRenderable) => void
  registerSelectionAutoScroll?: (controller: TranscriptSelectionAutoScroll) => () => void
  processControls?: RowProcessControls
  /** What a child session waits on, such as "Waiting on parent", for its card. */
  childStatus?: (sessionId: string) => ChildCardStatus
  /** Follows the role and status readings of the children the cards show. */
  ensureChildViews?: (sessionIds: readonly string[]) => void
  localSubmissions?: readonly LocalChatSubmission[]
  /** The recalled messages, whose queued rows no longer show (`ChatSubmissions.recalled`). */
  recalledSubmissions?: ReadonlySet<string>
  /** How the terminal reports the wheel; the host terminal's when absent. */
  wheel?: WheelProfile
  /** The find bar's matcher, whose matches the transcript paints, and the
   *  match it moved to last, which the transcript lands on. */
  find?: { readonly matcher: Accessor<FindMatcher | undefined>; readonly landing: Accessor<FindLanding | undefined> }
  /** The find bar floats over the top right of the transcript. */
  findBar?: JSX.Element
  /** Stands between two rows, such as a summary of what the person missed. */
  inset?: TuiTranscriptInset
  /** Draws what follows the transcript's last row and scrolls with it, such as
   *  why a workflow agent failed. It never shows before the last row does. */
  end?: () => JSX.Element
}

/** The collapsible regions of a block that a find landing opens, by block kind. */
const FIND_DISCLOSURE_FACETS = new Map<string, readonly string[]>([
  ["tool", ["body", "content", "output"]],
  ["thinking", ["thinking"]],
  ["userMessage", ["initial"]],
])

/** The transcript head is visible territory: the hydrated window starts at
 *  block 0, or the session is empty. While a snapshot is absent or loading (a
 *  reopened evicted session's round-trip), the head is UNKNOWN - rendering
 *  head furniture (the session intro card) then would flash it for the load
 *  duration: the tab-switch "box" flicker. */
function atTranscriptHead(snapshot: TranscriptSnapshot | undefined): boolean {
  if (!snapshot || snapshot.status.kind === "loading") return false
  return snapshot.window.startBlockIndex === 0 || snapshot.totalBlocks === 0
}

export function OutputWindow(props: OutputWindowProps) {
  const themeCtx = useTheme()
  const renderer = useRenderer()
  const transcript = untrack(() => props.transcript)
  // Static per mount like the transcript: the keyed <Show> remounts on session
  // change, so the slot never changes within a mount.
  const layoutSlot = untrack(() => props.layoutSlot)
  const snapshot = createMemo<TranscriptSnapshot | undefined>(() => transcript.visibleRange())
  const atTopOfHistory = () => atTranscriptHead(snapshot())
  const showIntro = () => atTopOfHistory() && props.sessionIntro.sessionKind() === "chat"
  // Cache the settled prefix's rows; each streaming flush
  // re-projects only the volatile suffix.
  const projectWindow = createTranscriptWindowProjector()
  // The blocks change with every streaming flush, and the place only with their number, their origin, or the inset.
  const loaded = createMemo(() => {
    const snap = snapshot()
    return snap && `${snap.generation} ${snap.seedEpoch} ${snap.window.startBlockIndex} ${snap.blocks.length} ${snap.window.hasAfter}`
  })
  const insetIndex = createMemo(() => {
    const place = props.inset?.place()
    if (place === undefined || loaded() === undefined) return undefined
    return untrack(() => { const snap = snapshot(); return snap && place(snap.blocks, !snap.window.hasAfter) })
  })
  const projection = createMemo<TranscriptWindowProjection>(() => {
    probe("ow.timeline")
    try {
      const snap = snapshot()
      const index = insetIndex()
      const anchor = index === undefined ? undefined : snap?.blocks[index]
      if (anchor) layoutSlot.breakAfter = blockIdentity(anchor)
      return projectWindow(snap, props.showThinking, layoutSlot.breakAfter)
    } catch (error) {
      return untrack(() => transcript.reportProjectionFailure(error))
    }
  })
  const insetAt = createMemo<InsetRow | undefined>(() => {
    const index = insetIndex()
    return index === undefined ? undefined : insetRow(projection(), (untrack(snapshot)?.window.startBlockIndex ?? 0) + index)
  }, undefined, { equals: (a, b) => a?.blockIndex === b?.blockIndex && a?.side === b?.side })
  createEffect(() => {
    const sessionIds = projection().timelineBlocks.flatMap((block) => {
      if (block.kind !== "agentGroup") return []
      const sessionId = parseSessionLink(block.linkUri)?.sessionId
      return sessionId === undefined ? [] : [sessionId]
    })
    props.ensureChildViews?.([...new Set(sessionIds)])
  })
  // An empty pane says why it shows nothing when the transcript could not be
  // read or the runtime has none to give.
  const emptyNotice = createMemo(() => {
    const status = snapshot()?.status
    if (status?.kind === "recovery-failed") return "Output recovery failed. The transcript may be stale."
    return status?.kind === "unavailable" ? noticeText(status.notice) : undefined
  })
  // The intro renders inside the scrollbox above the transcript rows; its
  // measured height is the leading extent the scroll controller's anchor math
  // subtracts (and re-adds) so offsets stay block-accurate at the head. Seeded
  // from the slot's persisted leading rows: the controller's restored state
  // remembers the prior mount's intro height, so a fresh 0 here would make the
  // first frame compute a spurious leading delta and paint one frame shifted
  // up before the intro re-measures (the tab-switch bounce).
  const [introRows, setIntroRows] = createSignal(layoutSlot.scroll?.lastLeadingRows ?? 0)
  // Queued user messages overlay the scrollbox bottom (so the scrollbar spans
  // the full transcript area); a trailing spacer of the overlay's measured
  // height keeps the real tail scrollable above it, faking the message "into"
  // the scroll range while it stays anchored until un-queued. Seeded from the
  // slot for the same reason as introRows: a 0-row spacer on remount shrinks
  // the scroll extent for one frame and the restored offset paints clamped.
  const [pendingRows, setPendingRows] = createSlotSignal(layoutSlot, "pendingRows")
  const [endRows, setEndRows] = createSignal(0)
  const showEnd = () => {
    const current = snapshot()
    return current !== undefined && current.status.kind !== "loading" && !current.window.hasAfter
  }
  const queuedBlocks = createMemo(() => {
    const { pendingBlocks } = projection()
    return props.recalledSubmissions === undefined ? pendingBlocks : shownQueuedRows(pendingBlocks, props.recalledSubmissions)
  })
  const hasPending = () => queuedBlocks().length > 0 || (props.localSubmissions?.length ?? 0) > 0
  // The row-width channel: blocks that wrap their own content (tool lists)
  // seed their wrap width from the shared row width instead of discovering it
  // per mount through a post-mount resize (a blank line that re-wraps a frame
  // later - a transient the height pipeline would record as real). Slot-
  // persisted so a remounted session wraps final shapes on its first layout;
  // the viewport's top spacer reports the live value.
  const [rowWidth, setRowWidth] = createSlotSignal(layoutSlot, "rowWidth")
  // The overlay unmounts when the pending queue drains; zero the persisted
  // height so a later remount does not seed a spacer for blocks long gone.
  createEffect(() => {
    if (hasPending()) return
    setPendingRows(0)
  })
  // Mounted rows register here: the scroll controller holds its reading
  // anchor on their source text and requests fresh measurements after a
  // width change or demotion (see MountedRowRegistry in output-window-scroll.ts).
  const mountedRows = createMountedRowRegistry()
  const unindexedRows = () => (showIntro() ? introRows() : 0) + (showEnd() ? endRows() : 0) + pendingRows()
  const scroll = createOutputScrollController({
    snapshot,
    projection,
    showThinking: () => props.showThinking ?? false,
    slot: layoutSlot,
    onNearEdge: (direction) => props.onNearEdge?.(direction),
    transcript,
    updateSelection: (current, x, y) => renderer.updateSelection(current, x, y),
    leadingRows: () => (showIntro() ? introRows() : 0),
    unindexedRows,
    mountedRows,
    wheel: untrack(() => props.wheel),
  })
  const unseen = createMemo(() => {
    const baseline = scroll.returnToLatestBaseline()
    return baseline === undefined ? 0 : unseenMessageCount(baseline, transcript.visibleMessageCount()).unseen
  })
  createEffect(() => {
    const snap = snapshot()
    const following = scroll.returnToLatestBaseline() === undefined
    if (!snap) return
    const { first, last, bufferFirst, bufferLast } = scroll.readerSpan()
    const start = snap.window.startBlockIndex ?? 0
    const nearby = [bufferFirst, bufferLast].flatMap((blockIndex) => {
      const block = snap.blocks[Math.min(snap.blocks.length - 1, Math.max(0, blockIndex - start))]
      return block === undefined ? [] : [blockIdentity(block)]
    })
    // Only a detached reader recovers by identity. At the live end even one
    // visible tool group can contain thousands of blocks.
    if (following) return transcript.protectReader({ following, nearby, blockIds: [] })
    const after = projection().timelineBlockIndices.find((blockIndex) => blockIndex > last) ?? (snap.window.endBlockIndex ?? last) + 1
    transcript.protectReader({ following, nearby, blockIds: snap.blocks.slice(Math.max(0, first - start), Math.max(0, after - start)).map(blockIdentity) })
  })
  const latestLabel = () => `${returnToLatestLabel(unseen())} ↓`
  const latestWidth = () => latestLabel().length + 2
  const transcriptRows = () => scroll.viewport().viewportRows
  const dockRows = createMemo(() => Math.max(1, Math.floor(transcriptRows() / 2)))
  let mainScrollbox: ScrollBoxRenderable | undefined
  function paintedWatch(toolUseId: string, count: number, header: Renderable): void {
    const viewport = mainScrollbox?.viewport
    if (!viewport || props.covered || header.height === 0) return
    const bottom = viewport.screenY + viewport.height - pendingRows()
    if (header.screenY < bottom && header.screenY + header.height > viewport.screenY) {
      transcript.markWatchSeen?.(toolUseId, count)
    }
  }
  const imageClipBottom = () => hasPending() && mainScrollbox
    ? mainScrollbox.viewport.screenY + mainScrollbox.viewport.height - pendingRows()
    : undefined
  const unregisterSelectionAutoScroll = untrack(() => props.registerSelectionAutoScroll?.(scroll.selectionAutoScroll))
  onCleanup(() => unregisterSelectionAutoScroll?.())
  createOutputWindowRenderDiagnostics({ freshness: transcript.freshness, snapshot, projection })
  // A landing marks its card for a while so the eye finds it after the jump;
  // the next landing replaces the target and restarts the time.
  const [landingTarget, setLandingTarget] = createSignal<string>()
  let landingTimer: ReturnType<typeof setTimeout> | undefined
  function highlightLanding(entryId: string): void {
    clearTimeout(landingTimer)
    setLandingTarget(entryId)
    landingTimer = setTimeout(() => setLandingTarget(undefined), LANDING_HIGHLIGHT_MS)
  }
  onCleanup(() => clearTimeout(landingTimer))
  // A find landing lands on its block and then on the match within it. The
  // block's entry stays known so that a match that shows only after the
  // landing, such as in a body that loads, can still scroll into view. While
  // no rendered text of the block shows the match, the block holds the mark.
  let findEntryId: string | undefined
  const [findMark, setFindMark] = createSignal<string>()
  const markedTarget = () => findMark() ?? landingTarget()
  const matchColors = createMemo(() => findColors(themeCtx.theme))
  const findHighlight = createFindHighlight({
    matcher: () => props.find?.matcher(),
    colors: matchColors,
    reveal: (spot) => {
      const entryId = findEntryId
      const blockIndex = entryId === undefined ? undefined : untrack(() => targetTimelineRow(projection(), entryId))?.blockIndex
      if (blockIndex === undefined) return
      setFindMark(undefined)
      scroll.toBlock(blockIndex, () => findRow(blockIndex, spot))
    },
  })
  function findRow(blockIndex: number, spot: FindSpot): number | undefined {
    const within = mountedRows.rowWithin(blockIndex, spot.el)
    return within === undefined ? undefined : within + spot.line
  }
  /** The absolute index of the row that shows `entryId`. A row inside a
   *  collapsed tool run or line shows only once both open, so this opens them. */
  function revealTimelineRow(entryId: string) {
    const target = untrack(() => targetTimelineRow(projection(), entryId))
    if (!target) return
    const { row, blockIndex } = target
    const member = row.kind === "toolRun" ? row.children.find(child => child.id === entryId) : undefined
    if (row.kind === "toolRun") transcript.setDisclosure(toolRunDisclosureKey(row), true)
    if (member) transcript.setDisclosure(callLineKey(member), true)
    const tool = row.kind === "tool" ? row : member
    // A compact message or notice keeps its native identity but discloses
    // its content through the same row as a command.
    if (tool && (tool.watchCommand || member?.disclosureId)) transcript.setDisclosure(toolRowBody(tool, {}).key, true)
    // A call that shares its block with others can lie outside the view when
    // the block is centred, so the landing centres the call's own heading.
    const sharesBlock = row.kind === "toolRun" && row.children.length > 1
    return {
      ...target,
      focus: tool && (tool.watchCommand || sharesBlock) ? () => {
        const header = mainScrollbox?.content.findDescendantById(`call-row:${tool.id}`)
        return header && mountedRows.rowWithin(blockIndex, header)
      } : undefined,
    }
  }
  let disposed = false
  onCleanup(() => { disposed = true })
  const [watchHit, setWatchHit] = createSignal<StretchNotice>()
  function landOnMatch(landing: FindLanding, delivery?: StretchNotice): void {
    const kind = landing.blockId.slice(0, landing.blockId.indexOf(":"))
    for (const facet of FIND_DISCLOSURE_FACETS.get(kind) ?? []) transcript.setDisclosure(`${landing.blockId}#${facet}`, true)
    const entryId = landing.blockId.slice(landing.blockId.indexOf(":") + 1)
    void transcript.loadAround(entryId).then(() => {
      // A landing that a close, a new pattern, or a later move replaced
      // while its page loaded no longer moves the transcript.
      if (disposed || untrack(() => props.find?.landing()?.id) !== landing.id) return
      if (kind === "system") {
        const notice = snapshot()?.blocks.find(block => blockIdentity(block) === landing.blockId)
        if (notice?.kind === "system" && notice.watch?.toolUseId !== undefined) {
          landOnMatch({ ...landing, blockId: `tool:${notice.watch.toolUseId}` }, notice)
          return
        }
      }
      const target = revealTimelineRow(entryId)
      if (!target) return
      const { blockIndex, focus } = target
      const match = props.find?.matcher()
      let visible = { blockId: landing.blockId, occurrence: landing.occurrence }
      if (delivery?.watch && match) {
        // Find indexes the notice's header before its lines. Only the lines
        // keep their own text scope inside the disclosed command.
        const { label, counts, ending } = watchRowView({ watch: delivery.watch, message: delivery.message }, true)
        const occurrence = landing.occurrence - match([label, counts, ending].filter(Boolean).join("\n")).length
        if (occurrence >= 0) {
          setWatchHit(delivery)
          visible = { blockId: blockIdentity(delivery), occurrence }
        }
      }
      findEntryId = entryId
      scroll.toBlock(blockIndex, () => {
        const spot = findHighlight.locate(visible)
        setFindMark(spot === undefined ? visible.blockId.slice(visible.blockId.indexOf(":") + 1) : undefined)
        return spot === undefined ? focus?.() : findRow(blockIndex, spot)
      })
    }).catch(() => {})
  }
  createEffect(on(() => props.find?.landing(), (landing) => {
    findEntryId = undefined
    setFindMark(undefined)
    setWatchHit(undefined)
    if (landing === undefined) {
      findHighlight.clear()
      return
    }
    untrack(() => landOnMatch(landing))
  }))
  let lastCommandId = untrack(() => props.command?.id ?? 0)
  function runCommand(command: OutputWindowCommand): void {
    switch (command.type) {
      case "top": return scroll.toTop()
      case "bottom": return scroll.toBottom()
      case "block":
        void transcript.loadAround(command.entryId).then(() => {
          if (disposed || command.id !== lastCommandId || command.question?.aborted) return
          const target = revealTimelineRow(command.entryId)
          if (!target) return
          scroll.toBlock(target.blockIndex, target.focus, command.question)
          highlightLanding(command.entryId)
        }).catch(() => {})
        return
      default: return scroll.page(command.type)
    }
  }
  createEffect(() => {
    const command = props.command
    if (!command || command.id === lastCommandId) return
    lastCommandId = command.id
    untrack(() => runCommand(command))
  })
  const hasContent = () => (snapshot()?.blocks.length ?? 0) > 0
  // Loading gates (see output-transcript-cache-types.ts): the intro card and
  // the "Starting worker..." label must not flash during a reopened session's
  // load round-trip. A running session whose transcript is still loading is
  // not starting a worker.
  const seeded = () => snapshotSeeded(snapshot())
  return (
    <BlockDisclosureProvider value={transcript}>
    <WatchFindContext.Provider value={watchHit}>
    <WatchVisibilityContext.Provider value={paintedWatch}>
    <RowWidthProvider value={{ width: rowWidth, report: setRowWidth }}>
    <ScrollPreserveProvider value={scroll}>
    <TranscriptViewportHeightProvider value={transcriptRows}>
    <LandingTargetProvider value={markedTarget}>
    <FindHighlightProvider value={findHighlight}>
      <box flexDirection="column" flexGrow={1}>
        <box paddingLeft={1} paddingRight={0} flexDirection="column" flexGrow={1} position="relative">
          <scrollbox
            ref={(el: ScrollBoxRenderable) => {
              mainScrollbox = el
              scroll.attach(el)
              props.captureScrollbox?.(el)
            }}
            flexGrow={1}
            width="100%"
            stickyScroll={false}
            viewportOptions={{ paddingRight: 1 }}
            verticalScrollbarOptions={{
              paddingLeft: 1,
              trackOptions: { foregroundColor: themeCtx.theme.border, backgroundColor: themeCtx.theme.backgroundElement },
            }}
            // Culling OFF: a culled child's subtree skips its update pass, so a
            // row freshly mounted into the overscan measures 1-3 rows SHORT of
            // its visible layout and re-corrects the frame it scrolls into view
            // - an endless extent-correction oscillation (scrollbar thumb hops)
            // on every pass over the transcript. Rows outside the viewport are
            // still scissored out of the paint; the mounted set is already
            // virtualized to viewport+overscan, so the update-pass cost is
            // bounded.
            viewportCulling={false}
            focused={false}
          >
            <ImageClipBottomProvider value={imageClipBottom}>
            <Show when={showIntro()}>
              <box
                width="100%"
                flexDirection="column"
                onSizeChange={function (this: BoxRenderable) {
                  // NaN between layouts (see RowMount): a NaN here reaches the
                  // scroll controller as leadingRows and poisons the frame
                  // loop's offset math. Skip; the next size event reports real.
                  if (Number.isFinite(this.height)) setIntroRows(this.height)
                }}
              >
                <SessionIntroBlock {...props.sessionIntro} />
              </box>
            </Show>

            {!hasContent() && props.running && seeded() ? (
              <box flexDirection="row" gap={1} paddingLeft={1} paddingTop={1}>
                <Spinner color={themeCtx.theme.primary} />
                <ShimmerText text="Starting worker..." color={themeCtx.theme.textMuted} />
              </box>
            ) : null}

            {!hasContent() && emptyNotice() ? (
              <box paddingLeft={1} paddingTop={1}>
                <text fg={themeCtx.theme.warning} wrapMode="word">
                  {emptyNotice()}
                </text>
              </box>
            ) : null}

            <TranscriptViewport
              snapshot={snapshot}
              projection={projection}
              tailCanGrow={props.running && !snapshot()?.window.hasAfter}
              heightIndexRecord={scroll.heightIndexRecord}
              viewport={scroll.viewport}
              transcript={transcript}
              streamingToolText={props.streamingToolText}
              showThinking={props.showThinking}
              diffColors={props.diffColors}
              registerRow={mountedRows.register}
              insetAt={insetAt}
              Inset={props.inset?.View}
              unindexedRows={unindexedRows}
              sessionId={layoutSlot.sessionId}
              processControls={props.processControls}
              childStatus={props.childStatus}
            />
            <Show when={showEnd() && props.end}>
              {(end) => (
                <box
                  width="100%"
                  flexDirection="column"
                  flexShrink={0}
                  onSizeChange={function (this: BoxRenderable) {
                    // NaN between layouts (see intro above): skip, next event is real.
                    if (Number.isFinite(this.height)) setEndRows(this.height)
                  }}
                >
                  {end()()}
                </box>
              )}
            </Show>
            <box height={pendingRows()} flexShrink={0} />
            </ImageClipBottomProvider>
          </scrollbox>

          <Show when={hasPending()}>
            {/* Queued messages are not sent yet, so a find neither counts nor paints them. */}
            <FindHighlightProvider value={undefined}>
            <OpaqueBox
              position="absolute"
              bottom={0}
              left={1}
              width={rowWidth()}
              flexShrink={0}
              overflow="hidden"
              flexDirection="column"
              maxHeight={dockRows()}
              onSizeChange={function (this: BoxRenderable) {
                // NaN between layouts (see intro above): skip, next event is real.
                if (!Number.isFinite(this.height)) return
                setPendingRows(this.height)
              }}
            >
              <scrollbox height="auto" minHeight={0}
                maxHeight={dockRows()}
                contentOptions={{ minHeight: 0 }}
                verticalScrollbarOptions={{ visible: false }}
                scrollY scrollX={false} stickyScroll stickyStart="bottom">
              <Index each={queuedBlocks()}>
                {(block) => (
                  <BlockRenderer
                    block={block()}
                    onHydrateBody={(blockId) => transcript.hydrateBlockBody(blockId)}
                    streamingToolText={props.streamingToolText}
                    showThinking={props.showThinking}
                    diffColors={props.diffColors}
                    processControls={props.processControls}
                    childStatus={props.childStatus}
                  />
                )}
              </Index>
              <Index each={props.localSubmissions}>
                {(entry) => <UserMessageBlock
                  block={{ kind: "userMessage", id: entry().id, content: entry().input.invocation?.args ?? entry().input.text, timestamp: entry().timestamp, pending: entry().carried?.pending ?? true, injected: false, images: chatInputImages(entry().input) }}
                  deliveryUnconfirmed={undeliveredNotice(entry().delivery) !== undefined}
                />}
              </Index>
              </scrollbox>
            </OpaqueBox>
            </FindHighlightProvider>
          </Show>
          {/* Wheel input is applied during native layout, after text composition.
              Keep the label mounted so its first visible frame has composed text. */}
          <box
            visible={scroll.returnToLatestBaseline() !== undefined}
            position="absolute"
            bottom={pendingRows()}
            left={Math.max(1, Math.floor((rowWidth() - latestWidth()) / 2) + 1)}
            width={latestWidth()}
            height={1}
            onMouseScroll={scroll.wheel}
          >
            <Button label={latestLabel()} onPress={scroll.returnToLatest} />
          </box>
          {props.findBar}
        </box>
      </box>
    </FindHighlightProvider>
    </LandingTargetProvider>
    </TranscriptViewportHeightProvider>
    </ScrollPreserveProvider>
    </RowWidthProvider>
    </WatchVisibilityContext.Provider>
    </WatchFindContext.Provider>
    </BlockDisclosureProvider>
  )
}
