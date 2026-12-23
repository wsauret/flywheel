import type { AgentGroupBlock } from "../../../../infra/substrate/events/output-blocks.js"
import { agentGroupInFlight } from "../agent-group-summary.js"

export type WorkflowSurface =
  | { readonly kind: "page" }
  /** A run's model settings, which follow its detail: its choices and the
   *  auth of its profile. */
  | { readonly kind: "settings" }
  | { readonly kind: "card"; readonly status: AgentGroupBlock["status"]; readonly hasChoices: boolean; readonly agentModels?: boolean }

/** Which workflow domains a surface reads. */
export interface WorkflowSurfaceReads {
  readonly view: boolean
  readonly detail: boolean
  readonly live: boolean
}

export const WORKFLOW_SURFACE_DOMAINS = ["detail", "view", "live"] as const satisfies readonly (keyof WorkflowSurfaceReads)[]

/** Read demand is shared by terminal, browser, and phone surfaces. */
export function workflowSurfaceReads(surface: WorkflowSurface): WorkflowSurfaceReads {
  if (surface.kind === "page") return { view: true, detail: true, live: true }
  if (surface.kind === "settings") return { view: false, detail: true, live: false }
  const follows = agentGroupInFlight(surface) || surface.hasChoices
  // Failed agents can resume. Completed runs and parent-stopped calls cannot.
  const detail = surface.status !== "completed" && surface.status !== "stopped" && surface.status !== "cancelled"
  return { view: follows || surface.agentModels === true, detail, live: follows }
}
