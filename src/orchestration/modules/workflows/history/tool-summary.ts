import { HashMap, Option } from "effect"
import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { formatAgentFailureDisplay } from "../../../../infra/substrate/output/output-formatter.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { containSessionReads } from "../../../../infra/substrate/session-read-containment.js"
import { createReadQueue } from "../../../../infra/substrate/projection/read-queue.js"
import type { StoppedBy } from "../../../../protocol/runtime/app-service-types.js"
import type { WorkflowView } from "../../../../workflows/view/types.js"
import { loadQueueSnapshotFromReader } from "../../../../workflows/vm/recovery/workflow-view.js"
import { readWorkflowControls } from "../../../../workflows/vm/recovery/recovery-fold.js"
import { seedControlActivity, type WorkflowControlActivity } from "../../../../workflows/vm/recovery/control-activity.js"
import { workflowCard, workflowCardCut, workflowCardSettled } from "../../../../protocol/client/work/workflow/workflow-card.js"
import { workflowOutline, type WorkflowRunActivity } from "../../../../protocol/client/work/workflow/workflow-outline.js"
import { frontendAttempts, readLaunchedRunRecords, type WorkflowRunRecords } from "../../../session/metadata/frontend-attempts.js"
import { interruptsRun, workflowAggregateId } from "../../../../workflows/run/run-facts.js"
import type { WorkflowRunCut } from "../../../session/metadata/workflow-run-record.js"
import { isAgentInFlight, type AgentFailureDisplay, type PausedBy } from "../../../../infra/substrate/events/output-blocks.js"
import type { SessionToolSummaryReader, SessionToolSummarySnapshot, ToolHistorySummary } from "../../../module-contract/module-seams.js"
import { childCallOf, readChatTurnEnd } from "../../../session/control/chat-session-run-evidence.js"
import { holdsForPerson, type ChatTurnEnd } from "../../../session/conversation/turn-end-record.js"
import { readParentRuns, type ParentRun } from "../runs/run-record.js"
import { createWorkflowDurationReader, type WorkflowRunSources, type WorkflowRunTime } from "../runs/duration.js"
import { foldWorkflowMemberTotals, readHeldWorkflowMemberTotals, readWorkflowMemberTotals, type WorkflowMemberTotals } from "../../../workflow-host/member-totals.js"
import { memoizeSuccess } from "../../../../infra/async/success-memo.js"
import { workflowMembershipReader, type WorkflowMember } from "../../../session/metadata/workflow-membership.js"
import { readAttemptStarts, servedAttempts, type AttemptStarts } from "../../../../workflows/vm/host/attempt-conversations.js"
import { awaitsContinuation } from "../../../session/control/owed-work.js"
import type { ToolExecutionEntry } from "../../../session/runtime-facts/tool-execution-types.js"
import { createAggregateWatch } from "./aggregate-watch.js"
import { createFinalCards } from "./final-cards.js"
import { createLaunchCallReader } from "./launch-calls.js"

/** Resolve workflow cards from current ownership, independent of invocation origin.
 * The parent tool result remains the settlement owner; until it settles, the
 * card states the workflow's own state (`workflowCardState`). A Stop's result
 * states the card as the parent's builder will settle it, at once.
 * A final workflow (completed or canceled, so it cannot resume) shows the
 * card that an entry proven current holds, and costs no read per pass.
 * A pass reads only the cards that something moved: a run fact of this
 * parent's runs, a result of a launching call, a fact of the aggregates that
 * a card watches, or a live card's members. Workflows, not the chat's child
 * sessions, own these cards. */
