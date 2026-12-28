import { DebugLog } from "../../../../infra/diagnostics/debug-log.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { durationMs } from "../../../../infra/diagnostics/operation-log.js"
import { coalesceRepeats, type RepeatCoalescer } from "../../../../infra/diagnostics/repeat-coalescer.js"
import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js"
import type { WorkerSelf } from "../../../../infra/process/workers/bun-worker-rpc.js"
import type { ProjectStateOperation } from "../project-state-operation.js"
import {
  decodeProjectStateRequest,
  encodeProjectStateClosed,
  encodeProjectStateResponse,
  operationUnits,
  PROJECT_STATE_MAX_BYTES,
  PROJECT_STATE_MAX_QUEUED_ITEMS,
  type ProjectStateAdmission,
  type ProjectStateLane,
  type ProjectStateResponse,
  type ProjectStateServed,
} from "../project-state-protocol.js"

interface QueueEntry {
  readonly queuedAt: number
  readonly onServed?: (timing: { queueWaitMs: number; serviceMs: number }) => void
  /** A client's operation, or the Worker's own background task. */
  readonly work: { readonly kind: "operation"; readonly operation: ProjectStateOperation } | { readonly kind: "task"; run(): Promise<void> }
  readonly admission: { readonly bytes: number; readonly units: number }
  readonly resolve: (served: ProjectStateServed) => void
}

interface LaneQueues {
  readonly control: QueueEntry[]
  readonly execution: QueueEntry[]
}

/** Work that runs one step at a time while neither lane holds work. */
interface IdleWork {
  /** One bounded step; answers whether it was the last. */
  step(): Promise<boolean>
  finish(completed: boolean): void
  fail(error: unknown): void
}

interface LaneTotals {
  readonly control: { items: number; bytes: number }
  readonly execution: { items: number; bytes: number }
}

export function createProjectStateScheduler(
  execute: (operation: ProjectStateOperation) => Promise<ProjectStateServed>,
  limits: { readonly maxQueuedItems?: number; readonly maxQueuedBytes?: number } = {},
) {
  const maxQueuedItems = limits.maxQueuedItems ?? PROJECT_STATE_MAX_QUEUED_ITEMS
  const maxQueuedBytes = limits.maxQueuedBytes ?? PROJECT_STATE_MAX_BYTES
  const queues: LaneQueues = { control: [], execution: [] }
  /** The Worker's own tasks of each lane, which run only while that lane
   *  holds no client item. They hold no client bytes and are bounded by the
   *  Worker's own work, so lane pressure never refuses them. */
  const background: LaneQueues = { control: [], execution: [] }
  const totals: LaneTotals = {
    control: { items: 0, bytes: 0 },
    execution: { items: 0, bytes: 0 },
  }
  /** The idle work that waits for its next step; unset while a step runs. */
  let idleWork: IdleWork | undefined
  let running = false
  let closing = false
  let lastLane: ProjectStateLane = "execution"
  const joined = Promise.withResolvers<void>()

  /** While both lanes hold work, they take turns; a lane alone drains. So
   *  each lane waits at most one transaction of the other. With control
   *  first, a continuous backlog of reads on the control lane starved a
   *  person's message commit on the execution lane for up to 89 s. */
  function nextLane(): ProjectStateLane | undefined {
    const other = lastLane === "control" ? "execution" : "control"
    if (holdsWork(other)) return other
    return holdsWork(lastLane) ? lastLane : undefined
  }

  function holdsWork(lane: ProjectStateLane): boolean {
    return queues[lane].length > 0 || background[lane].length > 0
  }

  async function runIdleStep(work: IdleWork): Promise<void> {
    idleWork = undefined
    try {
      if (await work.step()) work.finish(true)
      else if (closing) work.finish(false)
      else idleWork = work
    } catch (error) {
      work.fail(error)
    }
  }

  /** Lets the port deliver new requests before the next item is selected. The
   *  yield is an immediate, not a timer: Bun clamps a zero timer to about one
   *  millisecond, which capped a backlog near a thousand requests per second
   *  while the worker sat mostly idle. Port messages still arrive between
   *  transactions. */
  const yieldToPort = () => new Promise<void>((resolve) => { setImmediate(resolve) })

  async function drain(): Promise<void> {
    if (running) return
    running = true
    try {
      for (;;) {
        const lane = nextLane()
        if (!lane) {
          if (!idleWork) return
          await runIdleStep(idleWork)
          await yieldToPort()
          continue
        }
        lastLane = lane
        const entry = queues[lane].shift() ?? background[lane].shift()
        if (!entry) throw new Error(`project state ${lane} queue became empty before drain`)
        const startedAt = performance.now()
        let served: ProjectStateServed
        try {
          if (entry.work.kind === "operation") served = await execute(entry.work.operation)
          else {
            await entry.work.run()
            served = { result: { kind: "ok" } }
          }
        } catch (error) {
          served = { result: { kind: "failed", error: error instanceof Error ? error : new Error(errorMessage(error)) } }
        } finally {
          totals[lane].items -= entry.admission.units
          totals[lane].bytes -= entry.admission.bytes
        }
        entry.onServed?.({ queueWaitMs: Math.round((startedAt - entry.queuedAt) * 10) / 10, serviceMs: durationMs(startedAt) })
        entry.resolve(served)
        // With no work left there is nothing to select: the drain ends and the
        // next request starts it again at once.
        if (!holdsWork("control") && !holdsWork("execution") && !idleWork) return
        await yieldToPort()
      }
    } finally {
      running = false
      if (closing) joined.resolve()
    }
  }

  const closed = (): Promise<ProjectStateServed> => Promise.resolve({ result: { kind: "failed", error: new Error("project state scheduler closed") } })

  function push(queue: QueueEntry[], entry: Pick<QueueEntry, "work" | "admission" | "onServed">): Promise<ProjectStateServed> {
    return new Promise<ProjectStateServed>((resolve) => {
      queue.push({ ...entry, resolve, queuedAt: performance.now() })
      void drain()
    })
  }

  return {
    enqueue(lane: ProjectStateLane, operation: ProjectStateOperation, admission: ProjectStateAdmission, onServed?: QueueEntry["onServed"]): Promise<ProjectStateServed> {
      if (closing) return closed()
      const total = totals[lane]
      if (total.items + admission.units > maxQueuedItems || total.bytes + admission.bytes > maxQueuedBytes) {
        return Promise.resolve({ result: { kind: "refused", reason: "pressure" } })
      }
      total.items += admission.units
      total.bytes += admission.bytes
      return push(queues[lane], { work: { kind: "operation", operation }, admission, onServed })
    },
    /** Queues the Worker's own work behind every item of its lane, also the
     *  client items that arrive while it waits: it runs only when its lane
     *  holds no client item. It takes turns with work of the other lane and
     *  never runs beside another item. */
    schedule(lane: ProjectStateLane, run: () => Promise<void>): Promise<ProjectStateServed> {
      return closing ? closed() : push(background[lane], { work: { kind: "task", run }, admission: { bytes: 0, units: 0 } })
    },
    /** Runs `step` again and again until it answers true, each time only when
     *  neither lane holds work: every operation and every task of the Worker
     *  that waits runs before the next step, so each waits for at most the one
     *  step that runs. The first step runs in a later task. Resolves to
     *  whether the last step ran: a close starts no other step, and the result
     *  settles after the step that runs, or at once when none does. Rejects
     *  with the failure of a step, which also ends the work. One such work
     *  runs at a time. */
    whileIdle(step: () => Promise<boolean>): Promise<boolean> {
      if (closing) return Promise.resolve(false)
      return new Promise<boolean>((finish, fail) => {
        idleWork = { step, finish, fail }
        setImmediate(() => { void drain() })
      })
    },
    close(): Promise<void> {
      closing = true
      idleWork?.finish(false)
      idleWork = undefined
      if (!running) joined.resolve()
      return joined.promise
    },
  }
}

