import { MODULE_DOMAIN_BINDINGS } from "../../../../src/protocol/client/modules/module-domain.js"
import type { RuntimeConnection } from "../../../../src/protocol/client/runtime/connection.js"
import type { WorkflowDetail } from "../../../../src/protocol/modules/workflows.js"
import type { LoadedWorkflowView, WorkflowAgentLive } from "../../../../src/protocol/session/workflow-view-protocol-types.js"
import { hold, IDLE, shownOf, type Held } from "../../../../src/protocol/runtime/reading.js"
import { createWorkflowReadings } from "../../../../src/protocol/client/work/workflow/workflow-readings.js"
import { WORKFLOW_SURFACE_DOMAINS, workflowSurfaceReads, type WorkflowSurface } from "../../../../src/protocol/client/work/workflow/workflow-surface.js"

export interface WorkflowReading {
  readonly detail: WorkflowDetail | undefined
  /** The run's plan. A ready null means that the runtime has none. */
  readonly plan: Held<LoadedWorkflowView | null>
  readonly live: readonly WorkflowAgentLive[]
}

/** What a surface shows before any answer. */
export const NO_READING: WorkflowReading = { detail: undefined, plan: IDLE, live: [] }

/** The plan to draw, or undefined while there is none. */
export const planOf = (reading: WorkflowReading): LoadedWorkflowView | undefined => shownOf(reading.plan) ?? undefined

/** Releases a resident subscriber, or changes its read demand without losing loaded values. */
export interface WorkflowInspectionSubscription {
  (): void
  update(surface: WorkflowSurface): void
}

type Domain = (typeof WORKFLOW_SURFACE_DOMAINS)[number]

/** One surface's reading over the shared workflow readings. A surface follows
 *  the domains that it demands. A domain whose demand ended keeps the value
 *  that the surface last showed. */
export function createWorkflowInspections(client: Pick<RuntimeConnection, "query" | "subscribe" | "onLane">) {
  const readings = {
    detail: createWorkflowReadings({ binding: MODULE_DOMAIN_BINDINGS.workflow_detail, client }),
    view: createWorkflowReadings({ binding: MODULE_DOMAIN_BINDINGS.workflow_view, client }),
    live: createWorkflowReadings({ binding: MODULE_DOMAIN_BINDINGS.workflow_live, client }),
  }
  const subscribers = new Map<string, Set<(domain: Domain) => void>>()
  for (const domain of WORKFLOW_SURFACE_DOMAINS) {
    readings[domain].onChange((workflowId) => { for (const changed of subscribers.get(workflowId) ?? []) changed(domain) })
  }

  /** `reading` with the domain's kept value, or as it is before the first answer. */
  function withDomain(reading: WorkflowReading, workflowId: string, domain: Domain): WorkflowReading {
    if (domain === "view") {
      const plan = hold(reading.plan, workflowId, readings.view.reading(workflowId))
      return plan === reading.plan ? reading : { ...reading, plan }
    }
    if (readings[domain].view(workflowId) === undefined) return reading
    switch (domain) {
      case "detail": return { ...reading, detail: readings.detail.view(workflowId) ?? undefined }
      case "live": return { ...reading, live: readings.live.view(workflowId)?.agents ?? [] }
    }
  }

  return {
    readings,
    subscribe(workflowId: string, listener: (reading: WorkflowReading) => void, surface: WorkflowSurface = { kind: "page" }): WorkflowInspectionSubscription {
      const holds = new Map<Domain, { release(): void }>()
      let reading = NO_READING
      function demand(next: WorkflowSurface): void {
        const reads = workflowSurfaceReads(next)
        for (const domain of WORKFLOW_SURFACE_DOMAINS) {
          if (!reads[domain]) {
            holds.get(domain)?.release()
            holds.delete(domain)
          } else if (!holds.has(domain)) {
            holds.set(domain, readings[domain].retain(workflowId))
            reading = withDomain(reading, workflowId, domain)
          }
        }
        listener(reading)
      }
      const changed = (domain: Domain): void => {
        if (!holds.has(domain)) return
        reading = withDomain(reading, workflowId, domain)
        listener(reading)
      }
      const watching = subscribers.get(workflowId) ?? new Set()
      subscribers.set(workflowId, watching)
      watching.add(changed)
      demand(surface)
      const release = () => {
        watching.delete(changed)
        if (watching.size === 0 && subscribers.get(workflowId) === watching) subscribers.delete(workflowId)
        for (const held of holds.values()) held.release()
        holds.clear()
      }
      return Object.assign(release, { update: demand })
    },
    dispose() {
      for (const domain of WORKFLOW_SURFACE_DOMAINS) readings[domain].dispose()
      subscribers.clear()
    },
  }
}
