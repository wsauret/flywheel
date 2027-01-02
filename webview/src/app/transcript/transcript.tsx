import { Key } from "@solid-primitives/keyed"
import { type Accessor, batch, createComponent, createComputed, createEffect, createMemo, createSignal, For, mapArray, mergeProps, on, onCleanup, onMount, Show, untrack } from "solid-js"

import { isActiveActivity, type FrontendOutputBlock } from "../../../../src/protocol/runtime/app-service-types.js"
import { blockIdentity } from "../../../../src/protocol/transcript/block-identity.js"
import { DEFAULT_WRITE_SYNTAX_THEME_ID } from "../../../../src/protocol/settings/write-syntax-theme.js"
import { unseenMessageCount } from "../../../../src/protocol/client/chat/transcript/return-to-latest.js"
import { restoredScrollTop, type ReadingState } from "../../client/reading/reading-state.js"
import { blockEndTimes, createWebTranscript, rowAtIndex, rowIdentity, runningTimeIds, type PresentedWebBlock } from "../../client/session/residents/tool-runs.js"
import { createTurnFolds } from "../../client/session/residents/turn-folds.js"
import type { ClientViewState } from "../../client/session/view-state.js"
import { Block, type BlockProps, createToolPresentation, TurnFoldBlock } from "./blocks/blocks.js"
import { localMessage } from "./blocks/message/local-message.js"
import { actionKey } from "../../client/action-key.js"
import { backgroundRows } from "../../../../src/protocol/client/work/background-index.js"
import { createNestedAgentsFeed } from "../../../../src/protocol/client/work/nested-agents.js"
import { useClient, useClientExtensions } from "../client-context.js"
import { createTranscriptInsert, drawnKey } from "./transcript-insert.js"
import { ToolGroupBlock } from "./blocks/tools/tool-group.js"
import { IntroCard } from "./intro-card.js"
import { OpeningStage } from "../screens/stages.js"
import { ReturnToLatest } from "./reading/return-to-latest.js"
import { createBlockDisclosure } from "./blocks/block-disclosure.js"
import { callRowPlace, captureReaderAnchor, createHistoryLead, createOlderPageScroll, createReadingRestore, createWatchVisibility, firstReaderRow, followTranscriptLayout, measured, measuredRows, nextReaderMode, scrollBeneath, settleReaderExpansionMutation, transcriptReader, type PendingRestore, type ReaderDisclosureIntent, type ReaderEvent, type ReaderMode, type ReaderRow } from "./transcript-scroll.js"
import { createReaderTargets, type PresentedWindow } from "./reading/place/reader-targets.js"
import { bindSelectionGrips } from "./reading/selection-grips.js"
import "../../styles/transcript.css"
import "../../styles/selection-grips.css"
import { createTranscriptTiming, TranscriptClock } from "./reading/row-time.js"
import { createHeldViewport } from "./reading/place/held-viewport.js"
import { bindTranscriptTimeReveal } from "./reading/transcript-time-reveal.js"
import { createFindLanding } from "./blocks/find-landing.js"
import { createQuestionLanding } from "./question-landing.js"
import { ActivityStatus } from "./activity/activity-status.js"

/** How many older pages a restore reads back to find the row the reader was
 *  on before it reads around that row, which leaves the live end. */
const RESTORE_PAGE_LIMIT = 10

/** The id a body query takes, which is the block id rather than its identity. */
const blockBodyId = (block: FrontendOutputBlock): string => block.kind === "question" ? block.toolUseId : block.id

/** The transcript: a resident window over the session's blocks, following the
 *  live tail until the reader scrolls away from it.
 *
 *  It renders what the session view settled and sends back what the reader does.
 *  Ordering, recovery, and paging live in the transcript store; this owns only
 *  the scroll position and the disclosure state of its rows. A phone draws
 *  pages ahead while visible and keeps its reading place while hidden. */
