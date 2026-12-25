import { DebugLog } from "../../../../infra/diagnostics/debug-log.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { markNamedIn, markReachable, type NamedContentNodes } from "../../../../infra/substrate/content-lifetime/content-names.js"
import { CONTENT_HOLD_IN_FLIGHT_KIND, contentHoldIsLive, holdsAreUntrusted, releaseUntrustedHolds, type LiveContentStagers } from "../../../../infra/substrate/content-lifetime/content-holds.js"
import { contentReader } from "../../../../infra/substrate/store/packed-content.js"
import { openMaintenanceDb, tableExists } from "./event-store-maintenance.js"

/* The sweep of content that was staged and never proven (ARCH-SUBSTRATE-056).
 * Idle reclaim plans it on a read-only connection and the store's sole writer
 * removes it (ARCH-SUBSTRATE-018). A node goes only when its stager can no
 * longer name it and no in-flight cell and no live hold of its session reaches
 * it. A session in which a node that stays is damaged keeps all its nodes,
 * because the damage can hide what that node names. No fact is read: the append
 * of a fact that names a node retires its hold. */

const log = Log.create({ service: "staged-content-sweep" })

/** How long one step beside a live project removes content, as for an erase step. */
const SWEEP_STEP_MS = 10

/** Nodes that one step may name. */
const SWEEP_STEP_NODES = 256

/** One node that the plan removes, with the stored payload of its hold. */
export interface StaleHeldNode {
  readonly sessionId: string
  readonly sha256: string
  readonly hold: string
}

/** Content nodes that were removed and the bytes of their text, whichever form
 *  the store held (ARCH-SUBSTRATE-063). */
export interface RemovedContent {
  readonly nodes: number
  readonly bytes: number
}

/** What the sweep asks of the store's sole writer. */
export interface StagedContentWriter {
  /** The stagers that can still name their content now, or null when nothing
   *  may be swept now. */
  liveContentStagers(): Promise<LiveContentStagers | null>
  /** One `removeStagedContentStep`. */
  removeStagedContentStep(nodes: readonly StaleHeldNode[]): Promise<RemovedContent>
}

/** Removes the content whose stager is gone and that nothing in flight names,
 *  in bounded steps through `writer`. An aborted run stops before its next
 *  step, and a later run plans what is left. A run that removed something, or
 *  that kept the content of a session because of damage, writes one record,
 *  also when it was aborted or a step failed. */
export async function sweepStagedContent(dbPath: string, writer: StagedContentWriter, signal: AbortSignal): Promise<RemovedContent> {
  signal.throwIfAborted()
  const db = openMaintenanceDb(dbPath, { readonly: true })
  if (!db) return { nodes: 0, bytes: 0 }
  const started = performance.now()
  const removed = { nodes: 0, bytes: 0 }
  const sweptSessions = new Set<string>()
  let damagedSessions = 0
  let complete = false
  try {
    if (!tableExists(db, "in_flight")) return removed
    const stamps = db.query<{ hold: string }, [string]>("select distinct payload as hold from in_flight where kind = ?").all(CONTENT_HOLD_IN_FLIGHT_KIND)
    if (stamps.length === 0 && !holdsAreUntrusted(db)) return removed
    // Asked after the stamps were read: a stager that is gone now never
    // returns, and one that began since is not among them.
    const live = await writer.liveContentStagers()
    if (live === null) return removed
    const stale = new Set(stamps.flatMap(({ hold }) => contentHoldIsLive(hold, live) ? [] : [hold]))
    const planned = db.query<{ sessionId: string }, [string, string]>(
      "select distinct session_id as sessionId from in_flight where kind = ? and payload in (select value from json_each(?))",
    ).all(CONTENT_HOLD_IN_FLIGHT_KIND, JSON.stringify([...stale]))
    const heldNodes = db.query<{ sha256: string; hold: string }, [string, string]>("select key as sha256, payload as hold from in_flight where session_id = ? and kind = ?")
    const cells = db.query<{ payload: string }, [string, string]>("select payload from in_flight where session_id = ? and kind <> ?")
    const readContent = contentReader(db)
    // One snapshot for each session, so a name that moves from one cell to
    // another is seen in one of them. A child of a node without a hold has
    // none either, so the held nodes alone lead to every held node in use.
    const plan = db.transaction((sessionId: string): StaleHeldNode[] => {
      const held = heldNodes.all(sessionId, CONTENT_HOLD_IN_FLIGHT_KIND)
      const nodes: NamedContentNodes = new Map(held.map(({ sha256, hold }) => [sha256, !stale.has(hold)]))
      for (const { payload } of cells.all(sessionId, CONTENT_HOLD_IN_FLIGHT_KIND)) markNamedIn(payload, nodes)
      if (!markReachable(nodes, (sha256) => readContent(sessionId, sha256)?.text ?? null)) {
        damagedSessions += 1
        return []
      }
      return held.flatMap(({ sha256, hold }) => nodes.get(sha256) ? [] : [{ sessionId, sha256, hold }])
    })
    for (const { sessionId } of planned) {
      signal.throwIfAborted()
      const unnamed = plan(sessionId)
      for (let offset = 0; offset < unnamed.length; offset += SWEEP_STEP_NODES) {
        const step = unnamed.slice(offset, offset + SWEEP_STEP_NODES)
        for (;;) {
          signal.throwIfAborted()
          const done = await writer.removeStagedContentStep(step)
          if (done.nodes === 0) break
          sweptSessions.add(sessionId)
          removed.nodes += done.nodes
          removed.bytes += done.bytes
        }
      }
    }
    complete = true
    return removed
  } finally {
    db.close()
    if (removed.nodes + damagedSessions > 0) DebugLog.record({ type: "event_store.staged_content.swept", payload: { ...removed, sessions: sweptSessions.size, damagedSessions, complete, durationMs: Math.round(performance.now() - started) } })
  }
}