export function createWorkflowToolSummaryReader(reader: AsyncEventStateReadSurface, sessionId: string): SessionToolSummaryReader {
  const durationOf = createWorkflowDurationReader(reader)
  // Only measurements without a live clock need fresh member evidence.
  const evidenceReads = new WeakMap<ToolHistorySummary, () => Promise<ToolHistorySummary>>()
  const members = workflowMembershipReader(reader)
  const launchCalls = createLaunchCallReader(reader, sessionId)
  // What each card watches: a proven final entry its every aggregate, and a
  // live card its workflow and its current agent's conversation, where an
  // interrupt records the agent's turn end. A member's own work moves none
  // of a live card's: it moves only the totals, which one held fold of
  // every member advances.
  const watch = createAggregateWatch(reader)
  const finals = createFinalCards(reader, watch)
  const summaries = new Map<string, ToolHistorySummary>()
  // Every card that states no proven entry, as its last read found it.
  const cards = new Map<string, CardEntry>()
  // The members of each live card as its last read found them. The
  // membership owner answers with the same array until a membership fact
  // moves them.
  const liveMembers = new Map<string, readonly WorkflowMember[]>()
  // Each live card's control activity from the pass's one read of them all.
  const activities = new Map<string, WorkflowControlActivity>()
  // The card behind each published summary that states no members' totals
  // yet. Its measurement totals and folds that card once per summary.
  const unmeasured = new WeakMap<ToolHistorySummary, CardEntry>()
  const measurements = new WeakMap<ToolHistorySummary, ToolHistorySummary>()
  // Summaries from a final card's proven entry, which states every figure.
  const settled = new WeakSet<ToolHistorySummary>()
  // The member times that each published card folded, by the version of the
  // held member fold's durations, so a card folds again only when they move.
  const timed = new Map<string, number>()
  // The active time that each member of a live card recorded, which the held
  // member fold advances in place.
  const memberTimes = new Map<string, ReadonlyMap<string, number>>()
  // A child whose attempt rows this build cannot read shows no outline, and
  // the parent's transcript still reads.
  const queueReads = containSessionReads(log, "read workflow view")
  // What each child's launch recorded once: the run's name and the persona
  // of each agent record.
  const records = new Map<string, WorkflowRunRecords>()
  async function recordsOf(childId: string, call: ToolExecutionEntry | undefined): Promise<WorkflowRunRecords | undefined> {
    const known = records.get(childId)
    if (known !== undefined) return known
    const read = await queueReads.read(childId, () => readLaunchedRunRecords(reader, childId, call), undefined)
    if (read !== undefined) records.set(childId, read)
    return read
  }
  let runs: HashMap.HashMap<string, ParentRun> | undefined
  const childOfLaunch = new Map<string, string>()
  let calls: ReadonlyMap<string, ToolExecutionEntry | undefined> = new Map()
  let position = 0
  // The store's head when the last read ran: one card per transcript block
  // asks again, and an unmoved head has nothing new to read.
  let readThrough = -1
  // Children that the next read visits although no fact moved them: a
  // final card whose entry a measurement built.
  const dirty = new Set<string>()
  // A transcript refresh asks again while a slow read runs; the refreshes
  // that wait share the next read, so a burst reads the children once more.
  const replays = createReadQueue(async () => replay(await reader.capturePosition()))
  return {
    replay: (capture) => capture ? replays.run(async () => replay(await capture(reader))) : replays.read(),
  }

  // A read consumes what moved the cards it visits, so a read that fails
  // leaves them to the next one.
  async function replay(head: number): Promise<SessionToolSummarySnapshot> {
    if (head === readThrough && dirty.size === 0) return { position, summaries, changedToolUseIds: new Set(), measure }
    const visit = new Set(dirty)
    dirty.clear()
    try {
      return await readCards(head, visit)
    } catch (error) {
      for (const id of visit) dirty.add(id)
      throw error
    }
  }

  async function readCards(head: number, visit: Set<string>): Promise<SessionToolSummarySnapshot> {
    const changedToolUseIds = new Set<string>()
    // Registrations, cuts, and completions of every child come from the one
    // held index of every run, never from a fold per child; its map of this
    // parent's runs is the same until one of them moves.
    const next = await readParentRuns(reader, sessionId)
    if (next !== runs) {
      const known = runs ?? HashMap.empty<string, ParentRun>()
      for (const [childId, run] of next) {
        const previous = Option.getOrUndefined(HashMap.get(known, childId))
        if (previous === run) continue
        visit.add(childId)
        if (previous && previous.run.launchedFrom.toolUseId !== run.run.launchedFrom.toolUseId) forget(childId, previous, changedToolUseIds)
      }
      for (const [childId, run] of known) if (!HashMap.has(next, childId)) forget(childId, run, changedToolUseIds)
      runs = next
      childOfLaunch.clear()
      for (const [childId, run] of next) childOfLaunch.set(run.run.launchedFrom.toolUseId, childId)
      launchCalls.track(childOfLaunch.keys())
    }
    const [launchRead, watchRead] = await Promise.allSettled([launchCalls.read(), watch.advance(head)])
    // The watch and the launch reader each hand a moved card over once, so
    // it joins the visit before any failure, which leaves the visit to the
    // next read.
    if (watchRead.status === "fulfilled") {
      for (const childId of watchRead.value) {
        finals.moved(childId)
        visit.add(childId)
      }
    }
    if (launchRead.status === "fulfilled") {
      calls = launchRead.value.calls
      // A Cancel is the launching call's result, in this session, not the
      // child's: it lands before the Cancel's teardown moves the child.
      for (const toolUseId of launchRead.value.changed) {
        const childId = childOfLaunch.get(toolUseId)
        if (childId !== undefined) visit.add(childId)
      }
    }
    if (launchRead.status === "rejected") throw launchRead.reason
    if (watchRead.status === "rejected") throw watchRead.reason
    const live = [...liveMembers.keys()]
    const lists = await Promise.all(live.map((childId) => members.list(childId)))
    for (const [index, childId] of live.entries()) if (lists[index] !== liveMembers.get(childId)) visit.add(childId)
    const visited = [...visit].flatMap((childId) => Option.toArray(HashMap.get(next, childId))).sort((left, right) => left.position - right.position)
    // Cards whose own evidence states something new in this read.
    const restated = new Set<string>()
    // Unbounded reads delayed a control request by seconds on populated
    // sessions. Four children keep the expensive history reads bounded.
    for (let offset = 0; offset < visited.length; offset += 4) {
      for (const result of await Promise.all(visited.slice(offset, offset + 4).map((run) => resolveChild(run, head)))) {
        const { toolUseId, childId } = result
        if (result.kind === "proven") {
          cards.delete(childId)
          leaveLive(childId)
          if (summaries.get(toolUseId) === result.summary) continue
          settled.add(result.summary)
          summaries.set(toolUseId, result.summary)
          changedToolUseIds.add(toolUseId)
          continue
        }
        cards.set(childId, result.card)
        if (result.kind === "final") {
          // A final card without an entry is read again only when its Cancel
          // moves or a measurement builds its entry, never per pass.
          leaveLive(childId)
          watch.forget(childId)
          const untotalled: ToolHistorySummary = { ...result.card.summary, totalToolCount: 0 }
          unmeasured.set(untotalled, result.card)
          summaries.set(toolUseId, untotalled)
          changedToolUseIds.add(toolUseId)
          continue
        }
        finals.forget(childId)
        liveMembers.set(childId, result.memberships)
        watch.watch(childId, [workflowAggregateId(childId), ...(result.current === undefined ? [] : [`conversation:${result.current}`])])
        restated.add(toolUseId)
      }
    }
    if (liveMembers.size > 0) {
      // One read advances the control of every live card, and its held
      // folds stay held during it, however many cards the parent has.
      const controls = await readWorkflowControls(reader, [...liveMembers.keys()])
      activities.clear()
      for (const [childId, control] of controls) if (control) activities.set(childId, control.activity)
    }
    // The totals of every live card's members and descendants come from one
    // held fold, which reads only the facts committed since its last read. A
    // card that no reader measured yet states only its own evidence, so a
    // replay seeds no card's members: `measure` does, for the cards a client
    // reads. A final card states its totals only through its entry.
    for (const childId of liveMembers.keys()) {
      // SAFETY: a live card's read sets its entry before its members.
      const card = cards.get(childId)!
      const { toolUseId } = card
      const published = summaries.get(toolUseId)
      const totals = await readHeldWorkflowMemberTotals(reader, childId)
      if (totals === undefined) {
        if (published && !restated.has(toolUseId)) continue
        const untotalled: ToolHistorySummary = { ...card.summary, totalToolCount: 0 }
        unmeasured.set(untotalled, card)
        summaries.set(toolUseId, untotalled)
        changedToolUseIds.add(toolUseId)
        continue
      }
      // A card folds again when its own evidence moved, or when a member's
      // recorded time moved, which happens once at the end of each episode
      // of a member's work. A member's tool and stream facts move only the
      // totals, so they cost no fold.
      const refold = !published || restated.has(toolUseId) || timed.get(childId) !== totals.durations.version
      if (!refold && published.totalToolCount === totals.toolCount && published.totalTokens === tokensOf(totals)) continue
      timed.set(childId, totals.durations.version)
      const folded = !refold ? { ...published, ...figuresOf(totals) } : await totalled(childId, card, totals)
      if (published && JSON.stringify(published) === JSON.stringify(folded)) continue
      summaries.set(toolUseId, folded)
      changedToolUseIds.add(toolUseId)
    }
    if (changedToolUseIds.size > 0) position += 1
    readThrough = head
    return { position, summaries, changedToolUseIds, measure }
  }

  /** Drops the card of `childId`, whose run left this parent or changed its launching call. */
  function forget(childId: string, run: ParentRun, changed: Set<string>): void {
    const { toolUseId } = run.run.launchedFrom
    if (summaries.delete(toolUseId)) changed.add(toolUseId)
    cards.delete(childId)
    leaveLive(childId)
    records.delete(childId)
    finals.forget(childId)
    watch.forget(childId)
  }

  function leaveLive(childId: string): void {
    liveMembers.delete(childId)
    activities.delete(childId)
    timed.delete(childId)
    memberTimes.delete(childId)
  }

  async function resolveChild(run: ParentRun, head: number) {
    const { workflowId: childId } = run
    const { toolUseId } = run.run.launchedFrom
    const call = calls.get(toolUseId)
    const stoppedBy = childCallOf(call).stoppedBy
    const linkUri = `flywheel://workflow/${childId}`
    // Final: no turn changes the run again (PI-INTERACTION-022). The
    // completion fact settles it, also for a run whose completed control
    // a later runtime stop aborted.
    if (stoppedBy !== undefined || run.completed) {
      const entry = await finals.card(childId, stoppedBy, head)
      if (entry.kind === "proven") return { kind: "proven" as const, toolUseId, childId, summary: entry.summary }
      const launch = await recordsOf(childId, call)
      const summary: UntotalledSummary = {
        toolUseId, linkUri, status: stoppedBy === undefined ? "completed" : stoppedBy === "person" ? "stopped" : "cancelled", ownsSettlement: false,
        ...(launch === undefined ? {} : { label: launch.name }),
      }
      return { kind: "final" as const, toolUseId, childId, card: { toolUseId, summary, final: { stop: stoppedBy } } satisfies CardEntry }
    }
    const [evidence, memberships] = await Promise.all([readCardEvidence(childId, call), members.list(childId)])
    const { queue } = evidence
    const current = queue?.attempts[queue.cursor]?.lastConversationId
    const [agentTurnEnd, owed] = await Promise.all([
      current === undefined ? undefined : readChatTurnEnd(reader, current),
      // Only control that the runtime's stop paused reads as at rest while it is owed.
      queue?.status === "paused" ? awaitsContinuation(reader, childId) : false,
    ])
    const cardState = evidence.unreadable ? UNREADABLE_PROGRESS_STATE : workflowCardState(owed ? "running" : queue?.status, agentTurnEnd, run.cut)
    const summary: UntotalledSummary = {
      toolUseId, linkUri,
      // Only a live card asks whether a member's turn runs.
      memberSessionIds: memberships.map((membership) => membership.sessionId),
      ...cardState,
      ownsSettlement: false,
      ...(evidence.launch === undefined ? {} : { label: evidence.launch.name }),
    }
    const card: CardEntry = { toolUseId, summary, plan: planOf(evidence, memberships, cardState.status) }
    return { kind: "live" as const, toolUseId, childId, current, memberships, card }
  }

  /** What a card folds from its workflow's own records: its view, the
   *  conversation each attempt started in, and what its launch recorded. */
  async function readCardEvidence(childId: string, call: ToolExecutionEntry | undefined): Promise<CardEvidence> {
    const [queueRead, starts, launch] = await Promise.all([
      queueReads.read(childId, () => loadQueueSnapshotFromReader(reader, childId), UNREADABLE_QUEUE),
      queueReads.read(childId, () => readAttemptStarts(reader, childId), NO_STARTS),
      recordsOf(childId, call),
    ])
    return queueRead === UNREADABLE_QUEUE ? { queue: null, unreadable: true, starts, launch } : { queue: queueRead, unreadable: false, starts, launch }
  }

  /** The card's members' totals, its fold, and its active time, measured
   *  when the card is drawn rather than when its evidence is read. The first
   *  measurement of a live card seeds its members in the held fold, and
   *  every replay after it restates the card as they move. A final card's
   *  first measurement records its entry, which every later replay states. */
  async function measure(summary: ToolHistorySummary, live = false): Promise<ToolHistorySummary> {
    if (settled.has(summary)) return summary
    // SAFETY: resolveChild sets this URI on every summary; the history registry routes measurements only to their publishing owner.
    const childId = summary.linkUri!.slice("flywheel://workflow/".length)
    const card = unmeasured.get(summary)
    if (card?.final !== undefined) {
      const { final } = card
      return await memoizeSuccess(measurements, summary, async () => {
        const built = await finals.build(childId, final.stop, (at) => computeFinal(childId, card, at))
        // The entry moves no aggregate, so the next replay visits the card to state it.
        dirty.add(childId)
        return built
      })
    }
    if (live) return measureClock(childId, summary, card, true)
    let read = evidenceReads.get(summary)
    if (!read) {
      read = createReadQueue(() => measureClock(childId, summary, card, false)).read
      evidenceReads.set(summary, read)
    }
    return read()
  }

  async function measureClock(childId: string, summary: ToolHistorySummary, card: CardEntry | undefined, live: boolean): Promise<ToolHistorySummary> {
    const [measured, time] = await Promise.all([
      card === undefined ? summary : memoizeSuccess(measurements, summary, async () => totalled(childId, card, await readWorkflowMemberTotals(reader, childId))),
      durationOf(childId, live, sourcesOf(childId)),
    ])
    const timedRun = timedSummary(measured, time, live)
    if (!live && !isAgentInFlight(summary.status)) return timedRun
    const running = live ? time : await durationOf(childId, true, sourcesOf(childId))
    return { ...timedRun, atInterrupt: interruptedCard(cards.get(childId)?.plan, running, memberTimes.get(childId)) }
  }

  /** The full computation of a final card, from inputs read at or after
   *  `at`: its own evidence, its members' totals and their newest evidence
   *  folded once through `at` and not held, and its run's activity from one
   *  read of its control. A final card is computed once, so none of these
   *  holds a fold of its own that would evict a live card's. */
  async function computeFinal(childId: string, card: CardEntry, at: number): Promise<ToolHistorySummary> {
    const [evidence, memberships, folded, activity] = await Promise.all([
      readCardEvidence(childId, calls.get(card.toolUseId)),
      members.list(childId),
      foldWorkflowMemberTotals(reader, childId, at),
      readFinalActivity(reader, childId, at),
    ])
    const { totals } = folded
    const time = await durationOf(childId, false, { activity, memberEvidence: async () => folded.evidence })
    const plan = planOf(evidence, memberships, card.summary.status)
    return timedSummary({ ...card.summary, ...(plan === undefined ? {} : { card: foldCard(plan, totals.durations.bySession, time) }), ...figuresOf(totals) }, time, false)
  }

  /** The card with its members' totals and the fold of its plan, with each
   *  started agent timed by the active time that its session recorded. A
   *  card that a client does not fold itself is one whose run does not run,
   *  so its phases read the run's intervals with no open one. */
  async function totalled(childId: string, card: CardEntry, totals: WorkflowMemberTotals): Promise<ToolHistorySummary> {
    memberTimes.set(childId, totals.durations.bySession)
    const folded = card.plan === undefined ? undefined : foldCard(card.plan, totals.durations.bySession, await durationOf(childId, false, sourcesOf(childId)))
    return { ...card.summary, ...(folded === undefined ? {} : { card: folded }), ...figuresOf(totals) }
  }

  /** The activity that this reader holds for a live card, so its time opens
   *  no fold of its run alone. */
  function sourcesOf(childId: string): WorkflowRunSources | undefined {
    const activity = activities.get(childId)
    return activity === undefined ? undefined : { activity }
  }
}

