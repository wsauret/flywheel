/**
 * The durable side of a capacity wait (PI-MODEL-039, ARCH-SESSIONS-039).
 *
 * An agent that finds every route spent until a stated time waits for that
 * time and then continues its own turn. Before it waits, it records one
 * capacity-wait cell for its session (`capacity-wait-cell.ts`), with the
 * time it continues at. The account learns the project's
 * earliest owed time first and acknowledges it, and only then is the row
 * written, so no row exists that the account cannot wake: an account wake
 * with no row finds nothing to continue. The row outlives the process: the
 * executor that serves the project next continues each session that holds
 * one, and the account opens a project that no executor serves at its
 * time.
 *
 * When the time comes, the row stays: the run that continues takes it over,
 * so an exit during the resumed request leaves the wait owed. The end of the
 * turn that continued withdraws it: the run's end, or a chat's park. A
 * person's message, an interrupt, and a Stop withdraw it too; a run
 * that finds the routes still spent arms it again at the next time.
 *
 * Each session holds at most one row: an agent of a workflow holds a row of
 * its own session (`workflow-agent`). The executor's composition registers
 * the one ledger of its event store, which reads the rows once and then
 * keeps them in memory.
 */

import { DebugLog } from "../../../infra/diagnostics/debug-log.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../infra/diagnostics/log.js"
import type { CapacityWaitReason, SessionNotice } from "../../../infra/substrate/events/session-notice.js"
import { formatMoment } from "../../../protocol/client/format.js"
import { capacityWaitText } from "../../../protocol/client/copy/capacity-wait-copy.js"
import { type CapacityWait, dropCapacityWait, putCapacityWait, readCapacityWaits } from "./capacity-wait-cell.js"

const log = Log.create({ service: "capacity-wait" })

/** The model that a capacity wait waits for, and why it cannot serve now. */
export interface UnservedWait {
  readonly speed?: "fast"
  readonly model: string
  readonly reason: CapacityWaitReason
  /** The HTTP status and the text with which the providers refused, for a rate limit or an outage, or the refused
   *  provider to reconnect, for a model that is not offered. */
  readonly answer?: string
}

/** Why a capacity wait's authority changed: an agent armed it before it
 *  waited, the account re-armed it after a restart, the account fired it
 *  when its time came, or its wait was withdrawn. */
type CapacityWaitEvent = "armed" | "rearmed" | "fired" | "withdrawn"

/** The one diagnostic record of a capacity wait's authority change. Ids and
 *  times only. */
export function recordCapacityWait(event: CapacityWaitEvent, fields: { readonly sessionId?: string; readonly projectId?: string; readonly continuesAt?: number | null; readonly reason?: string }): void {
  DebugLog.record({
    type: "agent.capacity_wait",
    ...(fields.sessionId === undefined ? {} : { sessionId: fields.sessionId }),
    payload: { event, ...fields },
  })
}

/** The one notice of a session's capacity wait, which every client shows
 *  while it waits: the live wait raises it, and a detail read derives it
 *  from the durable row while no run of the session waits (PI-MODEL-063).
 *  One id per session, so the two are the same notice. `own` is true for the
 *  person's own session and false for a child, whose name the text states.
 *  A client writes the text from `wait` on its reader's clock; `message`
 *  holds it on this computer's clock for a reader that prints it here, such
 *  as a headless run. */
export function capacityWaitNotice(input: { readonly sessionId: string; readonly agentName: string; readonly own: boolean; readonly atMs: number; readonly now: number; readonly unserved?: UnservedWait }): SessionNotice {
  const id = `capacity-wait:${input.sessionId}`
  const wait = { agentName: input.agentName, continuesAt: input.atMs, ...input.unserved }
  return {
    id,
    scope: id,
    presentation: "provider.reconnect_progress",
    severity: "warning",
    title: "Waiting for model capacity",
    message: capacityWaitText(wait, input.own, (ms) => formatMoment(ms, input.now)),
    wait,
    startedAt: input.now,
    updatedAt: input.now,
  }
}