/** The time in the service, or in the queue, from which a request is slow. */
const SLOW_MS = 250
/** The first long wait of a lane, and the first failure of an operation on a
 *  lane, record in full; the ones after it in this window report once, as a
 *  count. A slow request makes every request behind it wait, and a store fault
 *  fails every request that meets it, so a record for each would repeat one
 *  condition (ARCH-RUNTIME-077). */
const REPEAT_WINDOW_MS = 60_000

/** One served request, as its `runtime.state.operation` record states it. */
interface ServedRequest {
  readonly operation: string
  readonly lane: ProjectStateLane
  readonly queueWaitMs: number
  readonly serviceMs: number
  readonly encodeMs: number
  readonly responseBytes: number
  readonly outcome: ProjectStateServed["result"]["kind"]
}

/** One occurrence of a condition that repeats. The coalescer marks the one
 *  that records in full. */
interface Occurrence {
  readonly request: ServedRequest
  recordsInFull: boolean
}

/** Whether this request opens the episode of `key`, and so records in full. */
function opens(repeats: RepeatCoalescer<Occurrence>, key: string, request: ServedRequest): boolean {
  const occurrence = { request, recordsInFull: false }
  repeats.observe(key, occurrence)
  return occurrence.recordsInFull
}

/** Records each request that the Worker of `role` serves. A slow request
 *  reaches the default level, and so do the first long wait of a lane and the
 *  first failure of an operation on a lane. The owner calls `end` when the
 *  service has closed, so that no count of the later ones is lost. */
