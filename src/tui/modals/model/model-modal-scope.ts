import { WORKFLOW_MODEL_CONTEXT } from "../../../protocol/client/work/workflow/workflow-model-settings.js"
import type { ModelModalState } from "./model-modal-types.js"
import { settingScopeMark } from "../../../protocol/client/format.js"

export type ModelModalScope = ModelModalState["scope"]

export function scopeSaveToast(scope: ModelModalScope, label: string, mirrored = false): string {
  if (scope === "session") return `Updated ${label} for this session`
  if (scope === "workflow") return `Updated ${label} for this workflow`
  if (scope === "defaults-and-session" && mirrored) return `Updated ${label} for this session and new sessions`
  return `Updated ${label} for new sessions`
}

export function scopeBreadcrumbRoot(scope: ModelModalScope): string {
  return scope === "workflow" ? "This workflow" : `${settingScopeMark("chat", { profile: undefined, project: undefined }, scope)}`
}

export function scopeContextLine(scope: ModelModalScope, _tabOpen = false): string {
  if (scope === "workflow") return WORKFLOW_MODEL_CONTEXT
  if (scope === "defaults-and-session") return "This session and new sessions."
  return `${scopeBreadcrumbRoot(scope)} only.`
}
