import type { AsyncEventReadSurface, StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { AGENT_INPUT_FACT_TYPES } from "../../session/agent-input/agent-input-facts.js"
import { loadPendingInputFold, type PendingInputFold, type PendingInputState } from "../../session/agent-input/agent-input-projection.js"
import { waitingSessionsCursor, type RuntimeWaitingSessionsSnapshotResult, type WaitingSession } from "../../../protocol/session/question-protocol-types.js"
import type { RuntimePosition, RuntimeUiPatchInput } from "../../../protocol/runtime/runtime-ui-protocol-types.js"
import type { RuntimeReadAnchor } from "./runtime-ui-patch-sequencer.js"

const log = Log.create({ service: "waiting-sessions-projection" })

export interface WaitingSessionsProjection {
  /** Every session of the project that waits on a question, closed ones
   *  included, with the time its docked question opened, and the position
   *  of the waiting-sessions cursor that the answer covers. The first call
   *  reads the baseline, which publishes nothing, so a question that already
   *  waited pages no one. */
  snapshot(): Promise<RuntimeWaitingSessionsSnapshotResult>
  /** Resolves once the set covers every question fact stored before the call. */
  load(): Promise<void>
  /** What one session of the loaded set waits on, with no scan. */
  waiting(sessionId: string): WaitingSession | undefined
  /** Tells the listener the sessions that a change of the loaded set moved. */
  watch(listener: (sessionIds: ReadonlySet<string>) => void): () => void
  dispose(): void
}

export interface WaitingSessionsProjectionDeps {
  readonly restored?: { readonly state: PendingInputState; readonly tail: readonly StoredFact[] }
  readonly reader: AsyncEventReadSurface
  readonly onStored: (listener: (events: readonly StoredFact[]) => void) => () => void
  readonly bus: {
    publish(input: RuntimeUiPatchInput): void
    snapshotPosition(anchor: RuntimeReadAnchor): RuntimePosition
  }
}

const EVENT_TYPES = new Set<string>(AGENT_INPUT_FACT_TYPES)

/** The one owner of the set of project sessions with a pending question
 *  (ARCH-PROTOCOL-068). It lives with the account's project control, so it
 *  answers while the project's executor is paused, and it folds the same
 *  agent-input facts with the same reducer as the question dock.
 *
 *  Nothing is read at construction. The first request reads the baseline and
 *  keeps its folds. Each question fact stored after it advances the fold of
 *  its own session with no read, and publishes the whole set when the session
 *  joined or left it, or its docked question changed. A session whose
 *  question history cannot be folded stays out of the set and is recorded
 *  once. */
export function createWaitingSessionsProjection(options: WaitingSessionsProjectionDeps): WaitingSessionsProjection & { checkpoint(): PendingInputState } {
  const { restored: initial, ...deps } = options
  let restored = initial
  let fold: PendingInputFold | undefined
  let baseline: Promise<PendingInputFold> | undefined
  // Question facts stored while the baseline read ran, on either side of its
  // ceiling. The fold takes those above it once the baseline lands.
  const heldDuringBaseline: StoredFact[] = []
  const watchers = new Set<(sessionIds: ReadonlySet<string>) => void>()
  let disposed = false

  // `cause` is a kind, never an error message: the message of a corrupt row
  // quotes the stored payload.
  function reportUnreadable(sessionIds: readonly string[], cause: string): void {
    if (sessionIds.length > 0) log.warn("question history unreadable; sessions left out of the waiting set", { count: sessionIds.length, sessionIds, cause })
  }

  function advance(held: PendingInputFold, facts: readonly StoredFact[]): void {
    const { changed, damaged } = held.advance(facts)
    reportUnreadable(damaged, "stored fact")
    if (changed.size === 0 || disposed) return
    deps.bus.publish({ cursor: waitingSessionsCursor(), payload: { kind: "waitingSessions.changed", sessions: [...held.waiting.values()] } })
    for (const watcher of watchers) watcher(changed)
  }

  /** The fold, which covers every question fact stored before the call. */
  function load(): Promise<PendingInputFold> {
    baseline ??= (async () => {
      const held = await loadPendingInputFold(deps.reader, restored && {
        state: restored.state, questions: restored.tail.filter((fact) => EVENT_TYPES.has(fact.type)),
      })
      restored = undefined
      reportUnreadable([...held.unreadable], "baseline read")
      fold = held
      advance(held, heldDuringBaseline.splice(0))
      return held
    })().catch((error: unknown) => {
      // The next request reads the baseline again, and that read covers
      // every fact that this one would have.
      baseline = undefined
      heldDuringBaseline.length = 0
      throw error
    })
    return baseline
  }

  const unsubscribeStored = deps.onStored((events) => {
    if (disposed) return
    const questions = events.filter((event) => EVENT_TYPES.has(event.type))
    if (questions.length === 0) return
    if (fold) advance(fold, questions)
    else if (baseline) heldDuringBaseline.push(...questions)
  })

  return {
    checkpoint() {
      if (!fold) throw new Error("The question fold has not loaded")
      return fold.state
    },
    // A read answers with every question fact stored before it. Its
    // position is taken first, so a patch that the read already covers is
    // one that a client applies again, never one that it misses.
    async snapshot() {
      const snapshotPosition = deps.bus.snapshotPosition({ kind: "cursor", cursor: waitingSessionsCursor() })
      return { sessions: [...(await load()).waiting.values()], snapshotPosition }
    },
    load: () => load().then(() => {}),
    waiting: (sessionId) => fold?.waiting.get(sessionId),
    watch(listener) {
      watchers.add(listener)
      return () => { watchers.delete(listener) }
    },
    dispose() {
      disposed = true
      unsubscribeStored()
    },
  }
}
