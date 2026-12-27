export interface KeyHintSpec {
  key: string
  label: string
}

export const PROMPT_LABEL_SEPARATOR = " ── "

export function keyHintText(hint: KeyHintSpec): string {
  return `${hint.key} ${hint.label}`
}

export function keyHintPlainText(hints: readonly KeyHintSpec[]): string {
  return hints.map(keyHintText).join(PROMPT_LABEL_SEPARATOR)
}

interface PrimaryKeyHintState {
  hasPendingQuestion: boolean
}

/** Escape cancels a pending question; otherwise the bar names no Escape
 *  action, because Escape only interrupts running work. */
export function primaryKeyHints(state: PrimaryKeyHintState): readonly KeyHintSpec[] {
  return state.hasPendingQuestion ? [{ key: "esc", label: "cancel" }] : []
}

export function shouldShowGlobalHints(state: PrimaryKeyHintState): boolean {
  return !state.hasPendingQuestion
}
