import type { TuiTheme } from "../../context/theme/tui-theme.js"
import type { ModelModalState } from "./model-modal-types.js"

export type ModelModalScope = ModelModalState["scope"]

export function scopeSaveToast(scope: ModelModalScope, label: string, mirroredToTab = false): string {
  if (scope === "session") return `Updated ${label} for this tab`
  if (scope === "workflow") return `Updated ${label} for this workflow`
  return mirroredToTab
    ? `Updated ${label} default for new sessions and this tab`
    : `Updated ${label} default for new sessions`
}

export function scopeBreadcrumbRoot(scope: ModelModalScope): string {
  return scope === "defaults" ? "New session defaults" : scope === "workflow" ? "This workflow" : "This tab"
}

export function scopeContextLine(scope: ModelModalScope, tabOpen = false): string {
  if (scope === "session") return "Changes apply to this tab only."
  if (scope === "workflow") return "Agents start on these. Running agents that inherit switch on their next request."
  return tabOpen
    ? "New sessions and this tab; other tabs keep their models."
    : "New sessions only; open tabs keep their models."
}

export function scopeHelpHint(scope: ModelModalScope): string {
  return scope === "defaults" ? "g this tab" : "g defaults"
}

export function scopeChromeColor(scope: ModelModalScope, theme: Pick<TuiTheme, "primary" | "warning">): TuiTheme["primary"] {
  return scope === "defaults" ? theme.warning : theme.primary
}
