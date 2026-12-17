import { probe, probeToolRenderPhase } from "../../infra/substrate/output/render-probe.js"
import { RuntimeEventProjector } from "../../infra/substrate/output/projector/runtime-event-projector.js"
import { OutputProjector } from "../../infra/substrate/output/projector/output-projector.js"
import type { AnyBlock, MessageSender, QuestionAnswerRecord, QuestionEntry, SystemMessageOptions, UserMessageBlock, UserMessageImage, WatchCommandSeed } from "../../infra/substrate/events/output-blocks.js"
import type { RuntimeEvent } from "../../infra/substrate/runtime-facts/runtime-event-types.js"
import type { OutputProjectionEvent } from "../../infra/substrate/output/output-projection-events.js"
import type { SessionEntryBasePatch } from "./types.js"
interface OutputSessionView {
  readonly blocks: readonly AnyBlock[]
  readonly visibleMessageCountSuffix: number
  readonly streamPhase: SessionEntryBasePatch["streamPhase"]
  readonly streamingOutputChars: number
  readonly streamingToolText: SessionEntryBasePatch["streamingToolText"]
}


export type OutputSessionOptions = {
  updateEntry: (patch: SessionEntryBasePatch) => void
  /** The output window this session continues: its blocks, and the absolute
   *  index of the first one. */
  prior?: { readonly blocks: readonly AnyBlock[]; readonly sequenceStart: number; readonly watchCommands?: WatchCommandSeed }
  sessionId?: string
  /** Only an interactive chat accepts commands in its fixed project directory. */
  projectRoot?: string
  /** The owning session's execution directory (ARCH-DIRECTORIES-007), so
   *  rendered paths resolve the way the live run did. */
  executionCwd: string | (() => string)
}

export interface OutputSession {
  /** `timestamp` is when the event happened, and it defaults to now. The
   *  projection keys each final assistant block by it, so an event applied
   *  later than it happened must give it, or two messages applied in one
   *  millisecond share one block. */
  dispatchRuntimeEvent(event: RuntimeEvent, timestamp?: number): void
  applyProjectionEvent(event: OutputProjectionEvent): void
  beginTurn(): void
  pushUserMessage(message: string, timestamp: number, options?: { entryId?: string; queued?: boolean; injected?: boolean; submissionIds?: readonly string[]; dispatchIds?: readonly string[]; images?: readonly UserMessageImage[]; from?: MessageSender }): void
  /** Seed prior display blocks ahead of live output; the first sits at
   *  absolute index `sequenceStart`. Chat seeds at runner attach (one
   *  synchronous frame with the store's authority handoff); workflow/headless
   *  sessions seed at construction via `prior`. */
  seedBlocks(blocks: readonly AnyBlock[], sequenceStart: number, watchCommands?: WatchCommandSeed): void
  hasQueued(): boolean
  /** Marks matching queued rows sent, or all queued rows without a filter. */
  drainQueued(identity?: Pick<UserMessageBlock, "submissionIds" | "dispatchIds">): string[]
  /** Removes the queued row that names one of `dispatchIds`, and returns
   *  the operation that puts it back in its place; null when no queued row
   *  names them. */
  withdrawQueued(dispatchIds: readonly string[]): (() => void) | null
  pushSystemMessage(message: string, timestamp: number, options?: SystemMessageOptions): void
  /** `id` names the divider as the stored transcript names it, such as
   *  `<entry id>:boundary`; without it the divider gets a fresh id. */
  pushDivider(label: string, timestamp: number, id?: string): void
  pushQuestion(toolUseId: string, questions: QuestionEntry[], timestamp: number): void
  answerQuestion(toolUseId: string, record: QuestionAnswerRecord): void
  cancelQuestion(toolUseId: string): void
  getBlocks(): readonly AnyBlock[]
  endTurn(finalStatus?: "completed" | "paused" | "teardown"): void
  /** Live model phase (null when idle/parked) - the same state the Idle
   *  footer renders. Teardown paths read it to tell "a turn was actually in
   *  flight" apart from an idle park, which the run lifecycle cannot: it
   *  holds a turn window open across parks so ESC can cancel them. */
  readonly streamPhase: SessionEntryBasePatch["streamPhase"]
  readonly sessionId: string | null
  flush(): void
  dispose(): void
}

