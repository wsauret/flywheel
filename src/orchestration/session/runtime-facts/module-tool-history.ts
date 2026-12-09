import { createOrderedLane } from "../../../infra/async/ordered-lane.js"
import { installedModules, type FirstPartyModule } from "../../module-contract/module-catalog.js"
import type { ModuleSessionHistory, SessionToolSummaryReader, SessionToolSummarySnapshot, ToolHistorySummary } from "../../module-contract/module-seams.js"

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

/** The summaries as one replay published them. The newest revision reads the
 *  live map. A replay that changes summaries supersedes it and records only
 *  what each changed id held before, so a change costs work bounded by its
 *  ids, and a superseded revision still reads its own values: an id that a
 *  later revision changed answers from the first record after it, and every
 *  other id from the live map. A superseded revision builds its whole map
 *  only when a caller iterates it, once, in publication order. */
class SummaryRevision implements ReadonlyMap<string, ToolHistorySummary> {
  readonly #live: ReadonlyMap<string, Held>
  readonly #measures: ReadonlyMap<number, Measure>
  #superseded: { readonly next: SummaryRevision; readonly before: ReadonlyMap<string, Held | undefined> } | undefined
  #frozen: ReadonlyMap<string, ToolHistorySummary> | undefined

  constructor(live: ReadonlyMap<string, Held>, measures: ReadonlyMap<number, Measure>) {
    this.#live = live
    this.#measures = measures
  }

  supersede(next: SummaryRevision, before: ReadonlyMap<string, Held | undefined>): void {
    this.#superseded = { next, before }
  }

  held(id: string): Held | undefined {
    for (let step = this.#superseded; step; step = step.next.#superseded) {
      if (step.before.has(id)) return step.before.get(id)
    }
    return this.#live.get(id)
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
    return this.#superseded ? this.#frozenMap().size : this.#live.size
  }

  *entries(): MapIterator<[string, ToolHistorySummary]> {
    if (this.#superseded) yield* this.#frozenMap().entries()
    else for (const [id, held] of this.#live) yield [id, held.summary]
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

  #frozenMap(): ReadonlyMap<string, ToolHistorySummary> {
    if (this.#frozen) return this.#frozen
    const decided = new Map<string, Held | undefined>()
    for (let step = this.#superseded; step; step = step.next.#superseded) {
      for (const [id, held] of step.before) if (!decided.has(id)) decided.set(id, held)
    }
    for (const [id, held] of this.#live) if (!decided.has(id)) decided.set(id, held)
    const kept = [...decided].flatMap(([id, held]) => held ? [[id, held] as const] : []).sort(([, left], [, right]) => left.order - right.order)
    this.#frozen = new Map(kept.map(([id, held]) => [id, held.summary]))
    return this.#frozen
  }
}

/** Merge installed owners' retained histories. A replay publishes all owners'
 * deltas together after validating exclusive ownership. Failed replays retain
 * admitted deltas because a source may consume its changed ids on the next read.
 * Stable reads visit owners only; advancing reads visit only changed tool ids.
 * Each snapshot keeps the summaries and owners of its own revision
 * (`SummaryRevision`), so a caller that reads one snapshot across awaits
 * never sees a later replay's state; a replay that changes no summary
 * answers the revision it holds.
 * Disposing it disposes every owner's reader. */
export function createModuleToolHistoryReader(readers: readonly SessionToolSummaryReader[]): Required<SessionToolSummaryReader> {
  const positions = new Map<number, number>()
  // The latest snapshot of each owner, whose measurement states its runs.
  const measures = new Map<number, Measure>()
  const live = new Map<string, Held>()
  let published = 0
  let revision = new SummaryRevision(live, measures)
  const pending = new Map<number, PendingHistoryUpdate>()
  let position = 0
  // Each replay reports the changes since the replay before it, so every call
  // runs its own replay in order and no caller joins another caller's replay.
  const replays = createOrderedLane()
  const replay = async (): Promise<SessionToolSummarySnapshot> => {
    for (const [index, source] of readers.entries()) {
      const snapshot = await source.replay()
      measures.set(index, snapshot.measure)
      const admitted = pending.get(index)
      const previous = admitted?.position ?? positions.get(index)
      if (previous === snapshot.position) continue
      if (previous !== undefined && snapshot.position < previous) throw new Error("Module history position moved backwards")
      const update = admitted ?? { position: snapshot.position, changes: new Map<string, ToolHistorySummary | undefined>() }
      const ids = previous === undefined ? snapshot.summaries.keys() : snapshot.changedToolUseIds
      for (const id of ids) update.changes.set(id, snapshot.summaries.get(id))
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
    if (changes.size > 0) {
      const before = new Map<string, Held | undefined>()
      for (const [id, value] of changes) {
        const held = live.get(id)
        before.set(id, held)
        if (value) live.set(id, { ...value, order: held?.order ?? published++ })
        else live.delete(id)
      }
      const next = new SummaryRevision(live, measures)
      revision.supersede(next, before)
      revision = next
    }
    for (const [index, update] of pending) {
      position += update.position - (positions.get(index) ?? 0)
      positions.set(index, update.position)
    }
    pending.clear()
    return { position, summaries: revision, changedToolUseIds, measure: revision.measure }
  }
  return {
    replay: () => replays.run(replay),
    dispose: () => { for (const reader of readers) reader.dispose?.() },
  }
}

/** One tool summary reader over every installed module's session history. */
export function createSessionToolSummaryReader(reader: Parameters<NonNullable<ModuleSessionHistory["createToolSummaryReader"]>>[0], sessionId: string, modules: readonly FirstPartyModule[] = installedModules()): Required<SessionToolSummaryReader> {
  const readers = modules.flatMap((module) => module.sessionHistory?.createToolSummaryReader?.(reader, sessionId) ?? [])
  return createModuleToolHistoryReader(readers)
}
