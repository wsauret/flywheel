import { AsyncLocalStorage } from "node:async_hooks"
import type { AsyncEventStateReadSurface, EventStoreWriteItem } from "../../../../infra/substrate/store/event-store-types.js"
import { FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND } from "../../../session/history/finalized-tool-result-checkpoint-schema.js"
import type { EventStoreWriteAdmission } from "../../../../infra/substrate/store/event-store-writer-lane-types.js"
import { Log } from "../../../../infra/diagnostics/log.js"

const log = Log.create({ service: "session-recovery-gate" })

/** One session that a dead owner left owing recovery, and how its cut turn
 *  ended: a person's interrupt or an unexpected exit. */
export interface OwedRecovery {
  readonly sessionId: string
  readonly cause: "crash" | "interrupted"
  readonly by?: "agent"
  /** A fenced owner of this session. Its repair may authorize a fresh cut. */
  readonly handoffId?: string
  /** A load found unfinished calls, not a generation cut. No durable
   *  claim: a new load rediscovers them. Only a session already idle in
   *  this runtime may keep this runtime's owner record. */
  readonly onUse?: "idle" | "gone"
}

export interface SessionRecoveryGate {
  /** Adds sessions that owe recovery. Recovery starts at the first write or
   *  when `settle` names the session, and remains owed on failure. */
  owe(owed: readonly OwedRecovery[]): void
  /** The writer lane's admission: an append that writes an owed session waits
   *  for that session's recovery. Recovery's own writes pass. */
  readonly admission: EventStoreWriteAdmission
  /** A late result is evidence for deferred repair, not a request to
   *  interrupt the call it answers. A generation claim still fences it. */
  append<T>(item: EventStoreWriteItem, commit: (item: EventStoreWriteItem) => Promise<T>): Promise<T>
  /** Runs a command that reads and changes no conversation history, such as
   *  a role snapshot. A named session whose repair waits for its first
   *  dependent use stays unrepaired, and the guard reads and writes of `run`
   *  pass it. Every other named session that owes recovery recovers first. */
  withoutRepair<T>(sessionIds: readonly string[], run: () => Promise<T>): Promise<T>
  /** A fenced generation can replace a claim before any repair sees it. */
  whileClaiming<T>(sessionIds: ReadonlySet<string>, run: () => Promise<T>): Promise<T>
  /** Recovers each named session that still owes recovery. */
  settle(sessionIds: readonly string[]): Promise<void>
  /** Pending repairs, optionally only those for a particular handoff or all
   *  those that can publish a continuation. */
  owed(only?: "continuations" | { readonly handoffId: string }): readonly string[]
}

/** Settles each owed session before any other write lands in it. A
 *  recovery runs inside an async context that names the sessions it
 *  recovers, so the writes it makes to them pass, and a recovery that writes
 *  another owed session, such as a child's into its parent, recovers that
 *  session inside the same context. Independent recoveries run one after
 *  another, so two of them can never wait on each other. The repair owner
 *  settles unreadable history as paused (ARCH-SUBSTRATE-013). A rejected
 *  attempt leaves only that session owing another attempt. */
