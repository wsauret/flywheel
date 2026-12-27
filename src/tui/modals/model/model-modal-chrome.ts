import { DEFAULT_ROLES } from "../../../orchestration/config/roles.js"
import { detectModelFamily } from "../../../infra/providers/llm/models/model-family.js"
import { slotDescription, slotLabel } from "../../../orchestration/config/models/role-selection.js"
import type { ModelAssignmentItem, ModelModalState } from "./model-modal-types.js"
import { MODAL_BACK_HINT } from "../../components/modal/modal-copy.js"
import { modalDisclosureAction, modalDisclosureHelp } from "../../components/modal/modal-disclosure.js"
import { canResetAssignments } from "./model-modal-helpers.js"
import { profileLabel, scopeBreadcrumbRoot, scopeContextLine } from "./model-modal-scope.js"
import { KERNEL_COMMAND_NAMES } from "../../../protocol/commands/command-names.js"

/** The screen heads with the name of the command that opens it, then whose
 *  models these are; a nested picker names its target after that. */
export function modalTitle(state: ModelModalState): string {
  if (state.view.kind === "models" && state.view.direct) return `${KERNEL_COMMAND_NAMES.effort}: ${state.view.displayLabel ?? DEFAULT_ROLES.chat.label}`
  const scope = state.profileOwned ? "Auth profile" : state.subagent ? "This subagent" : scopeBreadcrumbRoot(state.scope)
  const root = `${KERNEL_COMMAND_NAMES.model} › ${scope}`
  if (state.view.kind === "assignments") return root
  const slot = state.modelOptions[0]?.slot
  const label = state.view.displayLabel ?? (slot ? slotLabel(slot) : "Role")
  return `${root} › ${label} › Model`
}

export function contextLine(state: ModelModalState): string {
  const saved = state.savedModel ? `Saved: ${state.savedModel}` : ""
  const profile = state.auth ? `Profile: ${profileLabel(state.auth.profile)}` : ""
  const context = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ")
  if (state.profileOwned) return context(profile || "Changes apply to this auth profile.", saved)
  if (state.subagent) return context("Changes apply to this subagent only.", saved)
  if (state.scope === "workflow") return state.view.kind === "assignments" ? scopeContextLine(state.scope) : saved
  if (state.auth && state.scope === "defaults-and-session") {
    return context(`This session and new sessions using ${profileLabel(state.auth.profile)}.`, saved)
  }
  const direct = state.view.kind === "models" && state.view.direct
  const target = direct || (state.view.kind === "assignments" && !profile) ? scopeContextLine(state.scope) : ""
  return context(target, profile, saved, state.scopeRestriction)
}

/** The muted line under the list: what the selected role does, or the cache
 *  warning for an adjusted Anthropic model. Empty elsewhere, so the picker keeps its
 *  compact layout. */
export function descriptionLine(state: ModelModalState): string {
  if (state.view.kind === "models") {
    const row = state.modelOptions[state.cursor]
    if (!row || row.inherit || row.model === null || !state.pendingEfforts.has(row.model)) return ""
    return effortCacheWarning(row.model)
  }
  const items = state.assignmentItems
  const item = items[state.cursor]
  if (!item) return ""
  if (item.kind === "available") return `${item.target}. Choose models for an account.`
  if (item.kind === "assignment") return slotDescription(item.row.slot)
  return ""
}

/** Anthropic renders the thinking configuration into the prompt, so an effort
 *  change starts the prompt cache over and the next request re-pays the full
 *  prompt. Other providers key the cache on input bytes only. */
function effortCacheWarning(model: string | null): string {
  if (!model || detectModelFamily(model) !== "anthropic") return ""
  return "An effort change invalidates the Anthropic prompt cache."
}

/** The hint rows of the view. `offersFast` says whether they name the key of the Fast switch, by default while the
 *  highlighted model has the switch. */
export function modalHelpRows(state: ModelModalState, modalWidth: number, offersFast = state.modelOptions[state.cursor]?.fast !== undefined): readonly string[] {
  const compactForWidth = modalWidth <= 64
  // A workflow run's reset clears only the person's choices for the run.
  const resetWhat = state.scope === "workflow" ? "clear your choices" : `reset ${scopeBreadcrumbRoot(state.scope)}`
  const resetLabel = !canResetAssignments(state) ? "" : compactForWidth ? "ctrl+r reset" : `ctrl+r ${resetWhat}`
  const confirmResetLabel = `ctrl+r again ${resetWhat}`
  if (state.view.kind === "assignments") {
    const selected = state.assignmentItems[state.cursor]
    return actionHelpRows(state, selected?.kind === "available" ? "open" : "edit", resetLabel, confirmResetLabel, reviewerExpansionHelp(selected))
  }
  if (state.view.kind === "models") return [
    [compactForWidth ? "↑↓ move" : "↑↓ select", "←→ effort", offersFast ? "tab fast" : "", "enter confirm"].filter(Boolean).join(compactForWidth ? "  " : " · "),
    compactForWidth ? "home/end ends  pgup/pgdn page" : "home/end first/last · pgup/pgdn page",
    [state.query ? "bksp edit" : "bksp back", state.scopeToggleAvailable ? "ctrl+g scope" : "", "esc close"].filter(Boolean).join(compactForWidth ? "  " : " · "),
  ]
  return ["", ""]
}

function actionHelpRows(state: ModelModalState, action: string, resetLabel: string, confirmResetLabel: string, expansionHelp = ""): readonly [string, string] {
  const primary = state.confirmReset && resetLabel !== ""
    ? `${confirmResetLabel} · enter ${action}`
    : [`enter ${action}`, expansionHelp, resetLabel].filter(Boolean).join(" · ")
  return [primary, [MODAL_BACK_HINT, scopeHelp(state), "esc close"].filter(Boolean).join(" · ")]
}

function reviewerExpansionHelp(item: ModelAssignmentItem | undefined): string {
  if (item?.disclosure === undefined || modalDisclosureAction(item.disclosure, "enter") !== "primary") return ""
  return modalDisclosureHelp(item.disclosure)
}

function scopeHelp(state: ModelModalState): string {
  return state.scopeToggleAvailable ? "g scope" : ""
}