/** The control activity of a final run through `at`, from one read of its
 *  workflow's facts. It runs once per final card, when a client first draws
 *  it; the entry it builds serves every later pass. */
async function readFinalActivity(reader: AsyncEventStateReadSurface, workflowId: string, at: number): Promise<WorkflowControlActivity> {
  return seedControlActivity((await reader.readSlice({ aggregateId: workflowAggregateId(workflowId), beforePosition: at + 1 }, true)).facts)
}

/** What a card folds from its workflow's own records. `queue` is null when
 *  the view does not exist yet or this build cannot read it (`unreadable`). */
interface CardEvidence {
  readonly queue: WorkflowView | null
  readonly unreadable: boolean
  readonly starts: AttemptStarts
  readonly launch: WorkflowRunRecords | undefined
}

/** The plan of a card in `status`: its attempts and tree, and the attempt
 *  that each member session serves. */
function planOf({ queue, starts, launch }: CardEvidence, memberships: readonly WorkflowMember[], status: ToolHistorySummary["status"]): CardPlan | undefined {
  if (queue === null) return undefined
  const served = servedAttempts(starts, queue.attempts)
  return {
    view: { attempts: frontendAttempts(queue, launch?.personas), tree: queue.tree },
    status,
    agents: memberships.map((member) => ({ sessionId: member.sessionId, attemptId: served.get(member.conversationId) ?? member.membership.attemptId })),
  }
}