export function createSessionRecoveryGate(recover: (owed: OwedRecovery) => Promise<void>): SessionRecoveryGate {
  const owed = new Map<string, OwedRecovery>()
  const running = new Map<string, { started: boolean; readonly done: Promise<void> }>()
  const failedAttempts = new Map<string, number>()
  const recovering = new AsyncLocalStorage<ReadonlySet<string>>()
  let chain: Promise<void> = Promise.resolve()

  async function run(entry: OwedRecovery, inside: ReadonlySet<string>): Promise<void> {
    await recovering.run(new Set([...inside, entry.sessionId]), async () => {
      try {
        await recover(entry)
      } catch (cause) {
        const failures = (failedAttempts.get(entry.sessionId) ?? 0) + 1
        failedAttempts.set(entry.sessionId, failures)
        if (failures === 1) log.warn("session recovery remains owed", {
          sessionId: entry.sessionId, handoffId: entry.handoffId, errorKind: cause instanceof Error ? cause.name : typeof cause,
        })
        throw cause
      }
      if (owed.get(entry.sessionId) === entry) owed.delete(entry.sessionId)
      const failures = failedAttempts.get(entry.sessionId)
      if (failures !== undefined) log.info("session recovery settled after retry", { sessionId: entry.sessionId, failures })
      failedAttempts.delete(entry.sessionId)
    })
  }

  function recoverOnce(sessionId: string): Promise<void> {
    const inside = recovering.getStore()
    const existing = running.get(sessionId)
    // A recovery that writes a session whose own recovery still waits in the
    // chain starts that recovery now, inside its context: the queued run
    // waits for this one, so waiting for it here would never end.
    if (existing && (existing.started || !inside)) return existing.done
    const entry = owed.get(sessionId)
    if (!entry) return existing?.done ?? Promise.resolve()
    const state = { started: inside !== undefined, done: Promise.resolve() }
    // A top-level recovery waits for the one before it, so no two trees of
    // recoveries interleave and none can wait on another. Each waiter still
    // receives its own failure without poisoning the queue.
    const attempt = inside ? run(entry, inside) : chain.then(async () => {
      const current = owed.get(sessionId)
      if (state.started || !current) return
      state.started = true
      await run(current, new Set())
    })
    state.done = attempt.finally(() => { if (running.get(sessionId) === state) running.delete(sessionId) })
    running.set(sessionId, state)
    if (!inside) chain = state.done.catch(() => {})
    return state.done
  }

  /** Recovers the named sessions one at a time: two recoveries that started
   *  together under one context could each write the other and wait forever. */
  async function recoverEach(sessionIds: readonly string[]): Promise<void> {
    for (const sessionId of sessionIds) await recoverOnce(sessionId)
  }

  /** Whether the session's repair waits for its first dependent use, with no
   *  recovery of it started or queued. */
  function deferred(sessionId: string): boolean {
    return owed.get(sessionId)?.onUse !== undefined && !running.has(sessionId)
  }

  function pending(sessionIds: readonly string[]): readonly string[] {
    const inside = recovering.getStore()
    return sessionIds.filter((sessionId) => owed.has(sessionId) && !inside?.has(sessionId))
  }

  return {
    owe(entries) {
      for (const entry of entries) {
        const earlier = owed.get(entry.sessionId)
        if (!earlier || (earlier.onUse && !entry.onUse) || (earlier.cause === "crash" && entry.cause === "interrupted")) {
          owed.set(entry.sessionId, entry)
        }
      }
    },
    admission(sessionIds) {
      const waiting = pending(sessionIds)
      return waiting.length === 0 ? null : recoverEach(waiting)
    },
    append(item, commit) {
      const id = item.sessionId
      if (!deferred(id)) return commit(item)
      const checkpoint = item.events.length === 0 && item.inFlight?.every((write) =>
        write.op === "put" && write.kind === FINALIZED_TOOL_RESULT_IN_FLIGHT_KIND)
      const results = item.events.length > 0 && item.events.every((event) => event.sessionId === id &&
        (event.type === "tool.result.recorded" || event.type === "tool.execution_output.recorded" ||
         event.type === "agent_input.answered" || event.type === "agent_input.cancelled" || event.type === "agent_input.withdrawn"))
      return checkpoint || results ? recovering.run(new Set([id]), () => commit(item)) : commit(item)
    },
    async withoutRepair(sessionIds, capture) {
      const unrepaired = sessionIds.filter(deferred)
      await recoverEach(pending(sessionIds.filter((sessionId) => !unrepaired.includes(sessionId))))
      return unrepaired.length === 0 ? capture() : recovering.run(new Set(unrepaired), capture)
    },
    whileClaiming: (sessionIds, capture) => recovering.run(sessionIds, capture),
    settle: (sessionIds) => recoverEach(pending(sessionIds)),
    owed(only) {
      if (only === undefined) return [...owed.keys()]
      return [...owed.values()].filter((entry) => only === "continuations"
        ? entry.handoffId !== undefined
        : entry.handoffId === only.handoffId).map((entry) => entry.sessionId)
    },
  }
}

/** The session or workflow an aggregate id names, keyed as owed recoveries
 *  are, or none for any other aggregate. */
export function recoveryOwnersOf(aggregateId: string): readonly string[] {
  const match = /^(?:session|workflow):(.+)$/.exec(aggregateId)
  return match?.[1] ? [match[1]] : []
}

/** A reader whose sequence reads settle the session they name first. A caller
 *  reads a sequence to guard a later write, so a recovery that committed
 *  after the read would refuse that write as a concurrent change. The reader
 *  also carries the same settle as `settleBefore`: a sequence read inside an
 *  ordered lane would start a recovery there, and a recovery that needs the
 *  same lane would wait behind its caller forever. */
export function settlingGuardReads<R extends Pick<AsyncEventStateReadSurface, "aggregateSeq" | "settleBefore">>(reader: R, gate: Pick<SessionRecoveryGate, "settle">): R {
  return {
    ...reader,
    async aggregateSeq(aggregateId: string): Promise<number> {
      await gate.settle(recoveryOwnersOf(aggregateId))
      return await reader.aggregateSeq(aggregateId)
    },
    settleBefore: (sessionIds) => gate.settle(sessionIds),
  }
}