function createRequestRecords(role: "state" | "read") {
  const counted = (payload: { readonly [field: string]: unknown }): void => {
    DebugLog.record({ type: "runtime.state.operation", notable: true, payload: { role, ...payload } })
  }
  /** By lane, the longest of the waits that its next count reports. The
   *  coalescer keeps only a sample of them. */
  const longestWaitMs = new Map<string, number>()
  const longWaits = coalesceRepeats<Occurrence>({
    windowMs: REPEAT_WINDOW_MS,
    first: (_lane, wait) => { wait.recordsInFull = true },
    repeated: (lane, { count, windowMs }) => {
      counted({ lane, count, longestWaitMs: longestWaitMs.get(lane), windowMs })
      longestWaitMs.delete(lane)
    },
  })
  const failures = coalesceRepeats<Occurrence>({
    windowMs: REPEAT_WINDOW_MS,
    first: (_key, failure) => { failure.recordsInFull = true },
    repeated: (_key, { count, events, windowMs }) => {
      // SAFETY: a count above zero holds its first occurrence.
      const { lane, operation } = events[0]!.request
      counted({ lane, operation, outcome: "failed", count, windowMs })
    },
  })

  function opensLongWaits(request: ServedRequest): boolean {
    const { lane, queueWaitMs } = request
    if (opens(longWaits, lane, request)) return true
    longestWaitMs.set(lane, Math.max(longestWaitMs.get(lane) ?? 0, queueWaitMs))
    return false
  }

  return {
    record(request: ServedRequest): void {
      const { lane, operation, queueWaitMs, serviceMs, outcome } = request
      const notable = outcome === "failed"
        ? opens(failures, `${lane} ${operation}`, request)
        : serviceMs >= SLOW_MS || (queueWaitMs >= SLOW_MS && opensLongWaits(request))
      DebugLog.record({ type: "runtime.state.operation", notable, payload: { role, ...request } })
    },
    end(): void {
      longWaits.end()
      failures.end()
    },
  }
}

/** Queues each request that arrives on `port` on the lane it names, in the
 *  order the port delivers them, answers each on the same port, and gives its
 *  timing and outcome to `record`. A frame that does not decode, or whose
 *  operation does not belong to its lane, is dropped unanswered. */
export function serveProjectStatePort(port: MessagePort, service: Pick<ProjectStatePortService, "enqueue">, record: (request: ServedRequest) => void): void {
  port.addEventListener("message", (event) => {
    const request = decodeProjectStateRequest(event.data)
    if (!request) return
    const { lane } = request
    let timing = { queueWaitMs: 0, serviceMs: 0 }
    void service.enqueue(lane, request.operation, { bytes: event.data.byteLength, units: operationUnits(request.operation) }, served => { timing = served }).then((served) => {
      const response: ProjectStateResponse = { id: request.id, ...served }
      // One outbound FIFO orders all commit notifications before their acknowledgements.
      try {
        const encodeStartedAt = performance.now()
        const encoded = encodeProjectStateResponse(response)
        const encodeMs = durationMs(encodeStartedAt)
        record({
          operation: request.operation.kind === "execution.operation" ? request.operation.operation.kind : request.operation.kind,
          lane, ...timing, encodeMs, responseBytes: encoded.byteLength, outcome: served.result.kind,
        })
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: MessagePort.postMessage has no target origin
        port.postMessage(encoded, [encoded.buffer])
      } catch (error) {
        throw new Error(`project state ${request.operation.kind} response failed: ${errorMessage(error)}`, { cause: error })
      }
    })
  })
  port.start()
}

/** What a Worker serves on its request port. */
interface ProjectStatePortService {
  enqueue: ReturnType<typeof createProjectStateScheduler>["enqueue"]
  /** Joins the queued work, then closes what the service owns. */
  close(): Promise<void>
}

/** Runs one Worker that serves `init.port` until its owner asks it to close,
 *  and reports the close to the owner. A start that fails is reported as the
 *  Worker's close, with its error. Bun gives the parent of an uncaught Worker
 *  exception only a formatted source excerpt, so a failure left to throw
 *  reaches the person as a code frame instead of its cause. An owner can ask
 *  for the close while the service still opens. `role` names the Worker in
 *  its request records. */
export async function runProjectStatePort(worker: WorkerSelf, init: { readonly port: MessagePort; readonly stateDir: ProjectStateDir; readonly role: "state" | "read" }, open: () => Promise<ProjectStatePortService>): Promise<void> {
  const records = createRequestRecords(init.role)
  const opening = Log.init({ stateDir: init.stateDir }).then(open)
  worker.addEventListener("message", (event) => {
    if (typeof event.data === "object" && event.data !== null && "flywheel" in event.data && event.data.flywheel === "state.close") {
      void opening.then((service) => service.close()).then(
        () => encodeProjectStateClosed(null),
        (error: unknown) => encodeProjectStateClosed(error),
      ).then(async (closed) => {
        records.end()
        await Log.closeGlobal()
        init.port.close()
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
        worker.postMessage(closed)
      })
    }
  })
  let service: ProjectStatePortService
  try {
    service = await opening
  } catch (error) {
    init.port.close()
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
    worker.postMessage(encodeProjectStateClosed(error))
    return
  }
  serveProjectStatePort(init.port, service, records.record)
}
