import type { EventStoreRuntime } from "../../../infra/substrate/store/event-store-effect.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../infra/substrate/store/event-store-types.js"
import type { AttachChildSessionProjection } from "../../module-contract/module-seams.js"
import type { WorkflowInterruption } from "../../session/conversation/turn-end-record.js"
import { WorkflowStartClosed, type WorkflowHosts, type WorkflowStartOptions } from "../../workflow-host/host-collection.js"
import { WorkflowPreflightError, type WorkflowRunner } from "../../workflow-host/runner-types.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { recordBackgroundFailure } from "../../../infra/diagnostics/operation-log.js"
import { dropHostedWorkflow, isHostedWorkflow, putHostedWorkflow } from "../../session/control/hosted-workflow-cell.js"

/** Holds each run through preflight, execution, durable acknowledgement, and disposal. */
export function createWorkflowHosts(input: {
  readonly runtime: EventStoreRuntime
  readonly projectionReader: AsyncEventStateReadSurface
  readonly writer: AsyncEventWriter
  readonly attachChildProjection: AttachChildSessionProjection
  /** An account service serves these hosts, so its next start continues each
   *  run that an exit cuts (`hosted-workflow-cell.ts`). */
  readonly served: boolean
}): WorkflowHosts {
  const hosts = new Map<string, WorkflowRunner>()
  const pending = new Map<string, Promise<void>>()
  const log = Log.create({ service: "workflow-hosts" })
  const settlements = new Map<string, Promise<void>>()
  const closing = new Map<string, { readonly cause: WorkflowInterruption; readonly closed: Promise<void> }>()
  let disposed = false
  const listeners = new Set<(workflowId: string) => void>()
  const changed = (id: string) => { for (const listener of listeners) listener(id) }
  async function remove(id: string, cause: WorkflowInterruption): Promise<void> {
    const existing = closing.get(id)
    if (existing) return existing.closed
    if (!hosts.has(id) && !pending.has(id)) return
    const close = (async () => {
      await pending.get(id)
      const host = hosts.get(id)
      if (!host) return
      const settlement = settlements.get(id)
      try {
        await host.abort(cause)
        await settlement
      } finally {
        // Settlement normally releases the host. If abort itself failed,
        // still dispose the host that this removal holds.
        if (hosts.has(id)) {
          try { await host.dispose() } finally { hosts.delete(id); changed(id) }
        }
      }
    })()
    closing.set(id, { cause, closed: close })
    try { await close } finally { closing.delete(id) }
  }
  async function start(
    id: string,
    prepare: () => WorkflowStartOptions | Promise<WorkflowStartOptions>,
    publish?: () => Promise<void>,
  ): Promise<string> {
    if (disposed) throw new Error("Workflow host collection is closed")
    if (pending.has(id) || hosts.has(id) || closing.has(id)) throw new Error(`Workflow ${id} already has a live or draining host`)
    const prepared = Promise.withResolvers<void>()
    pending.set(id, prepared.promise)
    let runner: WorkflowRunner | undefined
    let retireFailedStart = false
    function requireOpen() {
      const close = closing.get(id)
      if (close) throw new WorkflowStartClosed(id, close.cause)
    }
    try {
      changed(id)
      if (publish) {
        await publish()
        retireFailedStart = true
      }
      const options = await prepare()
      if (input.served && !publish && !await isHostedWorkflow(input.projectionReader, id)) {
        // An exit wake can outlive the fresh launch's reservation and its
        // refusal. It cannot create the duty that the launch retired.
        if (options.wake === "exit") return id
        retireFailedStart = true
        await putHostedWorkflow(input.writer, id)
      }
      const { createWorkflowRunner } = await import("../../workflow-host/execution/runner.js")
      requireOpen()
      const onCoreCompleted = options.onCoreCompleted
      const created = createWorkflowRunner({
        ...options, runtime: input.runtime, projectionReader: input.projectionReader,
        attachChildProjection: input.attachChildProjection,
        onCoreCompleted: onCoreCompleted ? (result) => onCoreCompleted(id, result) : undefined,
      })
      runner = created
      const failure = await runner.prepare()
      if (failure) throw new WorkflowPreflightError(failure)
      requireOpen()
      await options.onPrepared?.(await runner.readQueue())
      requireOpen()
      hosts.set(id, runner)
      const settlement = runner.run().then(
        (result) => options.onRunnerDone?.(id, result),
        (error: unknown) => options.onRunnerError?.(id, error),
      ).finally(async () => {
        try {
          try { await created.dispose() } finally {
            if (input.served && closing.get(id)?.cause !== "exit") await dropHostedWorkflow(input.writer, id)
          }
        } finally {
          hosts.delete(id)
          settlements.delete(id)
          changed(id)
        }
      })
      settlements.set(id, settlement)
      // The launch callback owns reporting. Disposal joins this same promise.
      void settlement.catch((error: unknown) => { recordBackgroundFailure(log, "workflow host settlement", { workflowId: id }, error) })
      return id
    } catch (error) {
      let cause: WorkflowInterruption | undefined
      try { await runner?.dispose() } finally {
        cause = closing.get(id)?.cause
        if (retireFailedStart && cause !== "exit") await dropHostedWorkflow(input.writer, id)
      }
      // A close after publication is not a refusal to prepare the run.
      if (cause !== undefined && (!publish || retireFailedStart)) throw new WorkflowStartClosed(id, cause)
      throw error
    } finally {
      pending.delete(id)
      prepared.resolve()
      changed(id)
    }
  }

  return {
    onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    start: (options) => start(options.sessionId, () => options),
    ...(input.served ? {
      startServedLaunch: (id, publish, prepare) => start(id, prepare, publish),
    } : {}),
    get: (id) => hosts.get(id),
    allIds: () => [...new Set([...hosts.keys(), ...pending.keys()])],
    isRunning: (id) => hosts.has(id) || pending.has(id),
    // A failed teardown is its remover's to report.
    async whenClosed(id) { await closing.get(id)?.closed.catch(() => {}) },
    async abort(id, by) {
      if (!hosts.has(id) && !pending.has(id)) return false
      await remove(id, by)
      return true
    },
    remove,
    async refreshDeps() { await Promise.all([...hosts.values()].map((host) => host.refreshDeps?.())) },
    async disposeAll(cause) {
      disposed = true
      const results = await Promise.allSettled([...new Set([...hosts.keys(), ...pending.keys()])].map((id) => remove(id, cause)))
      const errors = results.flatMap((result) => result.status === "rejected" ? [result.reason] : [])
      if (errors.length) throw new AggregateError(errors, "Workflow host disposal failed")
    },
  }
}