/** How an agent's capacity wait ended: the run that continued it ended, a
 *  person's message continued it, an interrupt cut it, an abort of its run
 *  withdrew it, or its continuation was refused. An abort is not a Cancel:
 *  the runtime never cancels a child (ARCH-SESSIONS-016). */
export type CapacityWaitWithdrawal = "continued" | "message" | "interrupted" | "withdrawn" | "refused"

/** The durable authority of one session's capacity wait. */
export interface CapacityWaitAuthority {
  /** Records that the session owes its continuation at `atMs`, before the
   *  agent waits: the account's wake first, then the row, which names the
   *  model that the agent waits for and why, when known. Resolves once
   *  both are durable. Rejects when either could not be written, and then
   *  no row exists; the agent waits in memory only. */
  arm(atMs: number, unserved?: UnservedWait): Promise<void>
  /** Withdraws the session's capacity row, whether this run armed it or an
   *  earlier executor left it. Never rejects. It does nothing once the
   *  executor's stop began, so the wait outlives the stop. */
  withdraw(reason: CapacityWaitWithdrawal): Promise<void>
  /** Withdraws the session's capacity row as `withdraw` does, but only while
   *  a run of this executor holds the wait: the turn that continued from it
   *  ended. A turn that never continued from the row, such as the park of a
   *  runner that attached after a restart, leaves the wait owed. */
  settle(reason: CapacityWaitWithdrawal): Promise<void>
  /** Registers the wait that runs now, so that a recheck of the ledger
   *  can end it. Returns its release, which the wait calls as it ends. */
  whileWaiting(waiter: CapacityWaiter): () => void
}

/** A capacity wait that runs now: the model it waits for, when known, and
 *  the end of the wait, after which the agent asks its model again. */
interface CapacityWaiter {
  readonly speed?: "fast"
  readonly model?: string
  recheck(): void
}

/** Whether `model` can serve the agent of `sessionId` now, by the readiness
 *  rule of a request's walk under the session's current capture. */
export type CapacityServingCheck = (sessionId: string, model: string, speed?: "fast") => Promise<boolean>

/** How the ledger learns that a waiting model can serve again before its
 *  time, such as after the provider's usage reading shows capacity again
 *  (PI-MODEL-039). */
export interface CapacityWake {
  /** Starts to watch for a change that can let a model serve and calls
   *  `onChange` after each one, until the returned stop runs. A change
   *  after the call returns is never lost. */
  watch(onChange: () => void): () => void
  readonly serves: CapacityServingCheck
  /** What the answer of `serves` for a session depends on besides the
   *  model: the session's auth profile. Waits of one key, model, and speed
   *  share one check. */
  servingKey(sessionId: string): Promise<string>
}

/** What the executor's composition holds of its ledger. */
export interface CapacityWaitLedger {
  /** Whether a run of this executor holds the session's wait now: it armed
   *  the row, or this executor's continuation started the run that owns it. */
  held(sessionId: string): boolean
  /** Marks the session's row as owned by the run its continuation started. */
  hold(sessionId: string): void
  /** Withdraws the session's row with no run of it in this process. */
  retire(sessionId: string, reason: CapacityWaitWithdrawal): Promise<void>
  /** Ends the capacity waits that run in this executor now, so that each
   *  agent asks its own model again at once (PI-MODEL-039). With no
   *  `serves`, a model setting changed, so every wait ends and each agent
   *  resolves its role again. With `serves`, a sign-in, a key, an account,
   *  or a model admission changed, and only a wait whose model `serves`
   *  says can serve now ends, or a wait that names no model; every other
   *  wait keeps waiting with no new record. */
  recheck(serves?: CapacityServingCheck): void
  /** Ends each wait as soon as its model changes from not serving to
   *  serving, between rechecks: the ledger watches through `wake` only while
   *  it holds a wait, checks once per serving key, model, and speed
   *  after each change, and checks a new wait once as it registers. Each
   *  wait keeps its last answer, which the check as it registers only
   *  records: a model that serves while its wait begins has a cause that no
   *  shared limit shows, such as a lost connection, so its wait keeps its
   *  time until the answer goes false and then true. A check that rejects
   *  or cannot name its key ends nothing and keeps the last answer, and a
   *  wait that names no model waits for its time or a recheck. Returns the
   *  release of `wake`. */
  wakeWhenServing(wake: CapacityWake): () => void
  /** The earliest continue time of the project's capacity rows, or null. */
  wakeAt(): Promise<number | null>
  /** The executor's stop began: from now on no wait is withdrawn, so every
   *  row the stop leaves continues in the next executor. */
  close(): void
  dispose(): void
}