/** A measured card with its run's time: the accumulated time alone, or for
 *  a live card that time and its open interval as one coherent clock. */
function timedSummary(measured: ToolHistorySummary, time: WorkflowRunTime, live: boolean): ToolHistorySummary {
  if (!live) return time.durationMs > 0 ? { ...measured, duration: time.durationMs } : measured
  return { ...measured, duration: time.durationMs, ...(time.streamingStartedAt === null ? {} : { activeStartedAt: time.streamingStartedAt }) }
}

const log = Log.create({ service: "workflow-tool-summary" })

/** The plan of a card that the summary reader folds: the run's attempts and
 *  tree, the card's state, and the attempt that each member session serves. */
interface CardPlan {
  readonly view: Parameters<typeof workflowOutline>[0]
  readonly status: ToolHistorySummary["status"]
  readonly agents: readonly { readonly sessionId: string; readonly attemptId: string }[]
}

/** A card as its own evidence states it, before its members' totals and
 *  times, with the plan that its card folds once those are read. */
interface CardEntry {
  readonly toolUseId: string
  readonly summary: UntotalledSummary
  /** A live card's plan. A final card's computation reads its own. */
  readonly plan?: CardPlan
  /** Present for a final card: the launching call's Cancel it was read under. */
  readonly final?: { readonly stop: StoppedBy | undefined }
}

