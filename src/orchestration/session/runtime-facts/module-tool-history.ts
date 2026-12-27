import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { createOrderedLane } from "../../../infra/async/ordered-lane.js"
import { isAgentInFlight } from "../../../infra/substrate/events/output-blocks.js"
import { parseSessionLink } from "../../../protocol/client/session/session-links.js"
import { installedModules, type FirstPartyModule } from "../../module-contract/module-catalog.js"
import type { ModuleSessionHistory, SessionToolHistoryReader, SessionToolHistorySnapshot, SessionToolSummaryReader, SessionToolSummarySnapshot, ToolHistoryLinks, ToolHistorySummaries, ToolHistorySummary } from "../../module-contract/module-seams.js"
import { createCopiedCardReader } from "./copied-tool-cards.js"

interface PendingHistoryUpdate {
  position: number
  readonly changes: Map<string, ToolHistorySummary | undefined>
}
interface OwnedSummary {
  readonly owner: number
  readonly summary: ToolHistorySummary
}
/** A published summary, the owner that published it, and its place in
 *  publication order. */
interface Held extends OwnedSummary {
  readonly order: number
}
type Measure = SessionToolSummarySnapshot["measure"]
type SessionCalls = NonNullable<SessionToolSummarySnapshot["sessionCalls"]>
/** Each owner's summaries, and its answer of a child session's calls where it has one, by catalog index. */
type OwnerSummaries = ReadonlyMap<number, { readonly summaries: ReadonlyMap<string, ToolHistorySummary>; readonly sessionCalls?: SessionCalls }>
const SESSION_LINK = "flywheel://session/"

/** What an id held before a change: the summary that the merge published,
 *  or the one that its owner's summaries answered. */
const FROM_OWNER = Symbol("from owner")
type Before = Held | undefined | typeof FROM_OWNER

/** The summaries as one replay published them. The merge holds the
 *  summaries that changed since each owner's first replay; every other id
 *  reads from the summaries of its owner, as the revision saw them, so an
 *  owner can make its summaries on request. A replay that changes
 *  summaries supersedes the revision and records only what each changed id
 *  held before, so a change costs work bounded by its ids, and a superseded
 *  revision still reads its own values: an id that a later revision changed
 *  answers from the first record after it, and every other id from the live
 *  map or its owner. An owner that changes its summaries in place answers
 *  an id that the merge never held with its current summary. Enumeration
 *  lists each owner's ids in that owner's order, in catalog order. */
class SummaryRevision implements ToolHistorySummaries {
  readonly #live: ReadonlyMap<string, Held>
  readonly #measures: ReadonlyMap<number, Measure>
  readonly #owners: OwnerSummaries
  readonly inFlight: ReadonlyMap<string, ToolHistorySummary>
  #superseded: { readonly next: SummaryRevision; readonly before: ReadonlyMap<string, Before> } | undefined

  constructor(live: ReadonlyMap<string, Held>, measures: ReadonlyMap<number, Measure>, owners: OwnerSummaries, inFlight: ReadonlyMap<string, ToolHistorySummary>) {
    this.#live = live
    this.#measures = measures
    this.#owners = owners
    this.inFlight = inFlight
  }

  supersede(next: SummaryRevision, before: ReadonlyMap<string, Before>): void {
    this.#superseded = { next, before }
  }

  held(id: string): Held | undefined {
    for (let step = this.#superseded; step; step = step.next.#superseded) {
      if (!step.before.has(id)) continue
      const before = step.before.get(id)
      return before === FROM_OWNER ? this.#fromOwner(id) : before
    }
    return this.#live.get(id) ?? this.#fromOwner(id)
  }

