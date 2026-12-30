import { batch } from "solid-js"
import type { RuntimeConnection } from "../../../../../src/protocol/client/runtime/connection.js"
import { createReadRetry } from "../../../../../src/protocol/client/runtime/background-reads.js"
import { createCursorIntake, isLaneBreak } from "../../../../../src/protocol/client/runtime/cursor-intake.js"
import { READING, type Unanswered } from "../../../../../src/protocol/runtime/reading.js"
import { failedReading } from "../../../../../src/protocol/client/runtime/connection-failures.js"
import { rolesCursor, type RoleAssignmentView } from "../../../../../src/protocol/auth/role-protocol-types.js"
import type { RuntimePosition, RuntimeUiPatch } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { isGlobalRuntimeInvalidation } from "../../../../../src/protocol/rpc/runtime-invalidation.js"

/** Hears each view. `newer` is the read that runs or failed behind it, and is absent once the view answers. */
type RoleListener = (view: RoleAssignmentView | undefined, newer?: Unanswered) => void

interface HeldRoleReading {
  readonly view: RoleAssignmentView | undefined
  readonly listenerCount: number
  /** How many `keep` calls hold the reading. */
  keepers: number
  /** Whether a read on this lane covers the view, or will. */
  readonly current: boolean
  beginRefresh(): number
  /** Holds the view without its position, until the next read. */
  lapse(): void
  owns(generation: number): boolean
  applySnapshot(generation: number, view: RoleAssignmentView | undefined, position: RuntimePosition): void
  /** Whether the last read failed and no later one runs. */
  readonly failed: boolean
  /** Tells the subscribers why the read of `generation` failed. The last view stays. */
  fail(generation: number, cause: unknown): void
  accept(patch: RuntimeUiPatch): void
  subscribe(listener: RoleListener): () => void
  dispose(): void
}

export interface HeldRoles {
  get(sessionId: string): RoleAssignmentView | undefined
  /** Follows one session. A new subscriber reads at once what no read covers, or what the last read failed on. */
  subscribe(sessionId: string, listener: RoleListener): () => void
  /** Reads the sessions that hold no current reading, and keeps the readings
   *  without a subscriber until the release. */
  keep(sessionIds: readonly string[]): () => void
  accept(patch: RuntimeUiPatch): void
  /** Reads every subscribed reading again. A reading that is only kept holds
   *  its last view until a subscriber or another `keep` asks for it. */
  refresh(): void
  dispose(): void
}

/** Current role assignments for child surfaces. One ordered intake belongs to
 * each observed child, while initial and reconnect snapshots batch across all
 * observed children. The final subscriber or keeper releases the reading. */