interface CapacityLedger {
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly recordWake: ((at: number | null) => Promise<void>) | undefined
  /** The continue time of each session's row, read once and then kept. */
  readonly rows: Promise<Map<string, number>>
  /** The due row itself while dispatch is pending, then the source of the live hold. */
  readonly held: Map<string, "armed" | "continued" | CapacityWait>
  /** Row writes of each session, one at a time, in the order they were asked. */
  readonly chains: Map<string, Promise<void>>
  /** Each wait that runs now, with its session and, once a wake asked, the session's serving key. */
  readonly waiting: Map<CapacityWaiter, WaitEntry>
  wake: WakeState | undefined
  closed: boolean
}

interface WaitEntry {
  readonly sessionId: string
  /** The session's serving key, asked once per wait, and again after a recheck, which a profile change runs. */
  key?: Promise<string | undefined>
  /** The last answer of the wait's check under its key; only a change from false to true ends the wait. */
  serving?: boolean
}

interface WakeState {
  readonly wake: CapacityWake
  /** The stop of the watch, which runs while the ledger holds a wait. */
  stop: (() => void) | undefined
  /** A pass over the waits runs now; a change during it asks for one more pass after it. */
  passing: boolean
  again: boolean
}

const ledgers = new WeakMap<AsyncEventStateReadSurface, CapacityLedger>()

/** Registers the one capacity ledger of an executor's event store. `store`
 *  is the store every agent's live control registers with; `reader` and
 *  `writer` read and write the cells. `recordWake` tells the
 *  account the project's earliest owed time and resolves once the account
 *  recorded it; absent where no account serves the project. */
export function registerCapacityWaits(store: AsyncEventStateReadSurface, rows: {
  readonly reader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly recordWake?: (at: number | null) => Promise<void>
}): CapacityWaitLedger {
  let loaded: Promise<Map<string, number>> | undefined
  const ledger: CapacityLedger = {
    reader: rows.reader, writer: rows.writer, recordWake: rows.recordWake,
    // One read of the project's rows, on first use, which every later change advances.
    get rows() {
      loaded ??= readCapacityWaits(rows.reader).then((waits) => new Map(waits.map(({ sessionId, continuesAt }) => [sessionId, continuesAt] as const)))
      return loaded
    },
    held: new Map(), chains: new Map(), waiting: new Map(), wake: undefined, closed: false,
  }
  ledgers.set(store, ledger)
  return {
    held: (sessionId) => typeof ledger.held.get(sessionId) === "string",
    hold: (sessionId) => { ledger.held.set(sessionId, "continued") },
    retire: (sessionId, reason) => withdraw(ledger, sessionId, reason),
    recheck: (serves) => {
      for (const [waiter, entry] of ledger.waiting) {
        const { sessionId } = entry
        delete entry.key
        delete entry.serving
        const { model } = waiter
        if (serves === undefined || model === undefined) {
          waiter.recheck()
          continue
        }
        // A check that cannot decide ends the wait: the run asks its model, as its time would.
        void Promise.resolve().then(() => serves(sessionId, model, waiter.speed)).catch(() => true).then((now) => { if (now && ledger.waiting.has(waiter)) waiter.recheck() })
      }
    },
    wakeWhenServing: (wake) => {
      const state: WakeState = { wake, stop: undefined, passing: false, again: false }
      ledger.wake = state
      watchWhileWaiting(ledger)
      return () => {
        if (ledger.wake !== state) return
        state.stop?.()
        ledger.wake = undefined
      }
    },
    wakeAt: async () => earliest(await ledger.rows),
    close: () => { ledger.closed = true },
    dispose: () => {
      ledger.wake?.stop?.()
      ledger.wake = undefined
      if (ledgers.get(store) === ledger) ledgers.delete(store)
    },
  }
}