export function createOutputSession(options: OutputSessionOptions): OutputSession {
  const { updateEntry } = options

  // Starts as the owning session's id; a completed turn replaces it with the
  // provider's session id that the turn reports.
  let sessionId: string | null = options.sessionId || null

  let disposed = false
  let syncPending = false
  let syncTimer: ReturnType<typeof setTimeout> | undefined
  let lastSyncAt = 0
  const resultSyncs = new Set<string>()
  const MIN_SYNC_INTERVAL_MS = 16
  // The streamed character count feeds only the spinner, which animates toward
  // it in 50 ms ticks, so it is published at a glance cadence while the blocks
  // it counts sync at frame rate: each publication is one status patch to every
  // subscriber, and at frame rate that was a second patch per token for every
  // streaming session. A phase change or a reset publishes the count at once,
  // so the figure a phase ends on is exact.
  const GLANCE_INTERVAL_MS = 250
  let publishedStep: OutputProjector["liveStep"]
  let stepTimer: ReturnType<typeof setTimeout> | undefined
  let stepPublishedAt = 0
  let publishedChars = 0
  let publishedPhase: OutputSessionView["streamPhase"] = null
  let charsPublishedAt = 0

  function currentView(): OutputSessionView {
    const snapshot = projector.snapshot()
    return {
      blocks: snapshot.outputBlocks,
      visibleMessageCountSuffix: snapshot.visibleMessageCountSuffix,
      streamPhase: snapshot.streamPhase,
      streamingOutputChars: snapshot.streamingOutputChars,
      streamingToolText: snapshot.streamingToolText,
    }
  }

  function syncStore(): void {
    syncTimer = undefined
    syncPending = false
    if (disposed) return
    probe("sync")
    lastSyncAt = performance.now()
    const view = currentView()
    const step = projector.liveStep
    // A new row or retraction takes effect at once. While one row streams,
    // pace its changing prefix like the count and settle it on a phase change.
    const remaining = GLANCE_INTERVAL_MS - (lastSyncAt - stepPublishedAt)
    if (step?.key !== publishedStep?.key || view.streamPhase !== publishedPhase || remaining <= 0 || step?.line === publishedStep?.line) {
      clearTimeout(stepTimer)
      stepTimer = undefined
      if (step?.line !== publishedStep?.line) stepPublishedAt = lastSyncAt
      publishedStep = step
    } else if (stepTimer === undefined) {
      // A quiet stream has no next frame to deliver its last prefix.
      stepTimer = setTimeout(() => {
        stepTimer = undefined
        publishedStep = projector.liveStep
        stepPublishedAt = performance.now()
        updateEntry({ step: publishedStep?.line })
      }, remaining)
    }
    const charsDue = view.streamingOutputChars !== publishedChars
      && (view.streamPhase !== publishedPhase || view.streamingOutputChars < publishedChars || lastSyncAt - charsPublishedAt >= GLANCE_INTERVAL_MS)
    if (charsDue) {
      publishedChars = view.streamingOutputChars
      charsPublishedAt = lastSyncAt
    }
    publishedPhase = view.streamPhase
    // The store is the single source of truth: this mirror is the only output
    // write. outputChanges carries the deltas minted at the write site above
    // (projector.drainChanges()); the output-projection forwards them as-is
    // instead of reconstructing an `output.delta` by diffing snapshots.
    updateEntry({
      outputBlocks: view.blocks,
      step: publishedStep?.line,
      visibleMessageCountSuffix: view.visibleMessageCountSuffix,
      streamPhase: view.streamPhase,
      ...(charsDue ? { streamingOutputChars: view.streamingOutputChars } : {}),
      streamingToolText: view.streamingToolText,
      outputChanges: projector.drainChanges(),
    })
    for (const toolUseId of resultSyncs) probeToolRenderPhase(toolUseId, "output-sync")
    resultSyncs.clear()
  }

  function scheduleSync(): void {
    if (disposed) return
    const delay = Math.max(0, MIN_SYNC_INTERVAL_MS - (performance.now() - lastSyncAt))
    if (syncPending) {
      flushOverdueSync()
      return
    }
    syncPending = true
    if (delay === 0) {
      probe("sync.immediate")
      syncStore()
      return
    }
    probe("sync.timer")
    syncTimer = setTimeout(syncStore, delay)
  }

  function flushOverdueSync(): void {
    if (!syncPending || syncTimer === undefined) return
    if (performance.now() - lastSyncAt < MIN_SYNC_INTERVAL_MS) return
    probe("sync.overdue")
    clearTimeout(syncTimer)
    syncTimer = undefined
    syncStore()
  }

  function flushNow(): void {
    if (syncTimer !== undefined) { clearTimeout(syncTimer); syncTimer = undefined }
    syncPending = false
    syncStore()
  }

  // Built after the sync state it notifies, and wired at construction: seedBlocks
  // notifies, and a notification with no listener would latch the builder with
  // no consumer to re-arm it, silencing every later change until the
  // end-of-turn flush.
  const projector = new OutputProjector({ executionCwd: options.executionCwd, sessionId: () => sessionId ?? undefined, onChange: scheduleSync })
  const eventProjector = new RuntimeEventProjector(projector, options.projectRoot)

  if (options.prior !== undefined) projector.seedBlocks(options.prior.blocks, options.prior.sequenceStart, options.prior.watchCommands)

  function beginTurn(): void {
    projector.apply({ type: "begin-turn" })
    if (publishedStep && syncPending) flushNow()
  }
  function pushUserMessage(message: string, timestamp: number, opts?: { entryId?: string; queued?: boolean; injected?: boolean; submissionIds?: readonly string[]; dispatchIds?: readonly string[]; images?: readonly UserMessageImage[]; from?: MessageSender }): void {
    projector.apply({ type: "push-user-message", text: message, timestamp, entryId: opts?.entryId, pending: opts?.queued ?? false, injected: opts?.injected ?? false, ...(opts?.submissionIds?.length ? { submissionIds: opts.submissionIds } : {}), ...(opts?.dispatchIds?.length ? { dispatchIds: opts.dispatchIds } : {}), ...(opts?.images?.length ? { images: opts.images } : {}), ...(opts?.from ? { from: opts.from } : {}) })
    // The user's own message is the one latency-critical block: bypass the
    // 16ms pacing window (built for streaming bursts) so the echo paints on
    // the very next frame. syncPending false means the apply's onChange
    // already synced synchronously (delay 0 path); flushing again would
    // double-write the store.
    if (syncPending) flushNow()
  }

  function dispatchRuntimeEvent(event: RuntimeEvent, timestamp?: number): void {
    if (disposed) return
    if (event.type === "tool.result.available") resultSyncs.add(event.data.tool_use_id)
    if (event.type === "model.turn.completed") {
      const sid = event.data.session_id
      if (typeof sid === "string") sessionId = sid
    }
    eventProjector.dispatch(event, timestamp)
    // A settled command's end publishes before the status that drops it from
    // the running commands (background-work records it first), so no client
    // shows its row settled without that end, even for one frame.
    if ((event.type === "tool.result.available" || event.type === "tool.background_command.recorded") && syncPending) flushNow()
    else flushOverdueSync()
  }

  return {
    dispatchRuntimeEvent,
    applyProjectionEvent: (event: OutputProjectionEvent) => projector.apply(event),
    beginTurn,
    pushUserMessage,
    seedBlocks: (blocks, sequenceStart, watchCommands) => projector.seedBlocks(blocks, sequenceStart, watchCommands),
    hasQueued: () => projector.hasQueued(),
    drainQueued: (identity) => projector.drainQueued(identity),
    withdrawQueued: (dispatchIds) => projector.withdrawQueued(dispatchIds),
    pushSystemMessage: (message: string, timestamp: number, messageOptions?: SystemMessageOptions) => projector.apply({ type: "push-system-message", message, timestamp, ...messageOptions }),
    pushDivider: (label: string, timestamp: number, id?: string) => projector.apply({ type: "push-divider", label, timestamp, ...(id === undefined ? {} : { id }) }),
    pushQuestion: (toolUseId: string, questions: QuestionEntry[], timestamp: number) => projector.apply({ type: "push-question", toolUseId, questions, timestamp }),
    answerQuestion: (toolUseId: string, record: QuestionAnswerRecord) => projector.apply({ type: "answer-question", toolUseId, ...record }),
    cancelQuestion: (toolUseId: string) => projector.apply({ type: "cancel-question", toolUseId }),
    getBlocks: () => projector.getBlocks(),
    endTurn(finalStatus: "completed" | "paused" | "teardown" = "completed") {
      const now = Date.now();
      projector.apply({ type: "end-turn", timestamp: now, finalStatus });
    },
    get streamPhase() { return projector.streamPhase },
    get sessionId() { return sessionId },
    flush: flushNow,
    dispose(): void {
      if (disposed) return
      disposed = true
      clearTimeout(stepTimer)
      if (syncTimer !== undefined) { clearTimeout(syncTimer); syncTimer = undefined }
      resultSyncs.clear()
      projector.dispose()
      eventProjector.reset()
    },
  }
}
