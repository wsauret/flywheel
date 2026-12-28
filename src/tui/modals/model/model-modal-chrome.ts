import { wrapHints } from "../../terminal/hint-lines.js"
import { modalCopyLimit } from "../../components/modal/modal-copy.js"
import { DEFAULT_ROLES } from "../../../orchestration/config/roles.js"
import { detectModelFamily } from "../../../infra/providers/llm/models/model-family.js"
import { slotDescription, slotLabel } from "../../../orchestration/config/models/role-selection.js"
import type { ModelAssignmentItem, ModelModalState } from "./model-modal-types.js"
import { modalDisclosureAction, modalDisclosureHelp } from "../../components/modal/modal-disclosure.js"
import { canResetAssignments } from "./model-modal-helpers.js"
import { modelScopeNote } from "../../../protocol/client/format.js"
import { scopeBreadcrumbRoot, scopeContextLine } from "./model-modal-scope.js"
import { KERNEL_COMMAND_NAMES } from "../../../protocol/commands/command-names.js"

/** The screen heads with the name of the command that opens it, then whose
 *  models these are; a nested picker names its target after that. */
export function modalTitle(state: ModelModalState): string {
  if (state.view.kind === "models" && state.view.direct) return `${KERNEL_COMMAND_NAMES.effort}: ${state.view.displayLabel ?? DEFAULT_ROLES.chat.label}`
  const scope = state.profileOwned ? "Profile" : state.subagent ? "This subagent" : scopeBreadcrumbRoot(state.scope)
  const root = `${KERNEL_COMMAND_NAMES.model} › ${scope}`
  if (state.view.kind === "assignments") return state.scope === "workflow" ? root : KERNEL_COMMAND_NAMES.model
  const slot = state.modelOptions[0]?.slot
  const label = state.view.displayLabel ?? (slot ? slotLabel(slot) : "Role")
  return `${root} › ${label}`
}

export function contextLine(state: ModelModalState): string {
  const saved = state.savedModel ? `Saved: ${state.savedModel}` : ""
  const context = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ")
  const profile = state.auth?.profile
  const named = profile && profile.availableProfiles.length > 1
  const direct = state.view.kind === "models" && state.view.direct
  if (state.profileOwned) return context(named || direct ? `${modelScopeNote("profile", profile)}.` : "", saved)
  if (state.subagent) return context("Changes apply to this subagent only.", saved)
  if (state.scope === "workflow") return state.view.kind === "assignments" ? scopeContextLine(state.scope) : saved
  if (state.view.kind === "models" && named && state.scope !== "session") {
    return context(`${modelScopeNote(state.scope, profile)}.`, saved, state.scopeRestriction)
  }
  const target = direct || (state.view.kind === "assignments" && !state.scopeChoices) ? scopeContextLine(state.scope) : ""
  return context(target, saved, state.scopeRestriction)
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
  if (item.kind === "available") return "Choose models for an account."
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
  if (state.view.kind === "assignments") {
    const selected = state.assignmentItems[state.cursor]
    if (state.confirmReset && canResetAssignments(state)) {
      const action = state.scope === "workflow" ? "clear your choices" : `reset ${scopeBreadcrumbRoot(state.scope)}`
      return [`ctrl+r again ${action}`, "esc close"]
    }
    const hints = [
      selected?.kind === "available" ? "enter open" : "enter edit",
      reviewerExpansionHelp(selected),
      canResetAssignments(state) ? "ctrl+r reset" : "",
      state.scopeToggleAvailable ? "g scope" : "",
      "esc close",
    ]
    return wrapHints(hints.filter(Boolean), modalCopyLimit(modalWidth))
  }
  return [
    [compactForWidth ? "↑↓ move" : "↑↓ select", "←→ effort", offersFast ? "tab fast" : "", "enter confirm"].filter(Boolean).join(" · "),
    [state.query ? "bksp edit" : "bksp back", state.scopeToggleAvailable ? "ctrl+g scope" : "", "esc close"].filter(Boolean).join(" · "),
  ]
}

function reviewerExpansionHelp(item: ModelAssignmentItem | undefined): string {
  if (item?.disclosure === undefined || modalDisclosureAction(item.disclosure, "enter") !== "primary") return ""
  return modalDisclosureHelp(item.disclosure)
}