/** Starts the wake's watch while the ledger holds a wait, and stops it once the ledger holds none. */
function watchWhileWaiting(ledger: CapacityLedger): void {
  const state = ledger.wake
  if (state === undefined) return
  if (ledger.waiting.size === 0) {
    state.stop?.()
    state.stop = undefined
  } else {
    state.stop ??= state.wake.watch(() => { passAfterChange(ledger, state) })
  }
}

/** One pass over every wait after a change, and one more for each change during a pass, however many came. */
function passAfterChange(ledger: CapacityLedger, state: WakeState): void {
  if (state.passing) {
    state.again = true
    return
  }
  state.passing = true
  void (async () => {
    do {
      state.again = false
      await endServingWaits(ledger, state.wake, [...ledger.waiting.keys()])
    } while (state.again && ledger.wake === state)
    state.passing = false
  })()
}

/** Ends each of `waiters` whose model serves now and did not at its last check, with one check per distinct
 *  serving key, model, and speed, and records each answer as the wait's last. Never rejects: a key or a check that fails ends
 *  nothing and records nothing. */
async function endServingWaits(ledger: CapacityLedger, wake: CapacityWake, waiters: readonly CapacityWaiter[]): Promise<void> {
  const groups = new Map<string, { readonly sessionId: string; readonly model: string; readonly speed: "fast" | undefined; readonly waiters: CapacityWaiter[] }>()
  await Promise.all(waiters.map(async (waiter) => {
    const entry = ledger.waiting.get(waiter)
    const { model } = waiter
    if (entry === undefined || model === undefined) return
    entry.key ??= Promise.resolve().then(() => wake.servingKey(entry.sessionId)).catch(() => {
      delete entry.key
      return undefined
    })
    const key = await entry.key
    if (key === undefined) return
    const id = JSON.stringify([key, model, waiter.speed])
    const group = groups.get(id)
    if (group) group.waiters.push(waiter)
    else groups.set(id, { sessionId: entry.sessionId, model, speed: waiter.speed, waiters: [waiter] })
  }))
  const ended: string[] = []
  await Promise.all([...groups.values()].map(async (group) => {
    const serving = await Promise.resolve().then(() => wake.serves(group.sessionId, group.model, group.speed)).catch(() => undefined)
    if (serving === undefined) return
    for (const waiter of group.waiters) {
      const entry = ledger.waiting.get(waiter)
      if (entry === undefined) continue
      if (serving && entry.serving === false) {
        ended.push(entry.sessionId)
        waiter.recheck()
      }
      entry.serving = serving
    }
  }))
  if (ended.length > 0) DebugLog.record({ type: "agent.capacity_wait.woken", payload: { checks: groups.size, ended: ended.length, sessionIds: ended } })
}

/** A child can fail before its Resume answers. One workflow Resume also starts siblings before
 *  their lanes open. Reserve the due rows together, and confirm only those still owned by this pass. */
export function reserveCapacityWaits(store: AsyncEventStateReadSurface, due: readonly CapacityWait[]) {
  const ledger = ledgers.get(store)
  for (const wait of due) ledger?.held.set(wait.sessionId, wait)
  return {
    confirm(wait: CapacityWait): boolean {
      return !ledger || ledger.held.get(wait.sessionId) === wait
    },
    [Symbol.dispose]() {
      for (const wait of due) if (ledger?.held.get(wait.sessionId) === wait) ledger.held.delete(wait.sessionId)
    },
  }
}

