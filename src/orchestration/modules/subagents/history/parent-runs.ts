import { parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js"
import { CorruptEventRowError, type AsyncEventStateReadSurface, type FactQuery, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { openProjectionPages, ProjectionPageError, type ProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import { createReadQueue } from "../../../../infra/substrate/projection/read-queue.js"
import { firstTimestamp, loadSubagentRunsFromEvents, SUBAGENT_RUN_FACT_TYPES } from "./subagent-run-projection.js"
import { parseSubagentRunFact } from "../facts.js"
import type { SubagentRunEntry } from "./subagent-run-types.js"
import type { ChildRunSelection } from "../../../module-contract/module-seams.js"
import { decodeSessionMetadataFactForReplay } from "../../../session/metadata/session-metadata-facts.js"
import { heldResumeCalls, resumeAcknowledgementAt, type ResumeAcknowledgement, type ResumeCall } from "./resume-calls.js"

const log = Log.create({ service: "subagent-parent-runs" })
const RUN_FACT_TYPES: ReadonlySet<string> = new Set(SUBAGENT_RUN_FACT_TYPES)

/** The format of the owner's pages. A new build reuses them while this
 *  holds. Change it with any change to which facts the owner keeps, such as
 *  a new run fact type, or to what a collection or the manifest holds.
 *  2: indexed pages replace the saved list of every run fact. */
const PARENT_RUNS_PAGES_VERSION = 4

/** Every fact the owner keeps, of the parent and of any child. This scope
 *  proves the saved pages current. */
const PARENT_RUNS_SCOPE = { types: [...SUBAGENT_RUN_FACT_TYPES, "session.child.linked"] }

/** After a run settles, the child can start a new run or resume the
 *  previous one. A Cancel can also follow a failed or partial run. */
const RUN_START_TYPES: readonly string[] = ["child_run.created", "subagent.resumed", "subagent.canceled"]

/** The run facts that only an open run receives. A catch-up reads them for
 *  the active children only, so its work grows neither with the settled
 *  children of the parent nor with the work of other parents' children. */
const OPEN_RUN_TYPES: readonly string[] = SUBAGENT_RUN_FACT_TYPES.filter((type) => !RUN_START_TYPES.includes(type))

/** The states of a run that an open-run fact can follow: running, paused, or
 *  interrupted (a crash's interrupt continues). */
const isOpen = (run: SubagentRunEntry): boolean => run.status === "created" || run.status === "paused" || run.status === "interrupted"

interface ParentRunsManifest {
  readonly position: number
  readonly acknowledgementsTaken: number
}

interface ResumedRun {
  readonly childRunId: string
  readonly sameRun: boolean
}

/** A child session's work through one of its runs: that run plus every
 *  earlier run of the session, in the order the session's runs began. A
 *  retry continues the same child session under a new run, so an attempt
 *  states the whole session's work through it. Run durations are active
 *  time, so the wait between attempts is never counted. */
export interface SessionTotals {
  readonly toolCount: number
  readonly tokens: number | undefined
  readonly duration: number
}

/** The runs of one child session that its parent's owner holds. */
export interface ChildSessionRuns {
  readonly runs: readonly (SubagentRunEntry & { readonly isLaunchRun: boolean; readonly isScriptResult: boolean })[]
  /** The run the session began last. */
  readonly latestRunId: string | undefined
}

/** The calls and runs that catch-ups changed since a feed was last taken. */
interface RunChanges {
  readonly toolUseIds: ReadonlySet<string>
  /** The runs of each call whose entry, session totals, or Resume calls changed. */
  readonly runIdsByToolUseId: ReadonlyMap<string, ReadonlySet<string>>
}

interface RunChangeWatch {
  take(): RunChanges
  close(): void
}

interface ChangeFeed {
  toolUseIds: Set<string>
  runIdsByToolUseId: Map<string, Set<string>>
}

/** The parent's runs as one catch-up of their owner left them. Every lookup
 *  reads only the pages of the ids it names, and a view keeps answering for
 *  its own catch-up after later ones; the sets that the owner's readers walk
 *  on a catch-up (`liveCalls`, `pausedRuns`, `callsOf`, `calls`) state the
 *  current runs. A lookup can throw `ProjectionPageError`; the owner's next
 *  catch-up then folds again from the facts. */
export interface SubagentParentRunsView {
  /** The newest run of call `toolUseId`. */
  call(toolUseId: string): SubagentRunEntry | undefined
  /** The runs of call `toolUseId`, in the order they joined it. */
  callRunIds(toolUseId: string): readonly string[]
  run(childRunId: string): SubagentRunEntry | undefined
  sessionTotals(childRunId: string): SessionTotals | undefined
  /** The settled Resume calls that continue run `childRunId`. */
  resumesOf(childRunId: string): readonly { readonly toolUseId: string; readonly sameRun: boolean }[]
  /** The calls of the first and of the newest run of child session `childSessionId`. */
  sessionCalls(childSessionId: string): { readonly first?: string; readonly latest?: string }
  /** The calls whose newest run is open or paused: the only calls whose card can show a running child. */
  liveCalls(): Iterable<string>
  /** Every run that is paused, whose card states its conversation's last turn end. */
  pausedRuns(): Iterable<string>
  /** The calls whose newest run ran agent `agentType`, in the order they began. */
  callsOf(agentType: string): Iterable<string>
  /** Every call, in the order they began. Reads every page of the calls. */
  calls(): Iterable<string>
  callCount(): number
}

/** A fold collection that a view reads. Each value that a catch-up replaces
 *  is kept first and sealed under the generation that the catch-up starts,
 *  so a view of the generation before it still reads it (`RunsGeneration`).
 *  The owner holds only the newest generation, so it keeps only the values
 *  that its last catch-up replaced. */
class Logged<V> {
  readonly #map: Map<string, V>
  #replaced = new Map<string, V | undefined>()
  readonly #sealed = new WeakMap<RunsGeneration, ReadonlyMap<string, V | undefined>>()

  constructor(map: Map<string, V>) {
    this.#map = map
  }

  get(key: string): V | undefined {
    return this.#map.get(key)
  }

  keys(): MapIterator<string> {
    return this.#map.keys()
  }

  get size(): number {
    return this.#map.size
  }

  set(key: string, value: V): void {
    if (!this.#replaced.has(key)) this.#replaced.set(key, this.#map.get(key))
    this.#map.set(key, value)
  }

  get changed(): boolean {
    return this.#replaced.size > 0
  }

  /** Keeps what this collection replaced since the last seal under `generation`. */
  seal(generation: RunsGeneration): void {
    if (this.#replaced.size === 0) return
    this.#sealed.set(generation, this.#replaced)
    this.#replaced = new Map()
  }

  /** The values that the catch-up that started `generation` replaced. */
  replacedAt(generation: RunsGeneration): ReadonlyMap<string, V | undefined> | undefined {
    return this.#sealed.get(generation)
  }
}

/** The state that the owner's views read, as one catch-up left it. The
 *  next catch-up supersedes it with the generation under which each
 *  collection sealed the values that it replaced, so the view of this
 *  generation reads its own state for every key: the first replaced value
 *  that a later generation sealed, and the current value otherwise. Only
 *  views hold a superseded generation. */
class RunsGeneration {
  readonly #current: Collections
  #next: RunsGeneration | undefined

  constructor(current: Collections) {
    this.#current = current
  }

  /** Whether this generation reads `current`. */
  over(current: Collections): boolean {
    return this.#current === current
  }

  supersede(next: RunsGeneration): void {
    this.#next = next
  }

  /** The runs as this generation holds them. */
  view(): SubagentParentRunsView {
    const current = this.#current
    const run = (childRunId: string | undefined) => childRunId === undefined ? undefined : this.#read(current.runs, childRunId)
    return {
      call: (toolUseId) => run(this.#read(current.callRuns, toolUseId)?.ids.at(-1)),
      callRunIds: (toolUseId) => this.#read(current.callRuns, toolUseId)?.ids ?? [],
      run,
      sessionTotals: (childRunId) => this.#read(current.sessionTotals, childRunId),
      resumesOf: (childRunId) => (this.#read(current.runResumes, childRunId) ?? []).flatMap((toolUseId) => {
        const resumed = this.#read(current.resumed, toolUseId)
        return resumed ? [{ toolUseId, sameRun: resumed.sameRun }] : []
      }),
      sessionCalls: (childSessionId) => {
        const first = run(this.#read(current.sessionRuns, childSessionId)?.[0])?.toolUseId
        const latest = run(this.#read(current.sessionLatest, childSessionId))?.toolUseId
        return { ...(first === undefined ? {} : { first }), ...(latest === undefined ? {} : { latest }) }
      },
      liveCalls: () => current.liveCalls,
      pausedRuns: () => current.pausedRuns,
      callsOf: (agentType) => current.agentCalls(agentType),
      calls: () => current.callRuns.keys(),
      callCount: () => current.callRuns.size,
    }
  }

  #read<V>(collection: Logged<V>, key: string): V | undefined {
    for (let next = this.#next; next; next = next.#next) {
      const replaced = collection.replacedAt(next)
      if (replaced?.has(key)) return replaced.get(key)
    }
    return collection.get(key)
  }
}

/** One fold collection per name, in pages when the reader has a fold cache.
 *  The collections that a view reads keep what a catch-up replaces. */
function collections(pages: ProjectionPages | undefined) {
  const map = <V>(name: string): Map<string, V> => pages?.map<V>(name) ?? new Map<string, V>()
  const logged = <V>(name: string): Logged<V> => new Logged(map<V>(name))
  const set = (name: string): Set<string> => pages?.set(name) ?? new Set<string>()
  const agents = new Map<string, Set<string>>()
  return {
    runFacts: map<readonly StoredFact[]>("run-facts"),
    runs: logged<SubagentRunEntry>("runs"),
    callRuns: logged<{ readonly ids: readonly string[]; readonly firstCompletion?: string }>("call-runs"),
    sessionRuns: logged<readonly string[]>("session-runs"),
    sessionLatest: logged<string>("session-latest"),
    sessionIndex: map<number>("session-index"),
    sessionTotals: logged<SessionTotals>("session-totals"),
    children: set("children"),
    /** The children that have an open run, whose open-run facts a catch-up reads. */
    activeChildren: set("active-children"),
    unreadable: set("unreadable"),
    resumeTargets: map<ResumeCall>("resume-targets"),
    resumeAcknowledgements: map<ResumeAcknowledgement>("resume-acknowledgements"),
    resumed: logged<ResumedRun>("resumed"),
    runResumes: logged<readonly string[]>("run-resumes"),
    unresolvedResumes: map<readonly string[]>("unresolved-resumes"),
    liveCalls: set("live-calls"),
    pausedRuns: set("paused-runs"),
    agentCalls: (agentType: string): Set<string> => {
      let calls = agents.get(agentType)
      if (!calls) agents.set(agentType, calls = set(`agent-calls:${agentType}`))
      return calls
    },
  }
}

type Collections = ReturnType<typeof collections>

const appended = <T>(list: readonly T[] | undefined, value: T): readonly T[] => list ? [...list, value] : [value]

/** Folds the run facts of one parent and of every child it links into
 *  indexed collections, and then advances only over new facts. With `paged`
 *  and a fold cache on the reader, it opens the pages that the store's
 *  evidence proves current, so a reopen reads no run it is not asked about,
 *  and it saves its pages off the append path after each catch-up. The pages
 *  state only what the store holds, so every placement shares them: the state
 *  Worker that forks a chat opens the pages that the executor saved. */
export function createSubagentParentRuns(reader: AsyncEventStateReadSurface, sessionId: string, paged: boolean) {
  let pages: ProjectionPages | undefined
  let state: Collections | undefined
  let generation: RunsGeneration | undefined
  let generationView: SubagentParentRunsView | undefined
  let resumeCalls: ReturnType<typeof heldResumeCalls> | undefined
  /** The acknowledgements of `resumeCalls` that this owner has taken. */
  let acknowledgementsTaken = 0
  /** The newest fact of the parent's runs that a catch-up folded. */
  let position = 0
  /** The newest fact of the scope that a catch-up read. */
  let readFrom = 0
  // The store's head when the last catch-up read: an unmoved head holds no
  // fact this owner has not folded, so the catch-up reads nothing.
  let readThrough = -1
  const feeds = new Set<ChangeFeed>()

  // Catch-ups run one at a time, because overlapping ones would fold the same
  // facts twice.
  const queue = createReadQueue(replay)
  return {
    replay: queue.read,
    /** The view of the newest catch-up. */
    get view(): SubagentParentRunsView {
      if (!generationView) throw new Error("subagent parent runs are read before their first catch-up")
      return generationView
    },
    get position() { return position },
    /** A feed of every change after this call, until `close`. */
    watch(): RunChangeWatch {
      let feed: ChangeFeed = { toolUseIds: new Set(), runIdsByToolUseId: new Map() }
      feeds.add(feed)
      return {
        take() {
          feeds.delete(feed)
          const taken = feed
          feed = { toolUseIds: new Set(), runIdsByToolUseId: new Map() }
          feeds.add(feed)
          return taken
        },
        close() { feeds.delete(feed) },
      }
    },
    childRuns,
  }

  function held(): Collections {
    if (!state) throw new Error("subagent parent runs are read before their first catch-up")
    return state
  }

  /** Starts a new generation over `current` when the last catch-up replaced
   *  a value that a view reads, or when no generation exists yet. */
  function advanceGeneration(current: Collections): void {
    const viewed = [current.runs, current.callRuns, current.sessionRuns, current.sessionLatest, current.sessionTotals, current.resumed, current.runResumes]
    const continues = generation?.over(current) === true
    if (continues && !viewed.some((collection) => collection.changed)) return
    const next = new RunsGeneration(current)
    for (const collection of viewed) collection.seal(next)
    if (continues) generation?.supersede(next)
    generation = next
    generationView = next.view()
  }

  function childRuns(childSessionId: string, selection: ChildRunSelection | undefined): ChildSessionRuns {
    const { unreadable, sessionRuns, sessionIndex, callRuns, runs, sessionLatest } = held()
    if (unreadable.has(childSessionId)) return { runs: [], latestRunId: undefined }
    const ids = selection === undefined ? sessionRuns.get(childSessionId) ?? [] : [...new Set([...selection.runIds, ...selection.facts.flatMap((event) => {
      if (!RUN_FACT_TYPES.has(event.type)) return []
      const fact = salvageDisplayFact(event, parseSubagentRunFact)
      if (!fact) return []
      const id = fact.payload.childRunId
      // A retry takes over a script's wait. Release the unfinished attempt
      // that the previous sweep withheld, even if its own facts did not change.
      if (fact.type === "child_run.created") {
        const index = sessionIndex.get(id)
        const prior = index === undefined ? undefined : sessionRuns.get(childSessionId)?.[index - 1]
        const previous = prior && runs.get(prior)
        if (previous && (previous.status === "failed" || previous.status === "partial")) return [previous.childRunId, id]
      }
      return [id]
    })])]
    return {
      runs: ids.flatMap((id) => {
        const run = runs.get(id)
        if (run?.childSessionId !== childSessionId) return []
        const call = callRuns.get(run.toolUseId)
        const scriptAttempt = call?.firstCompletion ?? call?.ids.at(-1)
        return [{ ...run, isLaunchRun: call?.ids[0] === id, isScriptResult: scriptAttempt === id }]
      }),
      latestRunId: sessionLatest.get(childSessionId),
    }
  }

  /** A lazy page read that failed retired the pages, and a catch-up that
   *  met one stopped part way: either way the fold starts again from the
   *  facts, into pages opened again. */
  async function replay(): Promise<void> {
    try {
      await foldNewEvidence()
    } catch (error) {
      if (!(error instanceof ProjectionPageError)) throw error
      discard()
      await foldNewEvidence()
    }
  }

  function discard(): void {
    state = undefined
    pages = undefined
    resumeCalls = undefined
    acknowledgementsTaken = 0
    position = 0
    readFrom = 0
    readThrough = -1
  }

  async function open(): Promise<Collections> {
    pages = paged ? await openProjectionPages(reader, `subagent-parent-runs:${sessionId}`, PARENT_RUNS_PAGES_VERSION, PARENT_RUNS_SCOPE, "canonical") : undefined
    const manifest = pages?.manifest<ParentRunsManifest>()
    if (pages && manifest) {
      position = manifest.position
      acknowledgementsTaken = manifest.acknowledgementsTaken
      readFrom = pages.position
      readThrough = pages.readPosition
    }
    return collections(pages)
  }

  async function foldNewEvidence(): Promise<void> {
    if (pages?.failed) discard()
    state ??= await open()
    const current = state
    const upperPosition = await reader.capturePosition()
    if (upperPosition === readThrough) {
      advanceGeneration(current)
      return
    }
    const unreadable = (row: CorruptEventRowError["row"]): void => {
      const rowSessionId = row.aggregateId.slice("session:".length)
      if (rowSessionId === sessionId) warnUnreadableParentRow(row.type, row.position)
      else if (current.children.has(rowSessionId)) markUnreadable(current, rowSessionId, row.type)
    }
    // The parent's links first: they name the children to read.
    const parentFacts = await readTolerantFacts({ aggregateId: `session:${sessionId}`, types: ["session.child.linked"] }, readFrom, upperPosition, unreadable)
    const knewChildren = current.children.size > 0
    const linked = linkChildren(current, parentFacts)
    // A child linked in this range is read from its first fact, so a fold
    // from the start reads exactly the linked children's facts. A child known
    // before it can only start a new run here: no read scoped to this parent
    // finds such a restart without walking every settled child, so a
    // catch-up reads the restarts of the whole workspace after its cursor,
    // and drops the restarts of other parents' children in the same window.
    const [linkedFacts, starts] = await Promise.all([
      readTolerantFacts({ aggregateIds: [...linked].map((id) => `session:${id}`), types: SUBAGENT_RUN_FACT_TYPES }, 0, upperPosition, unreadable),
      knewChildren ? readTolerantFacts({ aggregatePrefix: "session:", types: RUN_START_TYPES }, readFrom, upperPosition, unreadable) : [],
    ])
    const restarts = starts.filter((event) => current.children.has(event.sessionId) && !linked.has(event.sessionId))
    // A run that starts in this range makes its child active before the
    // read of the active children's facts.
    const active = new Set(current.activeChildren)
    for (const event of restarts) if (event.type === "child_run.created" || event.type === "subagent.resumed") active.add(event.sessionId)
    for (const id of linked) active.delete(id)
    const openRunFacts = await readTolerantFacts({ aggregateIds: [...active].map((id) => `session:${id}`), types: OPEN_RUN_TYPES }, readFrom, upperPosition, unreadable)
    const facts = [...parentFacts, ...linkedFacts, ...restarts, ...openRunFacts].sort((left, right) => left.position - right.position)
    const events = facts.filter((event) => RUN_FACT_TYPES.has(event.type) && event.aggregateId === `session:${event.sessionId}`)
    const folded = await foldRunFacts(current, events, upperPosition)
    if (folded !== undefined) position = Math.max(position, folded)
    readFrom = upperPosition
    readThrough = upperPosition
    if (facts.length > 0) pages?.save(readFrom, readThrough, { position, acknowledgementsTaken } satisfies ParentRunsManifest)
    advanceGeneration(current)
  }

  /** Takes the Resume acknowledgements through `upperPosition` that this
   *  owner has not taken. The held fold can read past this catch-up's
   *  ceiling, and a later acknowledgement waits for the catch-up that reads
   *  the run facts before it: an acknowledgement that names no run resolves from the
   *  publications of its whole call interval. */
  async function takeResumeAcknowledgements(current: Collections, upperPosition: number): Promise<Set<string>> {
    const affected = new Set<string>()
    // Resume names a linked child. Sessions without children need no tool scan.
    if (current.children.size === 0) return affected
    resumeCalls ??= heldResumeCalls(reader, sessionId)
    const resumes = await resumeCalls.replay()
    for (;;) {
      const taken = resumeAcknowledgementAt(resumes, acknowledgementsTaken)
      if (!taken || taken.acknowledgement.position > upperPosition) break
      acknowledgementsTaken += 1
      const { call: target, acknowledgement } = taken
      const { toolUseId } = acknowledgement
      current.resumeTargets.set(toolUseId, target)
      current.resumeAcknowledgements.set(toolUseId, acknowledgement)
      const unresolved = current.unresolvedResumes.get(target.childSessionId)
      if (!unresolved?.includes(toolUseId)) current.unresolvedResumes.set(target.childSessionId, appended(unresolved, toolUseId))
      affected.add(toolUseId)
    }
    return affected
  }

  /** Folds run facts of the parent's linked children, in position
   *  order, with the Resume acknowledgements through `upperPosition`, and
   *  returns the newest fact it kept. */
  async function foldRunFacts(current: Collections, events: readonly StoredFact[], upperPosition: number): Promise<number | undefined> {
    const { runFacts, runs, resumeTargets, resumeAcknowledgements, resumed, runResumes, unresolvedResumes } = current
    const affectedResumeToolUseIds = await takeResumeAcknowledgements(current, upperPosition)
    if (events.length === 0 && affectedResumeToolUseIds.size === 0) return undefined
    const changedChildRunIds = new Set<string>()
    let newest: number | undefined
    const changedRunIdsByToolUseId = new Map<string, Set<string>>()
    const runChanged = (toolUseId: string | undefined, childRunId: string): void => {
      if (toolUseId === undefined || !current.callRuns.get(toolUseId)?.ids.includes(childRunId)) return
      const changed = changedRunIdsByToolUseId.get(toolUseId)
      if (changed) changed.add(childRunId)
      else changedRunIdsByToolUseId.set(toolUseId, new Set([childRunId]))
    }
    for (const event of events) {
      const fact = salvageDisplayFact(event, parseSubagentRunFact)
      if (!fact) {
        markUnreadable(current, event.sessionId, event.type)
        continue
      }
      if (fact.type === "child_run.created" && fact.payload.childSessionId !== event.sessionId) continue
      const childRunId = fact.payload.childRunId
      const runEvents = runFacts.get(childRunId)
      if (fact.type !== "child_run.created" && !runEvents) continue
      runFacts.set(childRunId, appended(runEvents, event))
      changedChildRunIds.add(childRunId)
      newest = event.position
    }

    /** The newest run of each affected call before this fold changed it. */
    const latestBefore = new Map<string, SubagentRunEntry | undefined>()
    const affect = (toolUseId: string | undefined): void => {
      if (toolUseId !== undefined && !latestBefore.has(toolUseId)) latestBefore.set(toolUseId, latestOf(current, toolUseId))
    }
    /** The first run of each child session whose session totals this catch-up changes. */
    const totalsFrom = new Map<string, number>()
    for (const childRunId of changedChildRunIds) {
      // SAFETY: every changed run has the facts this fold just listed.
      const runEvents = runFacts.get(childRunId)!
      const previous = runs.get(childRunId)
      const run = loadRun(current, runEvents)
      // A linked child can hold a run that another parent created and an
      // adoption moved here: its loaded run names the owning parent.
      if (run?.parentSessionId !== sessionId) continue
      affect(previous?.toolUseId)
      affect(run.toolUseId)
      runs.set(childRunId, run)
      if (run.status === "paused") current.pausedRuns.add(childRunId)
      else current.pausedRuns.delete(childRunId)
      const index = listSessionRun(current, run.childSessionId, run)
      trackActive(current, run.childSessionId, run)
      totalsFrom.set(run.childSessionId, Math.min(totalsFrom.get(run.childSessionId) ?? index, index))
      for (const pending of unresolvedResumes.get(run.childSessionId) ?? []) affectedResumeToolUseIds.add(pending)
      listCallRun(current, run)
      current.agentCalls(run.agentType).add(run.toolUseId)
      runChanged(previous?.toolUseId, childRunId)
      runChanged(run.toolUseId, childRunId)
    }
    for (const [childSessionId, from] of totalsFrom) advanceSessionTotals(current, childSessionId, from, runChanged)

    const changedResumeToolUseIds = new Set<string>()
    for (const toolUseId of affectedResumeToolUseIds) {
      const target = resumeTargets.get(toolUseId)
      const acknowledgement = resumeAcknowledgements.get(toolUseId)
      if (!target || !acknowledgement) continue
      const selected = resolveResumeRun(current, target, acknowledgement)
      // The complete publication interval is now loaded. An acknowledgement that
      // names no run and stays ambiguous stays unmapped; later publications cannot change that interval.
      if (selected || !acknowledgement.childRunId) {
        const unresolved = unresolvedResumes.get(target.childSessionId)
        if (unresolved?.includes(toolUseId)) unresolvedResumes.set(target.childSessionId, unresolved.filter((id) => id !== toolUseId))
      }
      const previous = resumed.get(toolUseId)
      if (!selected || previous?.childRunId === selected.childRunId) continue
      const created = runFacts.get(selected.childRunId)?.[0]
      if (!created) continue
      resumed.set(toolUseId, { childRunId: selected.childRunId, sameRun: created.position < target.position })
      runChanged(selected.toolUseId, selected.childRunId)
      if (previous) {
        runResumes.set(previous.childRunId, (runResumes.get(previous.childRunId) ?? []).filter((id) => id !== toolUseId))
        runChanged(runs.get(previous.childRunId)?.toolUseId, previous.childRunId)
      }
      const resumes = runResumes.get(selected.childRunId)
      if (!resumes?.includes(toolUseId)) runResumes.set(selected.childRunId, appended(resumes, toolUseId))
      affect(selected.toolUseId)
      changedResumeToolUseIds.add(selected.toolUseId)
    }
    const changedToolUseIds = new Set<string>()
    for (const [toolUseId, before] of latestBefore) {
      const latest = latestOf(current, toolUseId)
      if (latest?.status === "created" || latest?.status === "paused") current.liveCalls.add(toolUseId)
      else current.liveCalls.delete(toolUseId)
      if (before !== latest || changedResumeToolUseIds.has(toolUseId)) changedToolUseIds.add(toolUseId)
    }
    if (changedToolUseIds.size > 0 || changedRunIdsByToolUseId.size > 0) publish(changedToolUseIds, changedRunIdsByToolUseId)
    return newest
  }

  function publish(toolUseIds: ReadonlySet<string>, runIdsByToolUseId: ReadonlyMap<string, ReadonlySet<string>>): void {
    for (const feed of feeds) {
      for (const toolUseId of toolUseIds) feed.toolUseIds.add(toolUseId)
      for (const [toolUseId, ids] of runIdsByToolUseId) {
        const merged = feed.runIdsByToolUseId.get(toolUseId)
        if (merged) for (const id of ids) merged.add(id)
        else feed.runIdsByToolUseId.set(toolUseId, new Set(ids))
      }
    }
  }

  /** Adds the children that the links among `parentFacts` name, and returns
   *  those that were not known. A parent row this release cannot read loses
   *  only what it names: a link that cannot be read leaves its child's call
   *  open, as an unreadable child run does, and the parent's other children
   *  still settle. A publication commits the link in the batch of the
   *  child's first run, so every link of a read joins before its runs fold. */
  function linkChildren(current: Collections, parentFacts: readonly StoredFact[]): Set<string> {
    const linked = new Set<string>()
    for (const event of parentFacts) {
      if (event.type !== "session.child.linked") continue
      const fact = decodeSessionMetadataFactForReplay({ type: event.type, version: event.version, actor: event.actor, payload: event.payload })
      if (fact?.type !== "session.child.linked") warnUnreadableParentRow(event.type, event.position)
      else if (!current.children.has(fact.payload.childSessionId)) {
        current.children.add(fact.payload.childSessionId)
        linked.add(fact.payload.childSessionId)
      }
    }
    return linked
  }

  /** The facts of `query` after `afterPosition` through `upperPosition`.
   *  Each row that cannot be decoded goes to `unreadable` and counts as read,
   *  so a later catch-up never meets it again. */
  async function readTolerantFacts(query: FactQuery, afterPosition: number, upperPosition: number, unreadable: (row: CorruptEventRowError["row"]) => void): Promise<StoredFact[]> {
    const facts: StoredFact[] = []
    if (query.aggregateIds?.length === 0) return facts
    let after = afterPosition
    for (;;) {
      const page = await reader.readPage(query, upperPosition, after, true, "deferred")
      for (const fact of page.facts) {
        if (fact instanceof CorruptEventRowError) unreadable(fact.row)
        else facts.push(fact)
      }
      if (page.continuationPosition === null) return facts
      after = page.continuationPosition
    }
  }

  /** Keeps `childSessionId` among the active children while one of its runs
   *  is open, after its run `changed` changed. A session works in one run at
   *  a time, and a new run begins only after the one before it settled, so
   *  the open run is the changed one or the session's newest. */
  function trackActive(current: Collections, childSessionId: string, changed: SubagentRunEntry): void {
    const latest = current.runs.get(current.sessionLatest.get(childSessionId) ?? "")
    if (isOpen(changed) || (latest !== undefined && isOpen(latest))) current.activeChildren.add(childSessionId)
    else current.activeChildren.delete(childSessionId)
  }

  /** Reports a row of the parent that this release cannot read. The cursor
   *  passes the row, so each row reports once. */
  function warnUnreadableParentRow(type: string, rowPosition: number): void {
    log.warn("parent subagent row is unreadable; what it names is not delivered", { parentSessionId: sessionId, type, position: rowPosition })
  }

  /** One run's entry from its facts. A run whose facts this release cannot
   *  fold is left out of the cards, and its child is unreadable. */
  function loadRun(current: Collections, runEvents: readonly StoredFact[]): SubagentRunEntry | undefined {
    try {
      return loadSubagentRunsFromEvents(runEvents)[0]
    } catch {
      const childSessionId = runEvents[0]?.sessionId
      if (childSessionId !== undefined) markUnreadable(current, childSessionId, "fold")
      return undefined
    }
  }

  /** Marks a child whose run history this release cannot read in full. The
   *  completion sweep reads none of its runs, because the run it cannot read
   *  can be the child's newest: the child's call stays open, as it would
   *  before the child finished. The cards keep the runs they can read. */
  function markUnreadable(current: Collections, childSessionId: string, cause: string): void {
    if (current.unreadable.has(childSessionId)) return
    current.unreadable.add(childSessionId)
    log.warn("subagent run history is unreadable; its completion is not delivered", { parentSessionId: sessionId, childSessionId, cause })
  }
}

function latestOf(current: Collections, toolUseId: string): SubagentRunEntry | undefined {
  const latest = current.callRuns.get(toolUseId)?.ids.at(-1)
  return latest === undefined ? undefined : current.runs.get(latest)
}

/** Lists `run` among the runs of its child session, and returns its place
 *  there. A new run is the session's newest unless its creation time is
 *  earlier than the newest run's, as the session's own run fold decides. */
function listSessionRun(current: Collections, childSessionId: string, run: SubagentRunEntry): number {
  const { sessionRuns, sessionIndex, sessionLatest, runs } = current
  const childRunId = run.childRunId
  const listed = sessionIndex.get(childRunId)
  if (listed !== undefined) return listed
  const ids = appended(sessionRuns.get(childSessionId), childRunId)
  sessionRuns.set(childSessionId, ids)
  sessionIndex.set(childRunId, ids.length - 1)
  const latest = runs.get(sessionLatest.get(childSessionId) ?? "")
  if (!latest || firstTimestamp(run) >= firstTimestamp(latest)) sessionLatest.set(childSessionId, childRunId)
  return ids.length - 1
}

/** The first completion ends the assignment a script can take. Later
 *  assignments still join the same call for its history and notices. */
function listCallRun(current: Collections, { toolUseId, childRunId, status }: SubagentRunEntry): void {
  const call = current.callRuns.get(toolUseId)
  const ids = call?.ids.includes(childRunId) ? call.ids : appended(call?.ids, childRunId)
  const firstCompletion = call?.firstCompletion ?? (status === "completed" ? childRunId : undefined)
  if (!call || ids !== call.ids || firstCompletion !== call.firstCompletion) {
    current.callRuns.set(toolUseId, { ids, ...(firstCompletion ? { firstCompletion } : {}) })
  }
}

/** A run's session totals change with its own figures and with those of
 *  every earlier run of its session, so a change folds forward from the
 *  first changed run, which is almost always the session's newest. */
function advanceSessionTotals(current: Collections, childSessionId: string, from: number, runChanged: (toolUseId: string | undefined, childRunId: string) => void): void {
  const { sessionRuns, sessionTotals, runs } = current
  const ids = sessionRuns.get(childSessionId) ?? []
  // SAFETY: a session lists a run only after `runs` holds it, and every listed run before `from` has totals.
  let through = from > 0 ? sessionTotals.get(ids[from - 1]!)! : undefined
  for (const childRunId of ids.slice(from)) {
    // SAFETY: a session lists a run only after `runs` holds it.
    const run = runs.get(childRunId)!
    const totals: SessionTotals = {
      toolCount: (through?.toolCount ?? 0) + (run.toolUses ?? 0),
      tokens: run.totalTokens === undefined ? through?.tokens : (through?.tokens ?? 0) + run.totalTokens,
      duration: (through?.duration ?? 0) + (run.durationMs ?? 0),
    }
    const held = sessionTotals.get(childRunId)
    if (held?.toolCount !== totals.toolCount || held.tokens !== totals.tokens || held.duration !== totals.duration) {
      sessionTotals.set(childRunId, totals)
      runChanged(run.toolUseId, childRunId)
    }
    through = totals
  }
}

/** Resolves a Resume only from its explicit ACK identity or one unique
 * publication within the call. Another operator can publish before a delayed ACK. */
function resolveResumeRun(current: Collections, call: ResumeCall, acknowledgement: ResumeAcknowledgement): SubagentRunEntry | undefined {
  const { runs, sessionRuns, runFacts } = current
  if (acknowledgement.childRunId) {
    const run = runs.get(acknowledgement.childRunId)
    return run?.childSessionId === call.childSessionId ? run : undefined
  }
  let publication: SubagentRunEntry | undefined
  for (const childRunId of sessionRuns.get(call.childSessionId) ?? []) {
    for (const event of runFacts.get(childRunId) ?? []) {
      if ((event.type === "child_run.created" || event.type === "subagent.resumed") && event.position > call.position && event.position < acknowledgement.position) {
        if (publication) return undefined
        publication = runs.get(childRunId)
      }
    }
  }
  return publication
}

function salvageDisplayFact<T>(event: StoredFact, parse: (value: unknown) => T): T | undefined {
  try {
    return parseProjectionFact(event, parse)
  } catch {
    return undefined
  }
}