/** The bounded fold of a card's plan, with each started agent timed by the
 *  active time that its session recorded, and its phases by when the run was
 *  active. */
function foldCard(plan: CardPlan, durations: ReadonlyMap<string, number>, activity: WorkflowRunActivity) {
  const live = plan.agents.map(({ attemptId, sessionId }) => ({ attemptId, sessionId, duration: durations.get(sessionId) ?? 0, revision: 0 }))
  return workflowCard(workflowOutline(plan.view, workflowCardCut(plan.status), live, activity), { settled: workflowCardSettled(plan.status) })
}

/** The card of a run in flight once an interrupt holds it, from what its
 *  last measurement read: the run's open interval ends at the cut, and every
 *  figure folds as the reader folds the saved interrupt. */
function interruptedCard(plan: CardPlan | undefined, running: WorkflowRunTime, recorded: ReadonlyMap<string, number> | undefined): NonNullable<ToolHistorySummary["atInterrupt"]> {
  return (at, activeMs) => {
    const start = running.streamingStartedAt ?? at
    const end = Math.max(start, at)
    const duration = running.durationMs + end - start
    if (plan === undefined) return { duration }
    const durations = new Map(plan.agents.map(({ sessionId }) => [sessionId, activeMs(sessionId) ?? recorded?.get(sessionId) ?? 0]))
    return { duration, card: foldCard({ ...plan, status: "paused" }, durations, { activeIntervals: [...running.activeIntervals, { start, end }], streamingStartedAt: null }) }
  }
}

