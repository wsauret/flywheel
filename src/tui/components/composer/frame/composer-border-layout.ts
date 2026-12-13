import type { ModuleComposerStatus } from "../../../../protocol/protocol-module.js"
import { watchStatusWidth } from "../../activity/spinner-status-animation.js"
import { keyHintPlainText, sessionCountLabel, type KeyHintSpec } from "./key-hint-row-state.js"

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

export interface ComposerBorderLayoutInput {
  terminalWidth: number
  watch?: { readonly lines: number; readonly processes: number } | undefined
  modelLabel: string | undefined
  update: ComposerBorderUpdate | undefined
  composerStatus?: readonly ModuleComposerStatus[]
  /** How many listed chats other than the one in front need the person. */
  needsYouCount?: number
  /** esc cancel while a question is pending; dropped only as the last resort. */
  primaryHints: readonly KeyHintSpec[]
  showGlobalHints: boolean
  activeSessionCount: number
  sessionCount: number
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
  modelLabel: string | undefined
  update: ComposerBorderUpdate | undefined
  composerStatus?: readonly ModuleComposerStatus[]
  /** Says how many other chats need the person; it opens the Sessions list. */
  needsYouLabel?: string
  hints: readonly KeyHintSpec[]
  /** When present, the trailing hint becomes the clickable sessions target. */
  sessionsClickHint: KeyHintSpec | null
}

/** The hint as the bar shows it, with the name it chose. */
function shownHint({ shortLabel, ...hint }: KeyHintSpec, short: boolean): KeyHintSpec {
  return short && shortLabel !== undefined ? { ...hint, label: shortLabel } : hint
}

export interface ComposerBorderUpdate {
  readonly label: string
  readonly tone: "error" | "success"
}

/** The bar stays one line (PI-INTERACTION-192). Each level first tries full
 *  names, then each hint's shortLabel, and only then drops the next hint.
 *  Removal hierarchy on width pressure (first dropped → last dropped):
 *    Tab switch → new/close tab verbs → ctrl+s sessions → ctrl+r resume →
 *    primary hints.
 *  Resume outlives the tab verbs and sessions because it is the one control
 *  that matters while a session is interrupted; those teach navigation that
 *  stays reachable elsewhere.
 *  On the top-right border, the workspace update alert takes priority over the
 *  model label. */
export function computeComposerBorderLayout(input: ComposerBorderLayoutInput): ComposerBorderLayout {
  const contentWidth = Math.max(0, input.terminalWidth - BORDER_LABEL_MARGIN)
  const update = input.update && input.update.label.length <= contentWidth ? input.update : undefined
  const modelFits = input.modelLabel && (input.update
    ? update !== undefined && input.update.label.length + 3 + input.modelLabel.length <= contentWidth
    : input.modelLabel.length <= contentWidth)
  const modelLabel = modelFits ? input.modelLabel : undefined
  // Module labels repeat surface information, so they never displace the
  // update alert or model.
  const used = (update?.label.length ?? 0) + (modelLabel?.length ?? 0) + (update && modelLabel ? 3 : 0)
  let usedWithModules = used
  const fits = (text: string): boolean => {
    const width = (usedWithModules > 0 ? 3 : 0) + text.length
    if (usedWithModules + width > contentWidth) return false
    usedWithModules += width
    return true
  }
  // The count asks for the person, so it takes width before
  // the module labels, which repeat surface information.
  const needsYouText = needsYouCountLabel(input.needsYouCount ?? 0)
  const needsYouLabel = needsYouText && fits(needsYouText) ? needsYouText : undefined
  const composerStatus = (input.composerStatus ?? []).filter((label) => fits(composerStatusText(label)))

  const tabHint: KeyHintSpec | undefined =
    input.showGlobalHints && input.activeSessionCount >= 2 ? { ...input.switchHint, separatorStyle: "border" } : undefined
  const sessionsHint: KeyHintSpec | undefined =
    input.sessionsHint
      ? { key: input.sessionsHint.key, label: sessionCountLabel(input.sessionCount), shortLabel: input.sessionsHint.label }
      : undefined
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
  const hintWidth = input.watch
    ? Math.max(0, input.terminalWidth - watchStatusWidth(input.watch.lines, input.watch.processes) - 6)
    : contentWidth
  for (const level of levels) {
    const specs: KeyHintSpec[] = level.primary ? [...input.primaryHints] : []
    if (level.resume && resumeHint) specs.push(resumeHint)
    if (level.verbs) specs.push(...tabVerbHints)
    if (level.tab && tabHint) specs.push(tabHint)
    if (level.sessions && sessionsHint) specs.push(sessionsHint)
    for (const short of [false, true]) {
      const hints = specs.map((spec) => shownHint(spec, short))
      if (keyHintPlainText(hints).length <= hintWidth) {
        return {
          modelLabel,
          update,
          composerStatus,
          ...(needsYouLabel ? { needsYouLabel } : {}),
          hints,
          // The sessions hint is always last when its level includes it.
          sessionsClickHint: level.sessions && sessionsHint ? hints.at(-1) ?? null : null,
        }
      }
    }
  }

  return { modelLabel, update, composerStatus, ...(needsYouLabel ? { needsYouLabel } : {}), hints: [], sessionsClickHint: null }
}
