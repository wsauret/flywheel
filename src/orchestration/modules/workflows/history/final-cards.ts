import { Log } from "../../../../infra/diagnostics/log.js"
import { durationMs } from "../../../../infra/diagnostics/operation-log.js"
import { runToCompletion } from "../../../../infra/process/task-scheduling.js"
import { foldCacheSlot } from "../../../../infra/substrate/projection/projection-fold-cache.js"
import type { AsyncEventStateReadSurface, FoldAnchor, FoldEvidence } from "../../../../infra/substrate/store/event-store-types.js"
import type { StoppedBy } from "../../../../protocol/runtime/app-service-types.js"
import type { ToolHistorySummary } from "../../../module-contract/module-seams.js"
import { readWorkflowTotalsAggregates } from "../../../workflow-host/member-totals.js"
import type { AggregateWatch } from "./aggregate-watch.js"

const log = Log.create({ service: "workflow-final-cards" })

/** The format version of a stored entry, which binds it in place of the code
 *  identity so that an entry survives a new build. Bump it in the same
 *  change as anything that changes a final card: what `FinalCardState` or
 *  `ToolHistorySummary` holds, how the card or its totals are computed
 *  (this module, `tool-summary.ts`, and the member totals and measures it
 *  reads), or which aggregates `readWorkflowTotalsAggregates` names. An
 *  entry of another version is a miss, and the next save replaces it. */
const FINAL_CARD_FORMAT = 3

/** What the entry of a final card holds: the card as the full computation
 *  states it, and the Cancel of its launching call that it was built under. */
interface FinalCardState {
  readonly summary: ToolHistorySummary
  readonly stop: StoppedBy | null
}

/** An entry built in this process, with what proves it current: every
 *  aggregate that the card read, and the store's evidence for them at the
 *  position that the build started from. */
interface Built {
  readonly state: FinalCardState
  readonly scope: readonly string[]
  readonly position: number
  readonly anchor: FoldAnchor | null
  readonly generation: number
}

/** The card of a final child that `createFinalCards().card` found: proven
 *  current, or none, which a build records. */
type FinalCardLookup =
  | { readonly kind: "proven"; readonly summary: ToolHistorySummary }
  | { readonly kind: "none" }

/** The derived entries of one parent's final workflow cards (completed or
 *  canceled, so no turn changes them again). An entry is the card that the
 *  full computation states, used only while the store proves it current:
 *  no fact of any aggregate that the card read (the workflow's, and each
 *  member's and descendant's session) landed after the position its build
 *  started from, no fact of them was rewritten, the entry's format version
 *  is this process's, and the launching call's Cancel is the one the entry
 *  was built under. Anything else is a miss, and the card is computed again.
 *
 *  An entry is kept in this process and, where the reader has a projection
 *  fold cache, in it, so a cold start proves each entry with one evidence
 *  read instead of computing the card. A proven entry watches its
 *  aggregates through `watch`, whose one read per pass routes each new fact
 *  to the cards it moves, so a proven entry costs no read of its own. */