function tokensOf(totals: WorkflowMemberTotals): number {
  return totals.display.totalInputTokens + totals.display.totalOutputTokens
}

/** The figures a card states from its members' totals. */
function figuresOf(totals: WorkflowMemberTotals): Pick<ToolHistorySummary, "totalToolCount" | "totalTokens"> {
  return { totalToolCount: totals.toolCount, totalTokens: tokensOf(totals) }
}

/** A card as its own evidence states it, before its members' totals. */
type UntotalledSummary = ToolHistorySummary extends infer Summary ? Summary extends unknown ? Omit<Summary, "totalToolCount" | "totalTokens"> : never : never

/** What the queue read answers when this build cannot read the workflow's
 *  saved progress, which differs from a queue that does not exist yet. */
const UNREADABLE_QUEUE = "unreadable" as const
const NO_STARTS: AttemptStarts = new Map()

/** Saved progress that this build cannot read cannot run either, so its card
 *  reads as interrupted by the runtime, with no spinner and no ticking time.
 *  The card's notice and Restart come from the row's admission. */
const UNREADABLE_PROGRESS_STATE: WorkflowCardState = { status: "paused", pausedBy: "runtime" }

type WorkflowCardState =
  | { readonly status: "pending" | "active" | "completed" | "stopped" | "cancelled" }
  | { readonly status: "paused"; readonly pausedBy: PausedBy }
  | { readonly status: "error"; readonly failure: AgentFailureDisplay }