  #fromOwner(id: string): Held | undefined {
    for (const [owner, { summaries }] of this.#owners) {
      const summary = summaries.get(id)
      if (summary) return { owner, summary, order: -1 }
    }
    return undefined
  }

  readonly linking = (linkUri: string): ToolHistoryLinks => {
    let first: ToolHistorySummary | undefined
    let latest: ToolHistorySummary | undefined
    for (const [owner, { summaries, sessionCalls }] of this.#owners) {
      if (sessionCalls && linkUri.startsWith(SESSION_LINK)) {
        const calls = sessionCalls(linkUri.slice(SESSION_LINK.length))
        const linked = (id: string | undefined) => {
          const held = id === undefined ? undefined : this.held(id)
          return held?.owner === owner && held.summary.linkUri === linkUri ? held.summary : undefined
        }
        first ??= linked(calls.first)
        latest = linked(calls.latest) ?? latest
        continue
      }
      for (const id of summaries.keys()) {
        const held = this.held(id)
        if (held?.owner !== owner || held.summary.linkUri !== linkUri) continue
        first ??= held.summary
        latest = held.summary
      }
    }
    return { ...(first ? { first } : {}), ...(latest ? { latest } : {}) }
  }

  /** Each summary is measured by the owner that published it in this
   *  revision. An owner's measurement keys what it measured by the summary
   *  it published, so it serves a superseded revision's summaries too. */
  readonly measure: Measure = async (summary, live) => {
    const owner = this.held(summary.toolUseId)?.owner
    const ownerMeasure = owner === undefined ? undefined : this.#measures.get(owner)
    return ownerMeasure ? ownerMeasure(summary, live) : summary
  }

  get(id: string): ToolHistorySummary | undefined {
    return this.held(id)?.summary
  }

  has(id: string): boolean {
    return this.held(id) !== undefined
  }

  get size(): number {
    let size = 0
    for (const _ of this.entries()) size += 1
    return size
  }

  *entries(): MapIterator<[string, ToolHistorySummary]> {
    for (const [owner, { summaries }] of this.#owners) {
      for (const id of summaries.keys()) {
        const held = this.held(id)
        if (held?.owner === owner) yield [id, held.summary]
      }
    }
  }

  *keys(): MapIterator<string> {
    for (const [id] of this.entries()) yield id
  }

  *values(): MapIterator<ToolHistorySummary> {
    for (const [, summary] of this.entries()) yield summary
  }

  [Symbol.iterator](): MapIterator<[string, ToolHistorySummary]> {
    return this.entries()
  }

  forEach(callback: (value: ToolHistorySummary, key: string, map: ReadonlyMap<string, ToolHistorySummary>) => void, thisArg?: unknown): void {
    for (const [id, summary] of this.entries()) callback.call(thisArg, summary, id, this)
  }
}

/** Merge installed owners' retained histories. A replay publishes all owners'
 * deltas together after validating exclusive ownership. Failed replays retain
 * admitted deltas because a source may consume its changed ids on the next read.
 * Stable reads visit owners only; advancing reads visit only changed tool ids,
 * the first replay of an owner included: an owner names in its changed ids
 * every summary it does not make on request, and every in-flight one.
 * Each snapshot keeps the summaries and owners of its own revision
 * (`SummaryRevision`), so a caller that reads one snapshot across awaits
 * never sees a later replay's change of a summary it published; a replay
 * that changes no summary answers the revision it holds.
 * Disposing it disposes every owner's reader. */
