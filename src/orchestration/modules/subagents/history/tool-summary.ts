import { CorruptEventRowError, type AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { createReadQueue } from "../../../../infra/substrate/projection/read-queue.js"
import { memoizeSuccess } from "../../../../infra/async/success-memo.js"
import { unlandedFailureDisplay } from "../../../../infra/substrate/file-mutations/unlanded-work.js"
import { formatAgentFailureDisplay } from "../../../../infra/substrate/output/output-formatter.js"
import { agentResultSummary } from "../../../../infra/substrate/output/projector/structured-event-tool-results.js"
import type { ToolHistorySummary, SessionToolSummaryReader, SessionToolSummarySnapshot } from "../../../module-contract/module-seams.js"
import { readChatTurnEnd } from "../../../session/control/chat-session-run-evidence.js"
import { isVisibleTurnEnd, type TurnEnd } from "../../../session/conversation/turn-end-record.js"
import { createSubagentRunsByToolUseIdCursorReader } from "./subagent-history.js"
import type { SessionTotals, SubagentParentRunsView } from "./parent-runs.js"
import type { SubagentRunEntry } from "./subagent-run-types.js"
import { createChildMeasureReader, type ChildMeasure } from "./child-measures.js"

const log = Log.create({ service: "subagent-tool-summary" })

type Attempt = NonNullable<ToolHistorySummary["attempts"]>[number]

/** The attempts a call's card last stated, by the order its runs began. */
interface CallAttempts {
  attempts: readonly Attempt[]
  readonly indexByRunId: Map<string, number>
}

/** The state that one summary is made from: the runs and the paused runs' turn ends of one generation. */
interface SummarySource {
  readonly runs: SubagentParentRunsView
  turnEnd(childRunId: string): TurnEnd | undefined
}

/** Makes the summary of one call from one source. */
type MakeSummary = (source: SummarySource, toolUseId: string) => ToolHistorySummary | undefined

/** A summary that a generation did not make before a later replay changed its call. */
const NOT_MADE = Symbol("not made")

/** Read retained child facts independently of live capability selection.
 *  The parent's run owner holds every run in indexed pages, and a summary is
 *  made when a reader asks for its call: a transcript pays for the cards it
 *  shows, never for every card of the parent's history. A summary keeps its
 *  identity until its source changes. A replay reads only the run facts and
 *  the conversation entries committed since the last one, and forgets only
 *  the summaries of the calls they change. Its first replay names the calls
 *  whose run is open or paused, so the merged reader holds every card that
 *  can show a running child. Each replay that changes a summary publishes a
 *  new generation of the summaries, and an earlier one keeps answering as
 *  its own replay left the runs (`SummaryGeneration`). `measure` advances
 *  the held fold of the history of each child whose card a reader asks
 *  about. */
export function createSubagentToolSummaryReader(reader: AsyncEventStateReadSurface, sessionId: string): Required<SessionToolSummaryReader> {
  const cursor = createSubagentRunsByToolUseIdCursorReader(reader, sessionId)
  /** The summary of each call that the newest generation made, null for a call without a run. */
  const made = new Map<string, ToolHistorySummary | null>()
  const attemptsByToolUseId = new Map<string, CallAttempts>()
  /** The runs of each call that changed since its card last stated them. A
   *  card restates only those, so a call resumed again and again costs the
   *  same for its newest attempt as for its first. */
  const staleRunIdsByToolUseId = new Map<string, Set<string>>()
  /** The run each made summary states, which its measurement reads. */
  const summarizedRuns = new WeakMap<ToolHistorySummary, SubagentRunEntry>()
  const measurements = new WeakMap<ToolHistorySummary, ToolHistorySummary>()
  const histories = createChildMeasureReader(reader)
  const warnedUnreadableRuns = new Set<string>()
  /** The last turn end of each paused run's conversation, by run. */
  const turnEnds = new Map<string, TurnEnd | undefined>()
  /** The paused runs of each conversation, by conversation aggregate id. */
  const pausedRunsByConversation = new Map<string, Set<string>>()
  const pausedConversationByRunId = new Map<string, string>()
  let generation: SummaryGeneration | undefined
  let position = 0
  // The store's head when the last catch-up ran: one subagent card per
  // transcript block asks again, and an unmoved head has nothing new to read.
  let readThrough = -1
  // A transcript refresh asks again while a slow read runs; the refreshes
  // that wait share the next catch-up, so a burst reads the children once more.
  const replays = createReadQueue(async () => replay(await reader.capturePosition()))
  return {
    replay: (capture) => capture ? replays.run(async () => replay(await capture(reader))) : replays.read(),
    dispose: () => {
      cursor.dispose()
      histories.dispose()
    },
  }

  async function measure(summary: ToolHistorySummary): Promise<ToolHistorySummary> {
    const run = summarizedRuns.get(summary)
    if (!run) return summary
    return memoizeSuccess(measurements, summary, async () => measureRun(summary, run, await histories.read(run.childSessionId, run.completionEventId), warnedUnreadableRuns))
  }

  function snapshotOf(current: SummaryGeneration, changedToolUseIds: ReadonlySet<string>): SessionToolSummarySnapshot {
    return { position, summaries: current, changedToolUseIds, measure, sessionCalls: (childSessionId) => current.sessionCalls(childSessionId) }
  }

  async function replay(head: number): Promise<SessionToolSummarySnapshot> {
    if (generation && head === readThrough) return snapshotOf(generation, new Set())
    const first = readThrough < 0
    const replayed = await cursor.replay()
    const view = replayed.runs
    const changedToolUseIds = new Set(replayed.changedToolUseIds)
    const changedRuns = new Map<string, Set<string>>()
    const runChanged = (toolUseId: string, childRunId: string): void => {
      const ids = changedRuns.get(toolUseId)
      if (ids) ids.add(childRunId)
      else changedRuns.set(toolUseId, new Set([childRunId]))
    }
    for (const [toolUseId, runIds] of replayed.changedRunIdsByToolUseId) for (const childRunId of runIds) runChanged(toolUseId, childRunId)
    /** The turn ends that this replay replaces, for the earlier generation. */
    const replacedTurnEnds = new Map<string, TurnEnd | undefined>()
    const setTurnEnd = (childRunId: string, end: TurnEnd | undefined, keep: boolean): void => {
      if (!replacedTurnEnds.has(childRunId)) replacedTurnEnds.set(childRunId, turnEnds.get(childRunId))
      if (keep) turnEnds.set(childRunId, end)
      else turnEnds.delete(childRunId)
    }
    const unread = new Set<string>()
    if (first) {
      for (const childRunId of view.pausedRuns()) if (trackPaused(view.run(childRunId), setTurnEnd)) unread.add(childRunId)
      for (const toolUseId of view.liveCalls()) changedToolUseIds.add(toolUseId)
    } else {
      for (const runIds of changedRuns.values()) for (const childRunId of runIds) if (trackPaused(view.run(childRunId), setTurnEnd)) unread.add(childRunId)
      // A paused card states its child's last turn end, which a new entry of
      // the child's conversation can change.
      if (pausedRunsByConversation.size > 0 && head > readThrough) {
        for (const childRunId of await movedPausedRuns(readThrough, head)) {
          const toolUseId = view.run(childRunId)?.toolUseId
          if (toolUseId === undefined) continue
          unread.add(childRunId)
          changedToolUseIds.add(toolUseId)
          runChanged(toolUseId, childRunId)
        }
      }
    }
    const ends = await Promise.all([...unread].map(async (childRunId) => {
      const conversationId = view.run(childRunId)?.conversationId
      return [childRunId, conversationId === undefined ? undefined : (await readChatTurnEnd(reader, conversationId))?.end] as const
    }))
    for (const [childRunId, end] of ends) setTurnEnd(childRunId, end, true)
    // A run's change restates its call's card: its own row, or an attempt
    // row, whose session totals a later run can also change.
    for (const [toolUseId, runIds] of changedRuns) {
      changedToolUseIds.add(toolUseId)
      if (!attemptsByToolUseId.has(toolUseId)) continue
      const stale = staleRunIdsByToolUseId.get(toolUseId)
      if (stale) for (const childRunId of runIds) stale.add(childRunId)
      else staleRunIdsByToolUseId.set(toolUseId, new Set(runIds))
    }
    readThrough = head
    if (generation && changedToolUseIds.size === 0 && replacedTurnEnds.size === 0) return snapshotOf(generation, changedToolUseIds)
    const before = new Map<string, ToolHistorySummary | null | typeof NOT_MADE>()
    for (const toolUseId of changedToolUseIds) {
      before.set(toolUseId, made.has(toolUseId) ? made.get(toolUseId) ?? null : NOT_MADE)
      made.delete(toolUseId)
    }
    const next = new SummaryGeneration({ runs: view, turnEnd: (childRunId) => turnEnds.get(childRunId) }, makeCurrent, makeEarlier)
    generation?.supersede(next, before, replacedTurnEnds)
    generation = next
    // A first replay states every call, whether a fold from the facts or
    // saved pages named them, so a restored and a rebuilt owner of one
    // history start at the same revision.
    if (first ? view.callCount() > 0 : changedToolUseIds.size > 0) position += 1
    return snapshotOf(next, changedToolUseIds)
  }

  /** The summary of call `toolUseId` in the newest generation. */
  function makeCurrent(source: SummarySource, toolUseId: string): ToolHistorySummary | undefined {
    if (made.has(toolUseId)) return made.get(toolUseId) ?? undefined
    const summary = summarizeCall(source, toolUseId, true)
    made.set(toolUseId, summary ?? null)
    return summary
  }

  /** The summary of call `toolUseId` in a superseded generation, which no
   *  later replay asks for, so it keeps no attempts. */
  function makeEarlier(source: SummarySource, toolUseId: string): ToolHistorySummary | undefined {
    return summarizeCall(source, toolUseId, false)
  }

  /** The summary of call `toolUseId` from `source`. A call that
   *  was retried, or whose only run a parent's Resume continued, states its
   *  attempts. With `restates`, it keeps them, and restates only the runs
   *  that changed since its card stated them last. */
  function summarizeCall(source: SummarySource, toolUseId: string, restates: boolean): ToolHistorySummary | undefined {
    const { runs } = source
    const run = runs.call(toolUseId)
    if (!run) {
      if (restates) {
        attemptsByToolUseId.delete(toolUseId)
        staleRunIdsByToolUseId.delete(toolUseId)
      }
      return undefined
    }
    const retried = runs.callRunIds(toolUseId).length > 1
    const latest = summarizeRun(toolUseId, run, runs.sessionTotals(run.childRunId), retried, source.turnEnd(run.childRunId))
    summarizedRuns.set(latest, run)
    if (!retried && runs.resumesOf(run.childRunId).length === 0) return latest
    const summary = { ...latest, attempts: restateAttempts(source, toolUseId, run, latest, restates) }
    summarizedRuns.set(summary, run)
    return summary
  }

  /** The attempts of call `toolUseId`, in the order its runs began, with
   *  `latest` as the summary of its newest run `run`. */
  function restateAttempts(source: SummarySource, toolUseId: string, run: SubagentRunEntry, latest: ToolHistorySummary, restates: boolean): readonly Attempt[] {
    const { runs } = source
    let call = restates ? attemptsByToolUseId.get(toolUseId) : undefined
    const restated = call ? new Set([...staleRunIdsByToolUseId.get(toolUseId) ?? [], run.childRunId]) : runs.callRunIds(toolUseId)
    if (!call) {
      call = { attempts: [], indexByRunId: new Map() }
      if (restates) attemptsByToolUseId.set(toolUseId, call)
    }
    if (restates) staleRunIdsByToolUseId.delete(toolUseId)
    const { indexByRunId } = call
    const attempts = [...call.attempts]
    for (const childRunId of restated) {
      const candidate = runs.run(childRunId)
      if (!candidate) continue
      let index = indexByRunId.get(childRunId)
      if (index === undefined) {
        index = indexByRunId.size
        indexByRunId.set(childRunId, index)
      }
      const summary = candidate.childRunId === run.childRunId ? latest : summarizeRun(toolUseId, candidate, runs.sessionTotals(candidate.childRunId), index > 0, source.turnEnd(childRunId))
      summarizedRuns.set(summary, candidate)
      attempts[index] = { summary, resumes: runs.resumesOf(childRunId) }
    }
    call.attempts = attempts
    return attempts
  }

  /** Tracks `run` among the paused runs of its conversation, and says
   *  whether its turn end must be read. */
  function trackPaused(run: SubagentRunEntry | undefined, setTurnEnd: (childRunId: string, end: TurnEnd | undefined, keep: boolean) => void): boolean {
    if (!run) return false
    const { childRunId } = run
    const previous = pausedConversationByRunId.get(childRunId)
    const next = run.status === "paused" ? `conversation:${run.conversationId}` : undefined
    if (previous !== next) {
      if (previous !== undefined) {
        const paused = pausedRunsByConversation.get(previous)
        paused?.delete(childRunId)
        if (paused?.size === 0) pausedRunsByConversation.delete(previous)
        pausedConversationByRunId.delete(childRunId)
      }
      if (next !== undefined) {
        pausedConversationByRunId.set(childRunId, next)
        const paused = pausedRunsByConversation.get(next)
        if (paused) paused.add(childRunId)
        else pausedRunsByConversation.set(next, new Set([childRunId]))
      }
    }
    if (run.status !== "paused" && turnEnds.has(childRunId)) setTurnEnd(childRunId, undefined, false)
    return run.status === "paused"
  }

  /** The paused runs whose conversations appended entries after
   *  `afterPosition`, through `upperPosition`: one read of the entries
   *  committed in that range, routed to their runs by conversation. Only
   *  each fact's aggregate routes a run, so the pages defer their content:
   *  a large write in another conversation, such as a fork's copy, loads no
   *  tool content here. */
  async function movedPausedRuns(afterPosition: number, upperPosition: number): Promise<Set<string>> {
    const query = { aggregatePrefix: "conversation:", types: ["chat.entries.appended"] }
    const moved = new Set<string>()
    let cursorPosition = afterPosition
    for (;;) {
      const page = await reader.readPage(query, upperPosition, cursorPosition, true, "deferred")
      for (const fact of page.facts) {
        for (const childRunId of pausedRunsByConversation.get(fact instanceof CorruptEventRowError ? fact.row.aggregateId : fact.aggregateId) ?? []) moved.add(childRunId)
      }
      if (page.continuationPosition === null) return moved
      cursorPosition = page.continuationPosition
    }
  }
}

/** The summaries of a parent's calls as one replay left them, made on
 *  request from the run owner's pages. A lookup reads the pages of one call;
 *  enumeration reads every call's pages and makes every summary. A later
 *  replay that changes calls supersedes the generation and hands it what it
 *  made of those calls, so it answers them as before: a summary it made
 *  stays, and one it did not make it makes from its own state. Every other
 *  call reads the summaries of the newest generation, which are the same. */
class SummaryGeneration implements ReadonlyMap<string, ToolHistorySummary> {
  readonly #source: SummarySource
  readonly #makeCurrent: MakeSummary
  readonly #makeEarlier: MakeSummary
  #next: { readonly generation: SummaryGeneration; readonly before: ReadonlyMap<string, ToolHistorySummary | null | typeof NOT_MADE>; readonly turnEnds: ReadonlyMap<string, TurnEnd | undefined> } | undefined
  /** What this generation made after a later one superseded it. */
  #earlier: Map<string, ToolHistorySummary | null> | undefined

  constructor(source: SummarySource, makeCurrent: MakeSummary, makeEarlier: MakeSummary) {
    this.#source = source
    this.#makeCurrent = makeCurrent
    this.#makeEarlier = makeEarlier
  }

  /** The calls of the first and of the newest run of child session `childSessionId`. */
  sessionCalls(childSessionId: string): { readonly first?: string; readonly latest?: string } {
    return this.#source.runs.sessionCalls(childSessionId)
  }

  supersede(generation: SummaryGeneration, before: ReadonlyMap<string, ToolHistorySummary | null | typeof NOT_MADE>, turnEnds: ReadonlyMap<string, TurnEnd | undefined>): void {
    this.#next = { generation, before, turnEnds }
  }

  get(toolUseId: string): ToolHistorySummary | undefined {
    for (let step = this.#next; step; step = step.generation.#next) {
      if (!step.before.has(toolUseId)) continue
      const before = step.before.get(toolUseId)
      if (before !== NOT_MADE) return before ?? undefined
      this.#earlier ??= new Map()
      if (!this.#earlier.has(toolUseId)) this.#earlier.set(toolUseId, this.#makeEarlier(this.#sourceAsMade(), toolUseId) ?? null)
      return this.#earlier.get(toolUseId) ?? undefined
    }
    return this.#makeCurrent(this.#newest().#source, toolUseId)
  }

  #newest(): SummaryGeneration {
    return this.#next ? this.#next.generation.#newest() : this
  }

  /** The source as this generation saw it: its runs, and each turn end
   *  through the first value that a later replay replaced. */
  #sourceAsMade(): SummarySource {
    const first = this.#next
    return {
      runs: this.#source.runs,
      turnEnd: (childRunId) => {
        for (let step = first; step; step = step.generation.#next) if (step.turnEnds.has(childRunId)) return step.turnEnds.get(childRunId)
        return this.#source.turnEnd(childRunId)
      },
    }
  }

  has(toolUseId: string): boolean {
    return this.get(toolUseId) !== undefined
  }

  get size(): number {
    let size = 0
    for (const _ of this.entries()) size += 1
    return size
  }

  *entries(): MapIterator<[string, ToolHistorySummary]> {
    for (const toolUseId of this.#source.runs.calls()) {
      const summary = this.get(toolUseId)
      if (summary) yield [toolUseId, summary]
    }
  }

  *keys(): MapIterator<string> {
    for (const [toolUseId] of this.entries()) yield toolUseId
  }

  *values(): MapIterator<ToolHistorySummary> {
    for (const [, summary] of this.entries()) yield summary
  }

  [Symbol.iterator](): MapIterator<[string, ToolHistorySummary]> {
    return this.entries()
  }

  forEach(callback: (value: ToolHistorySummary, key: string, map: ReadonlyMap<string, ToolHistorySummary>) => void, thisArg?: unknown): void {
    for (const [toolUseId, summary] of this.entries()) callback.call(thisArg, summary, toolUseId, this)
  }
}

/** A summary states the figures its run records. Its totals are the whole
 *  session's work through the run, so a later attempt never changes an
 *  earlier row. A paused run states `end`,
 *  the last turn end of its conversation. */
function summarizeRun(
  toolUseId: string,
  run: SubagentRunEntry,
  totals: SessionTotals | undefined,
  ownsAttempt: boolean,
  end: TurnEnd | undefined,
): ToolHistorySummary {
  const model = [run.model, run.effort].filter(Boolean).join(" ")
  const duration = totals ? totals.duration : run.durationMs
  const totalTokens = totals ? totals.tokens : run.totalTokens
  const base = {
    toolUseId,
    description: run.description,
    totalToolCount: totals?.toolCount ?? run.toolUses ?? 0,
    ownsSettlement: ownsAttempt || run.status !== "failed",
    agentType: run.agentType,
    ...(duration !== undefined ? { duration } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(model ? { model } : {}),
    linkUri: `flywheel://session/${run.childSessionId}`,
  }
  switch (run.status) {
    case "completed":
    case "partial": {
      const summary = agentResultSummary(run.result, run.status === "partial")
      return { ...base, status: run.status, ...(summary === undefined ? {} : { summary }) }
    }
    case "cancelled":
    case "stopped":
      return { ...base, status: run.status }
    case "failed":
      return { ...base, status: "error", failure: run.unlanded ? unlandedFailureDisplay(run.unlanded) : formatAgentFailureDisplay(run.result ?? run.resultPreview ?? "Subagent failed") }
    case "paused": {
      if (!run.pausedBy) throw new Error(`Paused subagent run ${run.childRunId} does not record who paused it`)
      // The child's own last turn end names who interrupted it last: a
      // person, its parent agent, or the runtime. `subagent.paused` saves
      // the parent agent's interrupt as a person's, so the turn end is the
      // one authority. A planned replacement's cut reads as the active child
      // the successor resumes: it shows nothing. An interrupt recorded over
      // that cut reads as its own. A run whose conversation holds no turn
      // end keeps the actor that its fact records.
      if (!isVisibleTurnEnd(end)) return { ...base, status: "active" }
      return { ...base, status: "paused", pausedBy: end?.reason === "paused" ? end.pausedBy : run.pausedBy }
    }
    // A `created` run is owned by a live child. The cold boundary converts
    // every ownerless one before a fold reads it: recovery records
    // `subagent.interrupted` after a crash and the planned shutdown records
    // `subagent.paused`. A fold read while the child runs (a client that
    // attaches to the parent later) therefore shows the same active card as
    // the client that watched the dispatch.
    case "created":
      return { ...base, status: "active" }
    case "interrupted":
      return { ...base, status: "interrupted", ...(run.interruptionReason === "runtime_restarted" ? { interruption: "unexpected_exit" as const } : {}) }
  }
}

/** The figures a card states: the tool count and tokens its child's history
 *  measures before the run's completion, or the recorded figures where the
 *  history holds none of them. */
function measureRun(summary: ToolHistorySummary, run: SubagentRunEntry, measure: ChildMeasure, warnedUnreadableRuns: Set<string>): ToolHistorySummary {
  let totalToolCount = summary.totalToolCount
  if (measure.toolCount === "unreadable") {
    if (!warnedUnreadableRuns.has(run.childRunId)) {
      warnedUnreadableRuns.add(run.childRunId)
      log.warn("subagent run history is unreadable; using recorded tool count", {
        childRunId: run.childRunId,
        failureKind: "tool_execution_timeline",
      })
    }
  } else if (measure.toolCount !== undefined) {
    totalToolCount = measure.toolCount
  }
  const totalTokens = measure.tokens ?? summary.totalTokens
  if (totalToolCount === summary.totalToolCount && totalTokens === summary.totalTokens) return summary
  return { ...summary, totalToolCount, ...(totalTokens !== undefined ? { totalTokens } : {}) }
}