export function Transcript(props: { readonly phoneSelection?: boolean; readonly paging?: "manual" | "ahead" | "paused"; readonly hidden?: boolean } = {}) {
  const paging = () => props.paging ?? "manual"
  const client = useClient()
  const state = client.state
  const roleAssignments = untrack(() => ({
    get: state().roleAssignments,
    subscribe: state().subscribeRoleAssignments,
  }))
  // The workflow cards of this transcript follow their workflows through
  // the session, and a person's choices on each card outlive its rows as
  // the transcript scrolls.
  const extensions = useClientExtensions()
  /** An older page is on its way, so a tap on the control answers at once. */
  const loadingOlder = () => client.actions.working(actionKey("load-older", state().sessionId))
  const loadingNewer = () => client.actions.working(actionKey("load-newer", state().sessionId))
  // A card's child status arrives through its subscription, which answers
  // the known reading at once.
  const statuses = untrack(() => ({
    get: () => undefined,
    subscribe: state().subscribeStatus,
  }))
  // The index keeps its identity between frames, so a frame of streamed text folds nothing.
  const nestedAgents = createNestedAgentsFeed()
  createComputed(on(createMemo(() => backgroundRows(state().backgroundIndex)), nestedAgents.publish))
  const disclosure = createBlockDisclosure(session => { client.readingPlaces.choose(session, untrack(() => disclosure.choices(session))) })
  // One shared fold decides the rows and which blocks render
  // nowhere; this client only presents each stretch of tool work as a counted
  // group. Thinking is a transcript setting the runtime holds: the durable
  // record keeps the blocks, the fold shows them only when asked to.
  // The window this transcript shows. Restoring, anchoring, paging, and the
  // reading place all read this one snapshot, never a newer store frame
  // that has not reached the screen.
  const [shown, setShown] = createSignal<PresentedWindow>({ blocks: [], start: null, hasBefore: false }, {
    equals: (a, b) => a.blocks === b.blocks && a.start === b.start && a.hasBefore === b.hasBefore,
  })
  const blocks = createMemo(() => shown().blocks)
  const hasBefore = createMemo(() => shown().hasBefore)
  const [showThinking, setShowThinking] = createSignal(false)
  const [recalledSubmissions, setRecalledSubmissions] = createSignal<ClientViewState["recalledSubmissions"]>(new Set())
  const [sessionId, setSessionId] = createSignal("")
  const [atRest, setAtRest] = createSignal(false)
  const [tailCanGrow, setTailCanGrow] = createSignal(false)
  const [atTail, setAtTail] = createSignal(false)
  const [clockRunning, setClockRunning] = createSignal(false)
  const [processStatus, setProcessStatus] = createSignal<ClientViewState["processStatus"]>()
  const timing = createTranscriptTiming(clockRunning)
  const watches = createMemo(() => client.session.workspace.memory(sessionId())?.watches)
  const unreadWatch = createMemo(() => watches()?.first())
  const readVisibleWatches = createWatchVisibility()
  const presentation = createMemo(() => {
    const memory = client.session.workspace.memory(sessionId())
    if (memory === undefined) return undefined
    memory.presentation ??= { transcript: createWebTranscript(), turnFolds: createTurnFolds() }
    return memory.presentation
  })
  const inserts = createTranscriptInsert(extensions, sessionId, blocks, atTail)
  const unfoldedView = createMemo(() => presentation()?.transcript(blocks(), showThinking(), recalledSubmissions(), inserts.breakAfter()) ?? { rows: [], pendingQuestion: false })
  const view = createMemo(() => {
    const session = sessionId()
    return presentation()?.turnFolds(unfoldedView(), atRest(), (id) => {
      const fold = disclosure.state(session, id)()
      return fold.chosen ? fold.open : undefined
    }) ?? unfoldedView()
  })
  const rows = () => view().rows
  // What this client sent and the runtime has not shown back yet, in place at
  // the end. The runtime's own message then takes over the row.
  const [localSubmissions, setLocalSubmissions] = createSignal<ClientViewState["localSubmissions"]>([])
  const localMessages = mapArray(localSubmissions, localMessage)
  const drawnRows = createMemo(() => [...inserts.into(rows()), ...localMessages()])
  // The rows read their inputs from these signals, not from the frame. The
  // frame is one signal rebuilt on every publish, and a turn publishes many
  // times a second, so every row that read it re-ran on every token of a block
  // it does not render. A memo over the frame would not do either: Solid marks
  // everything downstream of a memo on each publish of its source and then
  // walks it all back to find nothing changed, which with hundreds of rows is
  // a frame's worth of bookkeeping. A signal written with an equal value
  // notifies nobody, so a publish reaches only the rows whose input changed.
  const [bodies, setBodies] = createSignal<ClientViewState["bodies"]>({})
  const [streamingToolText, setStreamingToolText] = createSignal<ClientViewState["streamingToolText"]>({})
  const [visibleMessageCount, setVisibleMessageCount] = createSignal(0)
  createComputed(on(state, (frame) => batch(() => {
    const session = frame.sessionId ?? ""
    if (session !== untrack(sessionId)) {
      // The rows the reader opened and closed apply before the chat's rows render.
      const place = session === "" ? undefined : client.readingPlaces.of(session)
      if (place !== undefined) disclosure.adopt(session, place)
    }
    setShown({ blocks: frame.blocks, start: frame.startBlockIndex, hasBefore: frame.hasBefore })
    setShowThinking(frame.settings?.showThinking === true)
    setRecalledSubmissions(frame.recalledSubmissions)
    setLocalSubmissions(frame.localSubmissions)
    setSessionId(session)
    setBodies(frame.bodies)
    setStreamingToolText(frame.streamingToolText)
    setProcessStatus(frame.processStatus)
    setVisibleMessageCount(frame.visibleMessageCount)
    const settled = frame.settledOutputPosition
    const settlementPending = frame.atTail && settled !== null
      && (typeof settled === "object" || frame.appliedOutputPosition === null || frame.appliedOutputPosition < settled)
    const rest = frame.activity !== undefined && !isActiveActivity(frame.activity) && !frame.interruptible && !settlementPending
    setAtRest(rest)
    setAtTail(frame.atTail)
    setTailCanGrow(frame.atTail && !rest)
    const runningIds = runningTimeIds(frame.blocks, frame.processStatus, frame.atTail && isActiveActivity(frame.activity))
    timing.publish(blockEndTimes(frame.blocks), runningIds)
    setClockRunning(runningIds.size > 0 || isActiveActivity(frame.activity) || frame.interruptible)
  })))
  let scroller: HTMLDivElement | undefined
  let content!: HTMLDivElement
  const viewport = createHeldViewport({
    scroller: () => scroller,
    content: () => content,
    // Only a transcript that reads ahead loads pages while it scrolls.
    origin: () => {
      if (paging() === "manual") return "start"
      const reading = lead()
      if (!reading) return undefined
      return hasBefore() && !(reading.toward === "newer" && state().hasNewer) ? "end" : "start"
    },
    following: () => untrack(following),
  })
  createEffect(() => {
    if (props.phoneSelection && scroller) onCleanup(bindSelectionGrips(scroller))
  })
  const [messageBaseline, setMessageBaseline] = createSignal(0)
  const unseenMessages = createMemo(() => unseenMessageCount(messageBaseline(), visibleMessageCount()).unseen)
  // Within a few lines of the bottom counts as on the tail, so a settling
  // layout does not read as the reader having left.
  const nearTail = () => scroller !== undefined && untrack(state).atTail && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 40

  // A chat opens at the place where its reader left it, however it opens and
  // on whichever page (`reading-place.ts`). A reader who was following the
  // tail needs nothing restored. A place also knows how many messages the
  // reader had seen, so only what arrived since counts as new.
  /** Scrolls the row that holds the saved index back to its saved offset once
   *  it is in the document and the fonts have landed. It reads older pages
   *  back, or a window around the index, while the resident window does not
   *  hold it. A block that shows no row lands on the nearest row. Only a
   *  transcript that no longer holds the index leaves the reader at the tail. */
  const restoreTo = (place: ReadingState, top: NonNullable<ReadingState["top"]>): PendingRestore => {
    const withdrawn = new AbortController()
    return {
      place,
      cancel: () => { withdrawn.abort() },
      pager: createReadingRestore({
        pages: RESTORE_PAGE_LIMIT,
        window: () => {
          const window = untrack(shown)
          return window.blocks.length === 0 ? undefined : window
        },
        land: (window, canExtend) => {
          const frame = state()
          // Only a current window says what lies outside it.
          const outside = <Side extends string>(side: Side) => frame.windowCurrent ? side : "pending"
          if (window.start !== null && top.index >= window.start + window.blocks.length) return outside(frame.hasNewer ? "after" : "gone")
          const rowId = rowAtIndex(untrack(rows), window.blocks, window.start, top.index)
          if (rowId === undefined) return window.hasBefore ? outside("before") : "pending"
          const row = scroller?.querySelector<HTMLElement>(`.row[data-block="${CSS.escape(rowId)}"]`)
          if (!scroller || !row) return "pending"
          const target = restoredScrollTop({ scrollTop: viewport.scrollTop, rowTop: row.getBoundingClientRect().top, viewportTop: scroller.getBoundingClientRect().top, offset: top.offset })
          if (canExtend && paging() === "ahead" && frame.hasNewer && target > viewport.scrollHeight - viewport.clientHeight + 1) return "short"
          releaseReader()
          dispatch({ kind: "restoreLanded" })
          // A place without a count takes every message on screen as seen.
          // Compatibility: last written by v0.1.7.
          setMessageBaseline(place.seenMessages ?? untrack(visibleMessageCount))
          viewport.land(target)
          lastScrollTop = viewport.settledTop
          // A frame can change the layout before the landing's scroll event
          // arrives, such as a turn folding as the session reaches rest. A
          // saved row that opened with less below it than the reader saw, such
          // as before its bodies arrive, is held for the saved offset.
          const landed = measured(rowId, row)
          readerAnchor = targets.capture(scroller, landed, targets.indexOfRow(landed), target)
          return "landed"
        },
        loadOlder: client.actions.loadOlder,
        loadNewer: client.actions.loadNewer,
        loadAround: () => client.actions.loadAround(top.index, withdrawn.signal),
        retry: () => { void fontsReady.then(attemptRestore) },
        settleAtTail: () => {
          dispatch({ kind: "restoreSettledAtTail" })
          viewport.landAtEnd()
        },
      }),
    }
  }
  // Following the tail is the default, but only until the reader scrolls away
  // from it. Yanking someone back to the bottom mid-read is the thing that
  // makes a streaming transcript unusable. It is a signal because the view
  // shows a way back whenever it is off: a button that appears only away from
  // the tail, and whose tap both scrolls there and re-arms following, so the
  // reader never has to find the exact bottom by feel to make new output
  // scroll the page again.
  const [mode, setMode] = createSignal<ReaderMode>({ kind: "following" })
  const following = createMemo(() => mode().kind === "following")
  /** The one writer of the reader mode. Entering or leaving following counts
   *  every message on screen as seen. */
  const dispatch = (event: ReaderEvent): void => {
    const previous = untrack(mode)
    const next = nextReaderMode(previous, event)
    if (next.kind === "following" || previous.kind === "following") setMessageBaseline(untrack(visibleMessageCount))
    if (next !== previous) {
      setMode(next)
      if (previous.kind === "restoring") previous.restore.cancel()
    }
    const session = untrack(sessionId)
    if (next.kind === "following" && session !== "") client.readingPlaces.keep(session, { following: true })
  }
  const fontsReady = typeof document === "undefined" || document.fonts === undefined ? Promise.resolve() : document.fonts.ready.then(() => {})
  const attemptRestore = (): void => {
    const current = untrack(mode)
    if (current.kind !== "restoring" || !scroller || untrack(sessionId) !== current.restore.place.sessionId || question.pending()) return
    if (paging() !== "manual" && !lead()) return
    current.restore.pager.attempt()
  }
  /** Puts the reader back at a saved place. Answers false for a place that
   *  follows the tail. */
  const restore = (place: ReadingState | undefined): boolean => {
    if (place === undefined || place.following || place.top === undefined) return false
    releaseReader()
    dispatch({ kind: "restoreStarted", restore: restoreTo(place, place.top) })
    void fontsReady.then(attemptRestore)
    return true
  }

  let renderedSession: string | undefined
  createEffect(() => {
    const current = sessionId()
    const currentBlocks = blocks()
    const count = visibleMessageCount()
    if (current !== renderedSession) {
      renderedSession = current
      releaseReader()
      setMessageBaseline(count)
      // The saved row, not the tail, is where this transcript opens.
      if (restore(current === "" ? undefined : client.readingPlaces.open(current))) return
      dispatch({ kind: "sessionOpened" })
      // Growth after this is the observer's to pin; only the switch itself
      // scrolls here, so a publish can never yank a reader who has just
      // begun to scroll away.
      if (currentBlocks.length > 0) queueMicrotask(() => {
        if (current === sessionId() && following()) viewport.landAtEnd()
      })
      return
    }
    const reader = untrack(mode).kind
    if (reader === "following") setMessageBaseline(count)
    else if (reader === "reading") {
      // A window that empties for a moment takes the reader's row with it.
      // The saved place brings the reader back to it with the next window.
      if (currentBlocks.length === 0 && restore(client.readingPlaces.of(current))) return
      const baseline = untrack(messageBaseline)
      const rebased = unseenMessageCount(baseline, count).baseline
      if (rebased !== baseline) setMessageBaseline(rebased)
    }
  })

  // A tail pin computed after paint lands one frame late: content growing at
  // the pinned bottom (a row auto-opening as its result lands) paints pushed
  // down, then pops back when the next scroll lands. The observer runs after
  // the DOM change and before paint, and pins instantly so the smooth
  // behaviour cannot turn the correction into a visible slide.
  //
  // Growth the reader asked for is different. Opening a row is a reading
  // gesture: the tapped row must stay under the finger and the transcript
  // below it makes room. An incomplete row keeps following off while its
  // requested content lands, rather than pinning that later mutation as live
  // output. A complete disclosure reads following from its settled position.
  // The capture listener runs before the row toggles and so before the observer
  // sees the change.
  let readerDisclosure: ReaderDisclosureIntent | undefined
  let expansionPending = false
  let readerAnchor: ReturnType<typeof captureReaderAnchor> | undefined
  const targets = createReaderTargets(viewport, shown, rows)
  /** Drops what holds the reader's old position, once something else owns it. */
  const releaseReader = () => {
    readerDisclosure = undefined
    expansionPending = false
    readerAnchor = undefined
    targets.reset()
    olderPageScroll.reset()
  }
  /** Moves the viewport to keep the reader's row in place, or as `move` does,
   *  which is not the reader's own scroll. */
  const holdReader = (move = () => { readerAnchor?.reconcile() }) => {
    if (!scroller) return
    const before = viewport.scrollTop
    move()
    lastScrollTop += viewport.scrollTop - before
  }
  /** Follows the tail. The rows under a finger stay with it, also before its
   *  scroll is reported, and the viewport follows again when the touch ends. */
  const followTail = () => { holdReader(viewport.touched ? undefined : viewport.followEnd) }
  const renderedRows = (from?: number) => scroller === undefined ? [] : measuredRows(scroller, from)
  const readerRow = () => scroller && firstReaderRow(scroller, untrack(rows))
  const publishReader = () => {
    const id = untrack(sessionId)
    const memory = client.session.workspace.memory(id)
    if (!memory || !scroller) return
    memory.reader = transcriptReader(renderedRows, untrack(rows), scroller.getBoundingClientRect(), untrack(following), paging() === "ahead")
  }
  createEffect(on([following, shown, paging], publishReader))
  /** Saves the row the reader is on as their place, and keeps it in place
   *  through the next layout change. `reader` answers that row, so a scroll
   *  event measures it once for every owner. A viewport that shows no row, or
   *  that the browser clamped, says nothing of the reader and changes nothing
   *  saved. A place that a restore still brings back is neither saved nor held. */
  const rememberReader = (reader: () => ReaderRow | undefined = readerRow) => {
    if (!scroller) return
    const session = untrack(sessionId)
    const kind = untrack(mode).kind
    if (kind === "restoring" || (kind === "reading" && readerAnchor?.clamped)) return
    const held = kind === "reading" || viewport.touched
    const control = held ? reader() : undefined
    const index = control && targets.indexOfRow(control)
    if (kind === "reading" && control !== undefined && index !== undefined) client.readingPlaces.keep(session, {
      following: false,
      top: { index, offset: control.offset },
      seenMessages: untrack(messageBaseline),
    })
    if (expansionPending) return
    readerAnchor = held ? targets.capture(scroller, control, index) : undefined
  }
  /** The heading of a line comes above the own row of `call`, or leaves it.
   *  The row and every call after it keep their place (PI-INTERACTION-098). A
   *  line that the reader opens grows downward under its heading instead. An
   *  offset that the browser cut is no place of the reader, whose anchor stays. */
  const holdCall = (call: HTMLElement) => {
    if (!scroller || expansionPending || readerDisclosure !== undefined || untrack(mode).kind !== "reading" || readerAnchor?.clamped) return
    const place = callRowPlace(call, scroller.getBoundingClientRect())
    if (place) readerAnchor = captureReaderAnchor(viewport, place)
  }
  const olderPageScroll = createOlderPageScroll({
    viewport: {
      get scrollTop() { return viewport.scrollTop },
      top: () => viewport.getBoundingClientRect().top,
      rows: renderedRows,
      scrollTo: (top) => { holdReader(() => { viewport.scrollTo({ top }) }) },
    },
    sessionId: () => untrack(sessionId),
    blockIds: () => untrack(blocks).map(blockIdentity),
    loadOlder: client.actions.loadOlder,
  })
  // A refused page belongs only to this showing of this window. Recovery can
  // replace it at exactly the same coordinates.
  const showing = createMemo(() => state().windowCurrent ? `${sessionId()}:${state().windowGeneration}` : undefined)
  const lead = createMemo(() => showing() === undefined || paging() !== "ahead" ? undefined : createHistoryLead({
    viewport,
    window: () => {
      const start = mode().kind === "restoring" ? null : shown().start
      return {
        older: start !== null && hasBefore() ? start : undefined,
        newer: start !== null && state().hasNewer ? start + blocks().length : undefined,
        following: following(),
      }
    },
    older: olderPageScroll.load,
    newer: client.actions.loadNewer,
  }))
  createEffect(on([showing, lead], ([, current]) => {
    olderPageScroll.reset()
    const reader = untrack(mode)
    if (reader.kind !== "restoring") { current?.fill(); return }
    // A window that comes back can answer what the one before it did not.
    reader.restore.pager.renew()
    void fontsReady.then(attemptRestore)
  }))
  onMount(() => {
    if (!scroller) return
    const target = scroller
    onCleanup(bindTranscriptTimeReveal(target))
    const reconcile = () => {
      if (landing.reconcile()) return
      if (untrack(mode).kind === "restoring") {
        void fontsReady.then(attemptRestore)
        return
      }
      if (readerAnchor?.clamped) {
        // The rows on screen are not the reader's, so only the anchor knows
        // where an older page moved their row.
        olderPageScroll.reset()
        holdReader()
      } else if (olderPageScroll.reconcile()) readerAnchor?.rebase()
      else holdReader()
      const mutation = settleReaderExpansionMutation(
        { pending: expansionPending, following: untrack(following) },
        readerDisclosure,
        target.querySelector('[aria-expanded="true"][data-expansion-pending]') !== null,
        nearTail(),
      )
      expansionPending = mutation.pending
      readerDisclosure = undefined
      if (mutation.consumed) {
        dispatch({ kind: "expansionSettled", following: mutation.following })
        rememberReader()
        return
      }
      if (untrack(following)) followTail()
      rememberReader()
    }
    const readWatches = () => readVisibleWatches(target, watches())
    const afterLayout = () => {
      viewport.measure()
      const current = lead()
      if (!current) return
      current.rebased(viewport.scrollTop)
      publishReader()
      current.fill()
    }
    const observer = new MutationObserver(changes => {
      reconcile()
      afterLayout()
      readVisibleWatches(target, watches(), changes)
    })
    observer.observe(target, { attributes: true, attributeFilter: ["aria-expanded", "data-expansion-pending", "data-watch-tool", "data-watch-lines", "inert"], childList: true, subtree: true, characterData: true })
    // The pane's style holds the composer height, which moves the end with no
    // change in here. A status row that collapses as the question card arrives
    // cuts the offset, and the browser reports that scroll only after the card
    // moved the end, so it would read as the reader leaving. The mutation is
    // heard first, and the viewport is back at the end by then.
    for (let pane = target.parentElement; pane; pane = pane.parentElement) observer.observe(pane, { attributeFilter: pane === target.closest(".pane-resident") ? ["inert", "style"] : ["inert"] })
    target.ownerDocument.addEventListener("visibilitychange", readWatches)
    readWatches()
    onCleanup(followTranscriptLayout(target, content, () => !expansionPending && untrack(following), followTail, () => { holdReader() }, () => { afterLayout(); readWatches() }))
    const noteDisclosure = (event: Event) => {
      if (!(event.target instanceof Element) || untrack(mode).kind === "restoring") return
      const growing = event.target.closest<HTMLElement>("[data-grows-row]")?.closest<HTMLElement>(".row")
      if (growing && untrack(mode).kind === "reading" && !readerAnchor?.clamped) readerAnchor = captureReaderAnchor(viewport, growing)
      const control = event.target.closest<HTMLElement>("[aria-expanded]")
      if (control === null) return
      const pending = Object.hasOwn(control.dataset, "expansionPending")
      const closes = control.getAttribute("aria-expanded") === "true"
      readerDisclosure = closes ? { action: "close" } : { action: "open", pending }
      // What opens or closes moves only the rows below the control, also when
      // it is on the reader's top row. A cut offset keeps the row that the
      // reader was on through an opening.
      if (closes || pending || !readerAnchor?.clamped) readerAnchor = captureReaderAnchor(viewport, control)
    }
    onCleanup(targets.watchSelection(target, () => {
      if (!readerDisclosure && untrack(mode).kind === "reading") rememberReader()
    }))
    target.addEventListener("click", noteDisclosure, { capture: true })
    onCleanup(viewport.watch(target, event => { lead()?.touch(event); if (event.type === "touchstart" && untrack(following)) rememberReader() }))
    for (const type of ["wheel", "touchmove", "pointerdown", "keydown"] as const) {
      target.addEventListener(type, noteGesture, { passive: true })
      onCleanup(() => target.removeEventListener(type, noteGesture))
    }
    onCleanup(() => {
      observer.disconnect()
      target.ownerDocument.removeEventListener("visibilitychange", readWatches)
      target.removeEventListener("click", noteDisclosure, { capture: true })
    })
  })

  // Only the reader moving up releases following. A gap that opened without
  // the position moving up is growth the pin has not caught yet: nothing pins
  // while a touch lasts, so a thumb resting on the screen while a reply streams
  // leaves the view behind the tail; reading that as the reader having left
  // would strand them at the top of the reply. A shrink that clamped the
  // position keeps a follower on the tail. A reader away from it has not
  // reached the tail that way, and returns to their row as the content grows.
  let lastScrollTop = 0
  // The reader gave input since the last scroll, which tells their own scroll
  // from one that a clamp or the page made.
  let gestured = false
  const noteGesture = () => {
    gestured = true
    if (question.pending() && untrack(mode).kind === "restoring") dispatch({ kind: "blockLanded" })
    question.cancel()
  }
  const onScroll = () => {
    if (!scroller) return
    viewport.scrolled()
    // A frame reports its scroll before its resizes, so a layout change of this
    // frame is settled here, before the reader's row is measured again.
    if (untrack(mode).kind === "reading") holdReader()
    const top = viewport.settledTop
    const distance = top - lastScrollTop
    const reader = untrack(mode)
    if (reader.kind !== "reading" || !readerAnchor?.clamped) {
      const clamp = distance < 0 && top >= viewport.scrollHeight - viewport.clientHeight - 1
      const byReader = gestured && !clamp
      const takenOver = byReader && reader.kind === "restoring" && reader.restore.pager.unanswered
      dispatch({ kind: "scrolled", expansionPending, nearTail: nearTail(), distance, byReader, takenOver })
    }
    lastScrollTop = top
    // The scroll event of a pin can come before that of the reader's input.
    if (distance !== 0) gestured = false
    publishReader()
    readVisibleWatches(scroller, watches())
    let found: { readonly row: ReaderRow | undefined } | undefined
    const onRow = () => (found ??= { row: readerRow() }).row
    targets.onScroll(scroller)
    rememberReader(onRow)
    // Paging back is a reading gesture, so it needs the reader to have left the
    // tail: a pin's own scroll event near the top of a short window must not
    // page history in until the window drops the live end.
    olderPageScroll.onScroll(paging() === "manual" && untrack(mode).kind === "reading" && top - viewport.scrollStart < 80 && untrack(hasBefore), onRow)
    lead()?.moved(top)
    lead()?.fill()
  }

  /** The one way back to the tail. It re-arms following first, so the pin
   *  holds through whatever lands next, then asks the transcript owner for
   *  its latest window. The local scroll makes the response immediate while
   *  that read brings a detached window back to the live end. */
  const jumpToLatest = () => {
    question.cancel()
    releaseReader()
    dispatch({ kind: "jumpedToLatest" })
    client.actions.jumpToLatest()
    viewport.landAtEnd()
  }
  const jumpToWatch = async (toolUseId: string) => {
    const selected = sessionId()
    const id = await client.actions.openAround(selected, toolUseId)
    if (selected === sessionId() && scroller?.isConnected) client.markBlock(id)
  }
  let handledAttention = 0
  createEffect(on(() => [client.attention?.(), sessionId()] as const, ([attention, selected]) => {
    if (attention?.sessionId !== selected || attention.sequence === handledAttention) return
    handledAttention = attention.sequence
    jumpToLatest()
  }))

  /** One block with its fetched body, live text, and fetched children. Runs
   *  render their calls through this too, so a call inside a run is the same
   *  row it would be on its own. */
  const isLast = (block: FrontendOutputBlock) => { const last = blocks().at(-1); return last !== undefined && blockIdentity(last) === blockIdentity(block) }
  const blockProps = (block: Accessor<FrontendOutputBlock>, inlineTime = false): Omit<BlockProps, "block"> => {
    const body = createMemo(() => bodies()[blockBodyId(block())])
    const streaming = createMemo(() => streamingToolText()[blockBodyId(block())])
    const initialMessageLabel = () => {
      const current = block()
      const first = blocks()[0]
      if (current.kind !== "userMessage" || first?.kind !== "userMessage" || shown().start !== 0 || first.id !== current.id) return undefined
      return extensions.map(extension => extension.initialMessageLabel?.(current)).find(label => label !== undefined)
    }
    return {
        inlineTime,
        get processStatus() { return processStatus() },
        get sessionId() { return sessionId() },
        disclosure,
        get initialMessageLabel() { return initialMessageLabel() },
        get body() { return body() },
        get mutationEvidence() { return state().sessionId === sessionId() ? client.actions.mutationEvidence : undefined },
        canOpenFiles: client.actions.canOpenFiles,
        onOpenFile: (path, executionCwd) => client.actions.openFile(path, executionCwd),
        onHydrate: (blockId) => client.actions.hydrateBody(blockId),
        onTerminateBackground: (owner, toolUseId) => client.actions.terminateBackground(owner, toolUseId),
        onDetachBash: (toolUseId) => client.actions.detachBash(toolUseId),
        working: client.actions.working,
        // The link sits in this transcript, so Back returns to this session.
        onSelectSession: (target, label) => client.openLinked(target, { label, parentSessionId: state().sessionId }),
        roleAssignments,
        statuses,
        nestedAgents,
        get streaming() { return streaming() },
        get live() { return tailCanGrow() && isLast(block()) },
        get writeSyntaxTheme() { return state().settings?.writeSyntaxTheme ?? DEFAULT_WRITE_SYNTAX_THEME_ID },
    }
  }
  const blockRow = (block: Accessor<PresentedWebBlock>, inlineTime = false) => createComponent(Block, mergeProps(blockProps(block, inlineTime), { get block() { return block() } }))
  const toolPresentation: Parameters<typeof ToolGroupBlock>[0]["presentation"] = (entry, key, line) => {
    const inputs = blockProps(entry)
    return createToolPresentation(mergeProps(inputs, {
      get entry() { return entry() },
      get disclosureId() { return key() },
      get line() { return line?.() },
    }))
  }

  /** Try again on a failed destination: the same tap that led there. */
  const retryOpening = () => {
    const destination = state().sessionId
    if (destination === undefined) client.actions.newSession()
    else client.actions.selectSession(destination, { label: state().destinationName })
  }

  const landing = createFindLanding({
    rows, blocks, sessionId, disclosure, scroller: () => scroller,
    onLand: () => {
      question.landed()
      readerAnchor = undefined
      dispatch({ kind: "blockLanded" })
    },
    rememberReaderAnchor: rememberReader,
    fromStart: blockId => question.marks(blockId),
  })
  const question = createQuestionLanding(() => props.hidden || paging() === "paused" ? undefined : sessionId(), () => { void fontsReady.then(attemptRestore) })

  return (
    <TranscriptClock.Provider value={{ now: timing.now, hold: timing.hold, end: timing.end, running: timing.running }}>
    <div class="transcript-shell">
      <div class="transcript" ref={(el) => (scroller = el)} onScroll={onScroll} inert={state().opening !== undefined}>
        <div class="transcript-content" ref={(el) => (content = el)}>
          <Show when={hasBefore() && blocks().length > 0 && (paging() === "manual" || lead()?.stalled("older"))}>
            <button class="load-older" aria-busy={loadingOlder() || undefined} onClick={olderPageScroll.load}>Load earlier messages</button>
          </Show>

          <Show when={state().status === "unavailable"}>
            <div class="block system error">{state().unavailable}</div>
          </Show>

          <Show when={state().blocks.length === 0 && state().localSubmissions.length === 0 && state().opening === undefined && state().status !== "loading"}>
            <IntroCard />
          </Show>

          {/* Keyed by the block's own identity, not by reference. A block object
              can be replaced by an equal one on any delta, so a reference-keyed
              list would dispose and rebuild every row: an expanded tool would
              collapse itself on the next token, and dragging to select text
              would be impossible while a turn streams. */}
          <Key each={drawnRows()} by={drawnKey}>
            {(row) => {
              // A row's kind is fixed by its key, so each branch below mounts
              // once for the row's life and never flips. A local message and
              // the runtime's row for it are one message.
              const local = () => {
                const current = row()
                return current.kind === "local" ? current : undefined
              }
              const inserted = () => {
                const current = row()
                return current.kind === "inserted" ? current.insert : undefined
              }
              const run = () => {
                const current = row()
                return current.kind === "toolGroup" ? current : undefined
              }
              const block = () => {
                const current = row()
                if (current.kind === "local") return current.block
                return current.kind === "toolGroup" || current.kind === "turnFold" || current.kind === "inserted" ? undefined : current
              }
              const turn = () => {
                const current = row()
                return current.kind === "turnFold" ? current : undefined
              }
              const identity = () => {
                const current = row()
                return current.kind === "inserted" ? drawnKey(current) : rowIdentity(current.kind === "local" ? current.block : current)
              }
              return (
                <div class="row" data-block={local() || inserted() ? undefined : identity()} classList={{ found: landing.markedRow() === identity() }}>
                  {landing.excerpt(identity)}
                  <Show when={inserted()}>{shownInsert => createComponent(shownInsert().render, {})}</Show>
                  <Show when={turn()}>{(fold) => (
                    <TurnFoldBlock fold={fold()} onToggle={() => disclosure.setOpen(sessionId(), fold().id, !fold().open)} />
                  )}</Show>
                  <Show when={run()} fallback={<Show when={block()}>{(shownBlock) => createComponent(Block, mergeProps(blockProps(shownBlock), {
                    get block() { return shownBlock() },
                    get body() { return local()?.body },
                    get delivery() {
                      const message = local()
                      return message && { notice: message.notice, onEdit: () => client.recallLocal(state().sessionId, message.id) }
                    },
                  }))}</Show>}>
                    {(settled) => <ToolGroupBlock group={settled()} tailCanGrow={tailCanGrow()} sessionId={sessionId()} disclosure={disclosure} processStatus={processStatus()} row={blockRow} presentation={toolPresentation} onOwnRow={holdCall} />}
                  </Show>
                </div>
              )
            }}
          </Key>

          <Show when={lead()?.stalled("newer")}>
            <button class="load-newer" aria-busy={loadingNewer() || undefined} onClick={() => lead()?.retryNewer()}>Load later messages</button>
          </Show>

          <Show when={state().atTail}>
            <For each={extensions}>{extension => extension.transcriptEnd?.()}</For>
          </Show>

          <Show when={state().sessionId} keyed>
            {(_selectedSessionId) => <ActivityStatus state={state()} />}
          </Show>
          <div class="transcript-clearance" aria-hidden="true" />
        </div>
      </div>

      {/* The destination a tap moved to, over whatever this pane still holds,
          until the destination can show: the previous session never stays on
          screen after a tap that left it. */}
      <Show when={state().opening}>
        {(opening) => (
          <div class="transcript-opening">
            <OpeningStage name={state().destinationName} failure={opening().failure} onRetry={retryOpening} />
          </div>
        )}
      </Show>

      <div class="transcript-jumps" onWheel={(event) => { scrollBeneath(event, scroller, noteGesture) }}>
        <Show when={state().opening === undefined && unreadWatch()}>
          {watch => {
            const label = () => `${watch().newLines} new ${watch().newLines === 1 ? "line" : "lines"}`
            return <button type="button" class="jump-watch" aria-label={`${label()}. Jump to watch output`}
              onClick={() => jumpToWatch(watch().toolUseId)}>Watch · {label()}</button>
          }}
        </Show>
        <Show when={(!following() || !state().atTail) && state().blocks.length > 0 && state().opening === undefined}>
          <ReturnToLatest unseen={unseenMessages()} onClick={jumpToLatest} />
        </Show>
      </div>
    </div>
    </TranscriptClock.Provider>
  )
}