/** The card state of a workflow whose launching call has not settled, read
 *  from the workflow's own evidence the way its row reads it: the committed
 *  status, the turn end of its current agent, and whether a runner holds it.
 *  An interrupted workflow is not running, so its card shows no spinner and
 *  no ticking time. Interrupted means paused control, running control that no
 *  runner holds (an unexpected exit), or a recorded interrupt or crash of its
 *  agent. The agent's turn end names who interrupted it; anything else is the
 *  runtime's, unless the run's own cut names its author. A cut that only
 *  holds the agents that have not started leaves the run at work. A planned replacement's cut of a running workflow reads as the
 *  running workflow that its successor continues, as it does for a subagent,
 *  and so does the paused control that the cut's abort commits while the
 *  successor owes the run its continuation (the caller passes it as
 *  running). This reader holds only the durable evidence of one agent; the
 *  transcript's card join lays the live run of every member over it, as a
 *  row's live status wins over its evidence. */
function workflowCardState(status: WorkflowView["status"] | undefined, agentTurnEnd: ChatTurnEnd | undefined, cut: WorkflowRunCut | null): WorkflowCardState {
  const interrupted = interruptsRun(cut) && cut.by !== "replacement" ? { status: "paused" as const, pausedBy: cut.by } : undefined
  switch (status) {
    case undefined:
      return { status: "pending" }
    // No agent runs: none started yet, or an interrupt holds the ones left.
    case "idle":
      return interrupted ?? { status: "pending" }
    case "completed":
      return { status: "completed" }
    case "failed":
      return { status: "error", failure: formatAgentFailureDisplay("Workflow failed") }
    case "paused":
      return agentTurnEnd?.end.reason === "paused" ? { status: "paused", pausedBy: agentTurnEnd.end.pausedBy } : interrupted ?? { status: "paused", pausedBy: "runtime" }
    case "running": {
      if (interrupted) return interrupted
      return holdsForPerson(agentTurnEnd) ? { status: "paused", pausedBy: interruptedBy(agentTurnEnd) } : { status: "active" }
    }
  }
}

function interruptedBy(agentTurnEnd: ChatTurnEnd | undefined): PausedBy {
  return agentTurnEnd?.end.reason === "paused" ? agentTurnEnd.end.pausedBy : "runtime"
}
