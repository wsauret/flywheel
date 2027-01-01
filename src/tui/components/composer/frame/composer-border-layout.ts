import type { AgentsHeader } from "../../../../protocol/client/work/background-index.js"
import type { ModuleComposerStatus } from "../../../../protocol/protocol-module.js"
import { agentsCountText } from "../../chrome/agents-count.js"
import { reservedStatusWidth } from "../../activity/spinner-status-animation.js"
import { keyHintPlainText, PROMPT_LABEL_SEPARATOR, type KeyHintSpec } from "./key-hint-row-state.js"

/** The border renderer pads a label with one space per side and shows it only
 *  strictly inside the corner-to-corner rule (border-content.ts), so a plain
 *  label fits when its width is at most terminalWidth - 5: two corners, two
 *  padding spaces, and one rule cell. Reserving less selects a hint level the
 *  renderer then suppresses entirely instead of degrading. */
const BORDER_LABEL_MARGIN = 5

/** Complete label width, including separately styled metadata. */
function composerStatusText(label: ModuleComposerStatus): string {
  return label.suffix ? `${label.text} ${label.suffix.text}` : label.text
}

/** The label that names how many other chats need the person, by a question
 *  or by a stop that the person has not read, or none when no other chat does. */
export function needsYouCountLabel(count: number): string | undefined {
  if (count <= 0) return undefined
  return count === 1 ? "1 needs you" : `${count} need you`
}

/** The label that counts the commands that run, or none while no command runs (PI-INTERACTION-314). */
function runningCommandsLabel(count: number): string | undefined {
  if (count <= 0) return undefined
  return count === 1 ? "1 command" : `${count} commands`
}

export interface ComposerBorderLayoutInput {
  terminalWidth: number
  agents?: AgentsHeader | undefined
  /** How many commands run. */
  runningCommands?: number
  /** How many lines of a watch are unread, which the status names. */
  unreadWatchLines?: number
  modelLabel: string | undefined
  update: ComposerBorderUpdate | undefined
  composerStatus?: readonly ModuleComposerStatus[]
  /** How many listed chats other than the one in front need the person. */
  needsYouCount?: number
  /** esc cancel while a question is pending; dropped only as the last resort. */
  primaryHints: readonly KeyHintSpec[]
  showGlobalHints: boolean
  activeSessionCount: number
  /** ctrl+r resume, present only while the foreground session admits Resume
   *  and no turn runs. */
  resumeHint: KeyHintSpec | undefined
  /** ctrl+n / ctrl+w tab verbs: the persistent tab-is-session teaching surface. */
  newHint: KeyHintSpec | undefined
  closeHint: KeyHintSpec | undefined
  /** The tab.next chord; shown only while two or more tabs are open. */
  switchHint: KeyHintSpec
  sessionsHint: KeyHintSpec | undefined
}

export interface ComposerBorderLayout {
  agents?: AgentsHeader | undefined
  /** Says how many commands run; it opens the Commands tab. */
  commandsLabel?: string
  modelLabel: string | undefined
  update: ComposerBorderUpdate | undefined
  composerStatus?: readonly ModuleComposerStatus[]
  /** Says how many other chats need the person; it opens the Sessions list. */
  needsYouLabel?: string
  hints: readonly KeyHintSpec[]
  /** When present, the trailing hint becomes the clickable sessions target. */
  sessionsClickHint: KeyHintSpec | null
}

export interface ComposerBorderUpdate {
  readonly label: string
  readonly tone: "error" | "success"
}

/** The labels that fit on the top-right border. The counts of working agents and of running commands are
 *  the way to them, so they take width first, in that order. The workspace update alert takes priority over the
 *  model label, and a count that asks for the person over the module labels, which repeat surface information. */
