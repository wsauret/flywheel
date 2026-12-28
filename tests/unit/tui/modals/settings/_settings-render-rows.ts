import type { SettingsRow } from "../../../../../src/tui/modals/settings/settings-modal-types.js"

export const noOp = (): void => {}

export function cycle(id: string, label: string, value: string, warning = false): Extract<SettingsRow, { kind: "cycle" }> {
  return { kind: "cycle", id, label, value: () => value, ...(warning ? { warning: "This value is invalid, so the default is in force." } : {}), onActivate: noOp, onStep: noOp }
}

export function unavailableCycle(id: string, label: string, reason: string): SettingsRow {
  return { kind: "cycle", id, label, value: () => "ON", description: "hidden while unavailable", unavailableReason: () => reason, onActivate: noOp }
}

export function editRow(id: string, label: string, value: string): SettingsRow {
  return {
    kind: "edit",
    id,
    label,
    value: () => value,
    edit: { hint: "hint", current: () => value, initialDraft: () => "", submit: () => ({ ok: true }) },
  }
}

export const ALL_KINDS: SettingsRow[] = [
  { ...cycle("thinking", "Show thinking", "On"), valueTone: () => "primary" },
  { ...cycle("build", "Show build", "Off"), valueTone: () => "textMuted" },
  unavailableCycle("updates", "Automatic updates", "The runtime has not published its update status yet"),
  cycle("diff", "Diff colors", "Theme"),
  { ...cycle("workflows", "Workflows", "Ask first"), valueTone: () => "primary" },
  editRow("threshold", "Auto compact at", "300k"),
  { kind: "action", id: "font", label: "Font", value: () => "Installed", onActivate: noOp },
  { kind: "picker", id: "theme", label: "Theme", value: () => "flywheel", onActivate: noOp },
  {
    kind: "multiselect",
    id: "skills",
    label: "Skills",
    value: () => "2 on",
    options: () => [],
    selectedIds: () => [],
    onToggle: noOp,
  },
  { kind: "navigation", id: "models", label: "Models", onActivate: noOp },
]