export function createModuleToolHistoryReader(readers: readonly SessionToolSummaryReader[]): SessionToolHistoryReader {
  const positions = new Map<number, number>()
  // The latest snapshot of each owner, whose measurement states its runs.
  const measures = new Map<number, Measure>()
  const owners = new Map<number, { readonly summaries: ReadonlyMap<string, ToolHistorySummary>; readonly sessionCalls?: SessionCalls }>()
  const live = new Map<string, Held>()
  let published = 0
  let revision = new SummaryRevision(live, measures, new Map(owners), new Map())
  const pending = new Map<number, PendingHistoryUpdate>()
  let position = 0
  // Each replay reports the changes since the replay before it, so every call
  // runs its own replay in order and no caller joins another caller's replay.
  const replays = createOrderedLane()
  const replay = async (): Promise<SessionToolHistorySnapshot> => {
    const summaries = new Map(owners)
    const heads = new Map<AsyncEventStateReadSurface, Promise<number>>()
    function capture(reader: AsyncEventStateReadSurface) {
      const held = heads.get(reader)
      if (held) return held
      const head = reader.capturePosition()
      heads.set(reader, head)
      return head
    }
    for (const [index, source] of readers.entries()) {
      const snapshot = await source.replay(capture)
      measures.set(index, snapshot.measure)
      const previous = owners.get(index)
      summaries.set(index, previous?.summaries === snapshot.summaries ? previous : { summaries: snapshot.summaries, ...(snapshot.sessionCalls ? { sessionCalls: snapshot.sessionCalls } : {}) })
      const admitted = pending.get(index)
      const known = admitted?.position ?? positions.get(index)
      if (known === snapshot.position) continue
      if (known !== undefined && snapshot.position < known) throw new Error("Module history position moved backwards")
      const update = admitted ?? { position: snapshot.position, changes: new Map<string, ToolHistorySummary | undefined>() }
      for (const id of snapshot.changedToolUseIds) update.changes.set(id, snapshot.summaries.get(id))
      update.position = snapshot.position
      pending.set(index, update)
    }
    const changedToolUseIds = new Set<string>()
    const changes = new Map<string, OwnedSummary | undefined>()
    // Resolve removals before claims so ownership transfers are independent of
    // catalog order. No published map or cursor changes until all claims agree.
    for (const [index, update] of pending) {
      for (const id of update.changes.keys()) {
        changedToolUseIds.add(id)
        if (live.get(id)?.owner === index) changes.set(id, undefined)
      }
    }
    for (const [index, update] of pending) {
      for (const [id, summary] of update.changes) {
        if (summary === undefined) continue
        const owner = changes.has(id) ? changes.get(id)?.owner : live.get(id)?.owner
        if (owner !== undefined) throw new Error(`More than one module owns tool history ${id}`)
        changes.set(id, { owner: index, summary })
      }
    }
    for (const [index, update] of pending) {
      for (const [id, summary] of update.changes) if (summary === undefined && !changes.has(id) && !live.has(id)) changes.set(id, undefined)
      position += update.position - (positions.get(index) ?? 0)
      positions.set(index, update.position)
    }
    pending.clear()
    // A revision reads the summaries it does not hold from the owners as it
    // saw them, so an owner's new summaries publish a new revision.
    let ownersMoved = false
    for (const [index, ownerSummaries] of summaries) {
      if (owners.get(index) !== ownerSummaries) ownersMoved = true
      owners.set(index, ownerSummaries)
    }
    if (changes.size > 0 || ownersMoved) {
      const before = new Map<string, Before>()
      const inFlight = new Map(revision.inFlight)
      for (const [id, value] of changes) {
        const held = live.get(id)
        before.set(id, held ?? FROM_OWNER)
        if (value) live.set(id, { ...value, order: held?.order ?? published++ })
        else live.delete(id)
        if (value && isAgentInFlight(value.summary.status)) inFlight.set(id, value.summary)
        else inFlight.delete(id)
      }
      const next = new SummaryRevision(live, measures, new Map(owners), inFlight)
      revision.supersede(next, before)
      revision = next
    }
    return { position, summaries: revision, changedToolUseIds, measure: revision.measure, inFlight: revision.inFlight }
  }
  return {
    replay: () => replays.run(replay),
    dispose: () => { for (const reader of readers) reader.dispose?.() },
  }
}

/** The active time that the settled card of `run` states. The newest call that links a subagent states the time of the
 *  subagent's whole session, which `recordedMs` reads. An earlier call, a workflow, and a copied card state the time of
 *  the run itself. Undefined when no time is known. */
export async function settledCardDuration(run: ToolHistorySummary, summaries: ToolHistorySummaries, recordedMs: (childSessionId: string) => Promise<number>): Promise<number | undefined> {
  const { linkUri, copied, duration } = run
  const childSessionId = copied ? undefined : parseSessionLink(linkUri)?.sessionId
  if (linkUri === undefined || childSessionId === undefined || summaries.linking(linkUri).latest !== run) return duration
  return await recordedMs(childSessionId) || duration
}

/** One tool summary reader over the cards that the session copied and every installed module's session history. */
export function createSessionToolSummaryReader(reader: Parameters<NonNullable<ModuleSessionHistory["createToolSummaryReader"]>>[0], sessionId: string, modules: readonly FirstPartyModule[] = installedModules()): SessionToolHistoryReader {
  const readers = modules.flatMap((module) => module.sessionHistory?.createToolSummaryReader?.(reader, sessionId) ?? [])
  return createModuleToolHistoryReader([createCopiedCardReader(reader, sessionId), ...readers])
}