export function composerTopLabels(input: Pick<ComposerBorderLayoutInput, "terminalWidth" | "agents" | "runningCommands" | "modelLabel" | "update" | "composerStatus" | "needsYouCount">) {
  const contentWidth = Math.max(0, input.terminalWidth - BORDER_LABEL_MARGIN)
  let used = 0
  const fits = (text: string): boolean => {
    const width = (used > 0 ? PROMPT_LABEL_SEPARATOR.length : 0) + text.length
    if (used + width > contentWidth) return false
    used += width
    return true
  }
  const agents = input.agents && fits(agentsCountText(input.agents)) ? input.agents : undefined
  const commandsText = runningCommandsLabel(input.runningCommands ?? 0)
  const commandsLabel = commandsText && fits(commandsText) ? commandsText : undefined
  const update = input.update && fits(input.update.label) ? input.update : undefined
  const modelLabel = (!input.update || update) && input.modelLabel && fits(input.modelLabel) ? input.modelLabel : undefined
  const needsYouText = needsYouCountLabel(input.needsYouCount ?? 0)
  const needsYouLabel = needsYouText && fits(needsYouText) ? needsYouText : undefined
  const composerStatus = (input.composerStatus ?? []).filter((label) => fits(composerStatusText(label)))
  return { agents, modelLabel, update, composerStatus, ...(commandsLabel ? { commandsLabel } : {}), ...(needsYouLabel ? { needsYouLabel } : {}) }
}

/** The bar stays one line (PI-INTERACTION-192). Close tab never
 *  shortens to Close (PI-INTERACTION-021).
 *  The hints leave room for the status word and the watch control beside it, so
 *  they drop before those do.
 *  Removal hierarchy on width pressure (first dropped → last dropped):
 *    Tab switch → new/close tab verbs → ctrl+s sessions → ctrl+r resume →
 *    primary hints.
 *  Resume outlives the tab verbs and sessions because it is the one control
 *  that matters while a session is interrupted; those teach navigation that
 *  stays reachable elsewhere. */
export function computeComposerBorderLayout(input: ComposerBorderLayoutInput): ComposerBorderLayout {
  const topLabels = composerTopLabels(input)
  const tabHint: KeyHintSpec | undefined =
    input.showGlobalHints && input.activeSessionCount >= 2 ? input.switchHint : undefined
  const { sessionsHint } = input
  const tabVerbHints: readonly KeyHintSpec[] = input.showGlobalHints
    ? [input.newHint, input.closeHint].filter((hint): hint is KeyHintSpec => hint !== undefined)
    : []

  const resumeHint = input.showGlobalHints ? input.resumeHint : undefined

  const levels: ReadonlyArray<{ tab: boolean; verbs: boolean; sessions: boolean; resume: boolean; primary: boolean }> = [
    { tab: true, verbs: true, sessions: true, resume: true, primary: true },
    { tab: false, verbs: true, sessions: true, resume: true, primary: true },
    { tab: false, verbs: false, sessions: true, resume: true, primary: true },
    { tab: false, verbs: false, sessions: false, resume: true, primary: true },
    { tab: false, verbs: false, sessions: false, resume: false, primary: true },
    { tab: false, verbs: false, sessions: false, resume: false, primary: false },
  ]

  // The left and right labels need two corners, two rule cells and the
  // right label's two padding cells. The left width includes its padding.
  const statusWidth = reservedStatusWidth(input.unreadWatchLines ?? 0)
  const hintWidth = Math.max(0, input.terminalWidth - statusWidth - 6)
  for (const level of levels) {
    const hints: KeyHintSpec[] = level.primary ? [...input.primaryHints] : []
    if (level.resume && resumeHint) hints.push(resumeHint)
    if (level.verbs) hints.push(...tabVerbHints)
    if (level.tab && tabHint) hints.push(tabHint)
    if (level.sessions && sessionsHint) hints.push(sessionsHint)
    if (keyHintPlainText(hints).length <= hintWidth) {
      return {
        ...topLabels,
        hints,
        sessionsClickHint: level.sessions && sessionsHint ? sessionsHint : null,
      }
    }
  }

  return { ...topLabels, hints: [], sessionsClickHint: null }
}
