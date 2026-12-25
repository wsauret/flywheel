import { DebugLog } from "../../../../infra/diagnostics/debug-log.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { durationMs } from "../../../../infra/diagnostics/operation-log.js"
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

  async function drain(): Promise<void> {
    if (running) return
    running = true
    try {
      for (;;) {
        const lane = nextLane()
        if (!lane) return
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
        // With work still queued, let the port deliver new requests before
        // selecting another transaction. With none, there is nothing to
        // select: the drain ends and the next request starts it again at once.
        // The yield is an immediate, not a timer: Bun clamps a zero timer to
        // about one millisecond, which capped a backlog near a thousand
        // requests per second while the worker sat mostly idle. Port messages
        // still arrive between transactions.
        if (!holdsWork("control") && !holdsWork("execution")) return
        await new Promise<void>((resolve) => { setImmediate(resolve) })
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
    close(): Promise<void> {
      closing = true
      if (!running) joined.resolve()
      return joined.promise
    },
  }
}

/** Queues each request that arrives on `port` on the lane it names, in the
 *  order the port delivers them, and answers each on the same port. A frame
 *  that does not decode, or whose operation does not belong to its lane, is
 *  dropped unanswered. */
export function serveProjectStatePort(port: MessagePort, service: Pick<ProjectStatePortService, "enqueue">): void {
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
        DebugLog.record({ type: "runtime.state.operation", payload: {
          operation: request.operation.kind === "execution.operation" ? request.operation.operation.kind : request.operation.kind,
          lane, ...timing, encodeMs, responseBytes: encoded.byteLength, outcome: served.result.kind,
        } })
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
 *  for the close while the service still opens. */
export async function runProjectStatePort(worker: WorkerSelf, init: { readonly port: MessagePort; readonly logBase: string }, open: () => Promise<ProjectStatePortService>): Promise<void> {
  const opening = Log.init({ dir: init.logBase }).then(open)
  worker.addEventListener("message", (event) => {
    if (typeof event.data === "object" && event.data !== null && "flywheel" in event.data && event.data.flywheel === "state.close") {
      void opening.then((service) => service.close()).then(
        () => encodeProjectStateClosed(null),
        (error: unknown) => encodeProjectStateClosed(error),
      ).then(async (closed) => {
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
  serveProjectStatePort(init.port, service)
}