export function createHeldRoles(options: {
  readonly connection: RuntimeConnection
}): HeldRoles {
  const readings = new Map<string, HeldRoleReading>()
  const pending = new Set<string>()
  let refreshQueued = false
  let disposed = false
  const failed = new Set<string>()
  const retry = createReadRetry(options.connection, "child roles", () => { void refreshBatch([...failed]) })

  function createReading(sessionId: string): HeldRoleReading {
    let view: RoleAssignmentView | undefined
    let newer: Unanswered | undefined = READING
    let generation = 0
    let current = false
    let retired = false
    const listeners = new Set<RoleListener>()
    const notify = (): void => {
      for (const listener of listeners) listener(view, newer)
    }
    const intake = createCursorIntake({
      cursor: rolesCursor(sessionId),
      onApply(patch) {
        if (patch.payload.kind === "roles.updated") view = patch.payload.roles
        else if (patch.payload.kind === "roles.removed") view = undefined
        else return
        notify()
      },
      onRecover() { void refreshBatch([sessionId]) },
    })
    return {
      get view() { return view },
      get listenerCount() { return listeners.size },
      keepers: 0,
      get current() { return current },
      lapse() {
        current = false
        generation += 1
        intake.reset()
      },
      beginRefresh() {
        current = true
        newer = READING
        intake.beginRead()
        return ++generation
      },
      owns(request) { return !retired && request === generation },
      applySnapshot(request, snapshotView, position) {
        if (retired || request !== generation) return
        view = snapshotView
        newer = undefined
        intake.seed(position)
        notify()
      },
      get failed() { return newer !== undefined && newer.kind !== "reading" },
      fail(request, cause) {
        if (retired || request !== generation) return
        newer = failedReading(cause)
        notify()
      },
      accept(patch) { if (!retired && current) intake.accept(patch) },
      subscribe(listener) {
        listeners.add(listener)
        listener(view, newer && READING)
        return () => { listeners.delete(listener) }
      },
      dispose() {
        retired = true
        generation += 1
        listeners.clear()
        intake.reset()
      },
    }
  }

  /** The session's reading, which reads unless it is current. */
  function demand(sessionId: string): HeldRoleReading {
    let reading = readings.get(sessionId)
    if (reading === undefined) readings.set(sessionId, reading = createReading(sessionId))
    if (!reading.current) scheduleRefresh(sessionId)
    return reading
  }

  function releaseUnused(sessionId: string, reading: HeldRoleReading): void {
    if (reading.listenerCount > 0 || reading.keepers > 0 || readings.get(sessionId) !== reading) return
    reading.dispose()
    readings.delete(sessionId)
    pending.delete(sessionId)
    failed.delete(sessionId)
    if (failed.size === 0) retry.succeeded()
  }

  function refresh(): void {
    if (disposed) return
    const shown: string[] = []
    for (const [sessionId, reading] of readings) {
      if (reading.listenerCount > 0) shown.push(sessionId)
      // A queued read goes out after this and covers its session.
      else if (!pending.has(sessionId)) reading.lapse()
    }
    void refreshBatch(shown)
  }

  function scheduleRefresh(sessionId: string): void {
    pending.add(sessionId)
    if (refreshQueued) return
    refreshQueued = true
    queueMicrotask(() => {
      refreshQueued = false
      const sessionIds = [...pending]
      pending.clear()
      void refreshBatch(sessionIds)
    })
  }

  async function refreshBatch(sessionIds: readonly string[]): Promise<void> {
    if (disposed) return
    const requests = sessionIds.flatMap((sessionId) => {
      const reading = readings.get(sessionId)
      return reading === undefined ? [] : [{ sessionId, reading, generation: reading.beginRefresh() }]
    })
    if (requests.length === 0) return
    try {
      const snapshot = await options.connection.query({ type: "roleSnapshot", sessionIds: requests.map(({ sessionId }) => sessionId) })
      const views = new Map(snapshot.views.map(({ sessionId, view }) => [sessionId, view ?? undefined]))
      batch(() => {
        for (const request of requests) {
          if (readings.get(request.sessionId) !== request.reading || !request.reading.owns(request.generation)) continue
          failed.delete(request.sessionId)
          request.reading.applySnapshot(request.generation, views.get(request.sessionId), snapshot.snapshotPosition)
        }
      })
      if (failed.size === 0) retry.succeeded()
    } catch (cause) {
      if (!disposed) {
        const current = requests.filter(request => readings.get(request.sessionId) === request.reading && request.reading.owns(request.generation))
        for (const request of current) failed.add(request.sessionId)
        if (current.length > 0) retry.failed(cause)
        batch(() => { for (const { reading, generation } of current) reading.fail(generation, cause) })
      }
    }
  }

  return {
    get: (sessionId) => readings.get(sessionId)?.view,
    subscribe(sessionId, listener) {
      if (disposed) return () => {}
      const reading = demand(sessionId)
      if (reading.failed) scheduleRefresh(sessionId)
      const unsubscribe = reading.subscribe(listener)
      return () => {
        unsubscribe()
        releaseUnused(sessionId, reading)
      }
    },
    keep(sessionIds) {
      if (disposed) return () => {}
      const kept = new Map(sessionIds.map((sessionId) => [sessionId, demand(sessionId)]))
      for (const reading of kept.values()) reading.keepers += 1
      return () => {
        for (const [sessionId, reading] of kept) {
          reading.keepers -= 1
          releaseUnused(sessionId, reading)
        }
        kept.clear()
      }
    },
    accept(patch) {
      if (disposed) return
      if (isGlobalRuntimeInvalidation(patch)) {
        // A lane break voids every reading; the next lane reads them.
        if (isLaneBreak(patch)) for (const reading of readings.values()) reading.accept(patch)
        else refresh()
        return
      }
      if (patch.cursor.scope !== "session" || patch.cursor.domain !== "roles") return
      readings.get(patch.cursor.sessionId)?.accept(patch)
    },
    refresh,
    dispose() {
      disposed = true
      retry.dispose()
      pending.clear()
      for (const reading of readings.values()) reading.dispose()
      readings.clear()
    },
  }
}