export function createFinalCards(reader: AsyncEventStateReadSurface, watch: AggregateWatch) {
  const accepted = new Map<string, FinalCardState>()
  const pending = new Map<string, Built>()
  // Children whose stored entry was looked up: a store holds one entry per
  // child, so a miss is not looked up again.
  const looked = new Set<string>()

  function accept(childId: string, state: FinalCardState, scope: readonly string[]): FinalCardLookup {
    accepted.set(childId, state)
    watch.watch(childId, scope)
    return { kind: "proven", summary: state.summary }
  }

  async function evidenceOf(scope: readonly string[], at: number): Promise<FoldEvidence | undefined> {
    return (await reader.readPage({ aggregateIds: scope }, at, at, false, "deferred", { anchorAt: at })).foldEvidence
  }

  return {
    /** Drops the held entry of `childId`, which a fact of its aggregates moved. */
    moved(childId: string): void {
      accepted.delete(childId)
    },

    /** The card of the final child `childId` from an entry proven current
     *  at `head` under the launching call's Cancel `stop`. A held entry
     *  costs nothing; an entry built since the last pass costs one
     *  evidence read; a stored entry is looked up once per child. */
    async card(childId: string, stop: StoppedBy | undefined, head: number): Promise<FinalCardLookup> {
      const stopped = stop ?? null
      const held = accepted.get(childId)
      if (held?.stop === stopped) return { kind: "proven", summary: held.summary }
      if (held) {
        accepted.delete(childId)
        watch.forget(childId)
      }
      const built = pending.get(childId)
      if (built) {
        pending.delete(childId)
        // A build that ran during this pass may have started after its head.
        const evidence = await evidenceOf(built.scope, Math.max(head, built.position))
        const current = evidence !== undefined && evidence.generation === built.generation && sameAnchor(evidence.anchor, built.anchor)
        return current && built.state.stop === stopped ? accept(childId, built.state, built.scope) : { kind: "none" }
      }
      if (looked.has(childId)) return { kind: "none" }
      looked.add(childId)
      const scope = await readWorkflowTotalsAggregates(reader, childId)
      const slot = cardSlot(reader, childId, scope)
      const fold = slot?.load()
      if (slot === undefined || fold === undefined) return { kind: "none" }
      const evidence = await evidenceOf(scope, head)
      const state = evidence && slot.proves(fold, evidence) ? runToCompletion(slot.restore<FinalCardState>(fold)) : undefined
      return state && state.stop === stopped ? accept(childId, state, scope) : { kind: "none" }
    },

    /** Computes the card of the final child `childId` with `compute`, which
     *  reads every input at or after the position it is given, and records
     *  it as an entry that the next pass proves and that the fold cache
     *  keeps where the reader has one. The scope and its evidence are read
     *  before the computation, so a fact of the scope that lands during it
     *  makes the entry stale, and a rewrite of the scope during it, or a
     *  member or descendant that joins it, records no entry. */
    async build(childId: string, stop: StoppedBy | undefined, compute: (at: number) => Promise<ToolHistorySummary>): Promise<ToolHistorySummary> {
      const start = performance.now()
      const at = await reader.capturePosition()
      const scope = await readWorkflowTotalsAggregates(reader, childId)
      const before = await evidenceOf(scope, at)
      const summary = await compute(at)
      if (before === undefined) return summary
      const [after, joined] = await Promise.all([evidenceOf(scope, at), readWorkflowTotalsAggregates(reader, childId)])
      const recorded = after !== undefined && after.generation === before.generation && sameAnchor(after.anchor, before.anchor) && sameScope(scope, joined)
      let saving: Promise<boolean> | undefined
      if (recorded) {
        const state: FinalCardState = { summary, stop: stop ?? null }
        pending.set(childId, { state, scope, position: at, anchor: before.anchor, generation: before.generation })
        // A save records its own failures, and a failed save is a miss of a later process.
        saving = cardSlot(reader, childId, scope)?.save({ state, position: at, readPosition: at, generation: before.generation, evidence: after, contended: () => false })
      }
      const built = { workflowId: childId, aggregates: scope.length, recorded, durationMs: durationMs(start) }
      // The card is drawn now, and only this record waits for the file.
      void Promise.resolve(saving).then((saved = false) => log.debug("workflow final card built", { ...built, saved }))
      return summary
    },

    /** Drops everything held for `childId`, which is no longer a final card of the parent. */
    forget(childId: string): void {
      accepted.delete(childId)
      pending.delete(childId)
      looked.delete(childId)
    },
  }
}

function sameAnchor(left: FoldAnchor | null, right: FoldAnchor | null): boolean {
  return left?.position === right?.position && left?.id === right?.id
}

function sameScope(left: readonly string[], right: readonly string[]): boolean {
  const known = new Set(left)
  return left.length === right.length && right.every((aggregate) => known.has(aggregate))
}

/** The stored entry of a child, which every placement shares: it states only
 *  what the store holds, so the state Worker that forks a chat finds the
 *  cards that the executor computed. Its key names the aggregates that the
 *  entry's evidence covers, so a card whose members or descendants changed
 *  finds no entry rather than one proven over other aggregates. */
function cardSlot(reader: AsyncEventStateReadSurface, childId: string, scope: readonly string[]) {
  return foldCacheSlot(reader, `workflow-final-card:${childId}:${Bun.hash([...scope].sort().join("\n")).toString(36)}`, FINAL_CARD_FORMAT, "canonical")
}