/** A failed environment open ends the continuation before a generation can settle it.
 *  Leave the row to its owner if the session has since armed another wait. */
export async function settleFailedCapacityContinuation(store: AsyncEventStateReadSurface, sessionId: string): Promise<void> {
  const ledger = ledgers.get(store)
  if (ledger) await withdraw(ledger, sessionId, "continued", "openingFailed")
}

/** The authority of the session's capacity wait, or undefined when no ledger
 *  is registered for `store`. */
export function capacityWaitAuthority(store: AsyncEventStateReadSurface, sessionId: string): CapacityWaitAuthority | undefined {
  const ledger = ledgers.get(store)
  if (!ledger) return undefined
  return {
    arm: (atMs, unserved) => inChain(ledger, sessionId, async () => {
      const rows = await ledger.rows
      const before = rows.get(sessionId)
      rows.set(sessionId, atMs)
      ledger.held.set(sessionId, "armed")
      try {
        await ledger.recordWake?.(earliest(rows))
        await putCapacityWait(ledger.writer, { sessionId, continuesAt: atMs, ...(unserved === undefined ? {} : { unserved }) })
      } catch (error) {
        if (before === undefined) rows.delete(sessionId)
        else rows.set(sessionId, before)
        throw error
      }
      recordCapacityWait("armed", { sessionId, continuesAt: atMs })
    }),
    withdraw: (reason) => withdraw(ledger, sessionId, reason),
    settle: (reason) => withdraw(ledger, sessionId, reason, "held"),
    whileWaiting(waiter) {
      ledger.waiting.set(waiter, { sessionId })
      // The watch starts before the wait's own check, so a change during that check is a change the watch reports.
      // The check only records the wait's first answer.
      watchWhileWaiting(ledger)
      if (ledger.wake !== undefined && waiter.model !== undefined) void endServingWaits(ledger, ledger.wake.wake, [waiter])
      return () => {
        ledger.waiting.delete(waiter)
        watchWhileWaiting(ledger)
      }
    },
  }
}

function earliest(rows: ReadonlyMap<string, number>): number | null {
  return rows.size === 0 ? null : Math.min(...rows.values())
}

function withdraw(ledger: CapacityLedger, sessionId: string, reason: CapacityWaitWithdrawal, when: "held" | "openingFailed" | "always" = "always"): Promise<void> {
  if (ledger.closed) return Promise.resolve()
  return inChain(ledger, sessionId, async () => {
    // Read in the chain, after the arm before it set the hold.
    const hold = ledger.held.get(sessionId)
    if (when === "held" && typeof hold !== "string") return
    if (when === "openingFailed" && (hold === undefined || hold === "armed")) return
    const rows = await ledger.rows
    if (when === "openingFailed" && (ledger.closed || (rows.get(sessionId) ?? Infinity) > Date.now())) return
    ledger.held.delete(sessionId)
    if (!rows.delete(sessionId)) return
    await dropCapacityWait(ledger.writer, sessionId)
    recordCapacityWait("withdrawn", { sessionId, reason })
    // A wake later than the account holds is harmless: the account opens
    // the project, which finds nothing owed and reports the time again.
    void ledger.recordWake?.(earliest(rows)).catch((error: unknown) => { log.warn("the account could not record the project's capacity wake", { error: errorMessage(error) }) })
  }).catch((error: unknown) => { log.warn("a capacity wait's row could not be withdrawn", { sessionId, error: errorMessage(error) }) })
}

function inChain(ledger: CapacityLedger, sessionId: string, step: () => Promise<void>): Promise<void> {
  const next = (ledger.chains.get(sessionId) ?? Promise.resolve()).then(step)
  const settled = next.catch(() => {})
  ledger.chains.set(sessionId, settled)
  void settled.then(() => { if (ledger.chains.get(sessionId) === settled) ledger.chains.delete(sessionId) })
  return next
}
