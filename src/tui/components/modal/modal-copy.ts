const MODAL_FRAME_CHROME_WIDTH = 6

export const MODAL_FRAME_WIDTHS = {
  auth: 66,
  background: 96,
  commands: 96,
  header: 66,
  help: 72,
  instructions: 140,
  model: 66,
  profile: 44,
  projects: 140,
  settings: 80,
  status: 88,
  theme: 44,
  usage: 36,
} as const

export const modalCopyLimit = (frameWidth: number): number => frameWidth - MODAL_FRAME_CHROME_WIDTH

export const SUBSCRIPTION_SPEND_CONSENT_COPY = {
  prepaidWarning: "Prepaid credits can run out. Auto-reload may buy more.",
  questionTitle: "Allow paid use in Flywheel",
  questionRule: "Flywheel keeps paid use off until you allow it here. Modes you leave unticked stay off.",
  questionControls: "↑↓ choose · space toggle · enter continue",
  questionClose: "esc continue",
  answerFailed: "Flywheel could not record your answer for the modes you left unticked. They stay off, and Flywheel will ask again.",
  mutationFeedback: {
    stale: "Subscription capacity changed. Review the current modes.",
    staleUnavailable: "Subscription capacity changed. Reopen this account.",
    contention: "Another update is in progress. Try again.",
    invalidEnvelope: "Subscription modes changed. Reopen this account.",
    storageFailure: "Could not save subscription consent. Check storage.",
    dispatchFailure: "Could not save subscription consent. Check connection.",
  },
} as const

/** The hint for the left arrow that returns to the previous view. Every
 *  modal names it in these words, so one action has one glyph. */
const MODAL_BACK_HINT = "← back"

/** The keys of the Agents tab. The highlighted row contributes only what it admits. */
export function agentsFooter(row?: { readonly stops: boolean } | { readonly more: string }): string {
  const hints = row === undefined ? [] : "more" in row ? [`enter ${row.more.toLowerCase()}`]
    : ["enter open", ...(row.stops ? ["x cancel"] : []), "c show in conversation"]
  return [...hints, "tab commands", "↑↓ move", "esc close"].join(" · ")
}

/** The keys of the Commands tab, as {@link agentsFooter} states those of the other. */
export function commandsFooter(row?: { readonly stops: boolean; readonly output: boolean }): string {
  const hints = row === undefined ? [] : ["enter show in conversation", ...(row.output ? ["space output"] : []), ...(row.stops ? ["x stop"] : [])]
  return [...hints, "tab agents", "↑↓ move", "esc close"].join(" · ")
}

export const MODAL_CONTROL_COPY = {
  background: [agentsFooter({ stops: true }), commandsFooter({ stops: true, output: true })],
  commands: ["enter select · ↑↓ navigate · type to filter · esc close", "type to filter · esc close"],
  header: {
    reading: "space add/remove · ←→ move · ↑↓ select · esc close",
    tabs: "←→ fewer or more tabs · ↑↓ select · esc close",
    reset: "space reset · ↑↓ select · esc close",
  },
  instructions: [`space on/off · ↑↓ select · pageup/pagedown text · ${MODAL_BACK_HINT} · esc close`],
  help: ["↑↓ scroll · pageup/pagedown page · esc close"],
  profileDeletion: "←→ choose · enter select · esc back",
  profile: ["enter select · ↑↓ navigate", `${MODAL_BACK_HINT} · esc close`],
  projects: {
    question: "←→ choose · enter select · esc back",
    folder: "enter continue · esc back",
    none: "Type to search · esc close",
  },
  settings: {
    topics: "enter open · ↑↓ navigate · esc close",
    select: "enter select · ↑↓ navigate · esc close",
    list: "enter select · ←→ change · ↑↓ navigate · esc close",
    groupSelect: "enter select · ↑↓ move · backspace back · esc close",
    group: "enter select · ←→ change · ↑↓ move · backspace back · esc close",
    empty: "backspace edit · esc close",
    emptyTopic: "backspace back · esc close",
    multiselect: `space/enter toggle · ↑↓ navigate · ${MODAL_BACK_HINT} · esc close`,
    singleSelect: `enter select · ↑↓ navigate · ${MODAL_BACK_HINT} · esc close`,
    edit: "enter/esc done · tab back",
    action: "enter continue · esc back",
    confirmation: "←→ choose · enter select · esc close",
  },
  status: ["↑↓ highlight · enter select · c copy · esc close"],
  theme: ["↑↓ change · esc close"],
} as const

export const AUTH_CONTROL_COPY = {
  navigation: `${MODAL_BACK_HINT} · esc close`,
  environmentProfile: "FLYWHEEL_AUTH_PROFILE locks profile changes",
  modelSelection: "type search · ctrl+d deselect all · space/enter toggle",
  modelSelectionNavigation: `↑↓ navigate · ${MODAL_BACK_HINT} · esc close`,
  save: "enter save · esc cancel",
  add: "enter add · esc cancel",
  addKey: `enter add · ${MODAL_BACK_HINT} · esc cancel`,
  done: "enter/esc done · tab back",
  continue: "enter continue · esc cancel",
  deviceCode: `c copy code · ${MODAL_BACK_HINT} · esc cancel`,
  browser: `${MODAL_BACK_HINT} · esc cancel`,
  browserCode: `enter finish login · ${MODAL_BACK_HINT} · esc cancel`,
  replaceKeyActions: `r replace key · d disconnect · ${MODAL_BACK_HINT}`,
  providerSettingsActions: `r reconnect · d disconnect · ${MODAL_BACK_HINT}`,
  keylessProviderSettingsActions: MODAL_BACK_HINT,
} as const

export const AUTH_LIST_ACTION_COPY = [
  "→ switch · n new · r rename · d delete",
  "→ switch · n new · r rename",
  "enter provider settings · r rename · d disconnect · a add",
  "enter provider settings · r rename · d disconnect · a add",
  "r rename · d disconnect · a add",
  "enter connect",
  "enter show error",
  "enter provider settings · d disconnect · a add",
  "enter provider settings · d disconnect · a add",
  "d disconnect · a add",
  "enter provider settings · a add",
  "enter connect · a add",
  "enter settings · r replace key · d disconnect",
  "d disconnect",
  "enter provider settings",
  "enter provider settings · d remove",
  "enter add",
  "enter show error · d remove",
  "enter connect · d remove",
] as const

export const SESSION_CONTROL_COPY = [
  "tab switch field · enter rename · esc cancel",
] as const