/** Whether a sweep may trust the holds of the store now, asked by its writer.
 *  Another process that has the store open, such as a headless run, stages
 *  under its own open, which this process cannot tell from one that ended. A
 *  build without holds leaves holds on content that its facts name, so they
 *  are dropped, one page in each call, and their content waits for the scan of
 *  an exclusive owner. `ifSoleOwner` is the one of the caller's shared lease. It
 *  spans the whole transaction, because a build without holds that opened the
 *  store before the commit would not mark it again. */
export function admitStagedContentSweep(dbPath: string, ifSoleOwner: (admit: () => boolean) => boolean | null): boolean {
  return ifSoleOwner(() => {
    const db = openMaintenanceDb(dbPath, { readonly: false })
    if (!db) return false
    try {
      const released = db.transaction(() => holdsAreUntrusted(db) ? releaseUntrustedHolds(db) : null).immediate()
      if (released) log.info("content holds dropped after a build without holds wrote the store", { holds: released })
      return released === null
    } finally {
      db.close()
    }
  }) ?? false
}

/** One bounded step of the sweep, run by the store's writer: removes planned
 *  nodes for about `budgetMs` and at least one, and answers what it removed;
 *  no node says that the step has nothing left to remove. A node goes only
 *  while its hold is the planned one. The stager of that hold is gone for good,
 *  a proof would have retired the hold, and a new staging changed it. */
export function removeStagedContentStep(dbPath: string, nodes: readonly StaleHeldNode[], budgetMs = SWEEP_STEP_MS): RemovedContent {
  const db = openMaintenanceDb(dbPath, { readonly: false })
  if (!db) return { nodes: 0, bytes: 0 }
  try {
    const retireHold = db.query<unknown, [string, string, string, string]>("delete from in_flight where session_id = ? and kind = ? and key = ? and payload = ?")
    const removeNode = db.query<{ bytes: number }, [string, string]>("delete from tool_content where session_id = ? and sha256 = ? and session_content_node = 1 returning bytes")
    return db.transaction((): RemovedContent => {
      const deadline = performance.now() + budgetMs
      const removed = { nodes: 0, bytes: 0 }
      if (holdsAreUntrusted(db)) return removed
      for (const { sessionId, sha256, hold } of nodes) {
        if (retireHold.run(sessionId, CONTENT_HOLD_IN_FLIGHT_KIND, sha256, hold).changes === 0) continue
        removed.nodes += 1
        removed.bytes += removeNode.get(sessionId, sha256)?.bytes ?? 0
        if (performance.now() >= deadline) break
      }
      return removed
    }).immediate()
  } finally {
    db.close()
  }
}
