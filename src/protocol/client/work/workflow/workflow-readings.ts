import type { AttachedRuntimeClient } from "../../../runtime/app-service-types.js"
import type { ProtocolModuleWorkflowDomain } from "../../../modules.js"
import type { RuntimeUiPatchPayload } from "../../../runtime/runtime-ui-protocol-types.js"
import { isGlobalRuntimeInvalidation } from "../../../rpc/runtime-invalidation.js"
import type { ModuleDomainBinding, ModuleDomainSnapshot } from "../../modules/module-domain.js"
import { createFamilyIntake } from "../../runtime/family-intake.js"

/** How many workflows that no surface shows keep their reading. */
const KEPT_WORKFLOWS = 32

/** One workflow-scoped domain's readings, by workflow id (ARCH-PROTOCOL-081).
 *
 *  The runtime sends every client the patches of every workflow, so a reading
 *  that outlives its last surface costs no request: it takes its own patches
 *  and the next surface shows it at once. One ordered intake routes each patch
 *  to its workflow, so the cost of a patch does not grow with the readings.
 *
 *  A lost position, at a new lane or after an overflow, ends what a reading
 *  can prove. The shown workflows read again at once. Any other keeps its last
 *  value and takes no patch until `retain` or `prepare` reads it again. */
export interface WorkflowReadings<View> {
  /** The kept value: null when the runtime answered that it has none, and
   *  undefined before the first answer and after the reading was dropped. */
  view(workflowId: string): View | null | undefined
  /** Shows the workflow until the release: reads it unless its reading is
   *  current, and never drops it. */
  retain(workflowId: string): { release(): void }
  /** Reads a workflow that no surface shows yet, unless its reading is
   *  current, and makes it the most recently used one. */
  prepare(workflowId: string): void
  /** Calls `listener` after a workflow's value changed or was dropped. */
  onChange(listener: (workflowId: string) => void): () => void
  dispose(): void
}

interface Reading<View> {
  holds: number
  /** Whether a read on this lane covers the value, so its patches apply. */
  current: boolean
  view: View | null | undefined
}

export function createWorkflowReadings<View>(options: {
  readonly binding: ModuleDomainBinding<ProtocolModuleWorkflowDomain, "workflow", RuntimeUiPatchPayload, View>
  readonly client: Pick<AttachedRuntimeClient, "query" | "subscribe" | "onLane">
}): WorkflowReadings<View> {
  const { binding, client } = options
  const readings = new Map<string, Reading<View>>()
  /** The kept workflows that no surface shows, least recently used first. */
  const unshown = new Set<string>()
  const listeners = new Set<(workflowId: string) => void>()

  const shown = (): string[] => [...readings].flatMap(([id, { holds }]) => holds > 0 ? [id] : [])
  const changed = (id: string): void => { for (const listener of listeners) listener(id) }
  function losePosition(): void {
    for (const reading of readings.values()) reading.current = reading.holds > 0
  }

  const intake = createFamilyIntake<string, ModuleDomainSnapshot<View>>({
    lanes: client,
    readTransport: client,
    label: binding.domain,
    scopeKey: (id) => id,
    onEvent(event) {
      if (event.type === "patch" && isGlobalRuntimeInvalidation(event.patch)) losePosition()
    },
    onConnected() {
      losePosition()
      for (const id of shown()) read(id)
    },
    globalRecoveryScopes: shown,
    accept({ cursor }) {
      return cursor.scope === "workflow" && cursor.domain === binding.domain && readings.get(cursor.workflowId)?.current === true
        ? { cursor, scope: cursor.workflowId } : null
    },
    loadSnapshot: (id) => binding.read(client, id),
    applySnapshot(snapshot, id) {
      write(id, snapshot.view)
      return { snapshotPosition: snapshot.snapshotPosition, cursors: [binding.cursor(id)] }
    },
    applyPayload({ payload }, { scope: id }) {
      if (binding.isPayload(payload)) write(id, binding.payloadView(payload, readings.get(id)?.view ?? undefined))
    },
  })

  function write(id: string, view: View | null): void {
    const reading = readings.get(id)
    if (reading === undefined) return
    reading.view = view
    changed(id)
  }

  /** The intake owns the retry of a failed read, and the next lane reads
   *  again what was lost with this one. */
  function read(id: string): void { void intake.resnapshot(id).catch(() => {}) }

  function currentReading(id: string): Reading<View> {
    let reading = readings.get(id)
    if (reading === undefined) readings.set(id, reading = { holds: 0, current: false, view: undefined })
    if (!reading.current) {
      reading.current = true
      read(id)
    }
    return reading
  }

  /** Marks a workflow that no surface shows as the most recently used one,
   *  and drops the least recently used one beyond the bound. */
  function keep(id: string): void {
    unshown.delete(id)
    unshown.add(id)
    const [oldest] = unshown
    if (unshown.size <= KEPT_WORKFLOWS || oldest === undefined) return
    unshown.delete(oldest)
    readings.delete(oldest)
    intake.cancelSnapshot(oldest)
    intake.release(binding.cursor(oldest))
    changed(oldest)
  }

  return {
    view: (id) => readings.get(id)?.view,
    retain(id) {
      const reading = currentReading(id)
      reading.holds++
      unshown.delete(id)
      let released = false
      return {
        release() {
          if (released) return
          released = true
          if (--reading.holds === 0) keep(id)
        },
      }
    },
    prepare(id) {
      if (currentReading(id).holds === 0) keep(id)
    },
    onChange(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    dispose() {
      listeners.clear()
      intake.dispose()
    },
  }
}
