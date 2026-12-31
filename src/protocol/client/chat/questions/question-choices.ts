/**
 * How a pending question reads and answers on every client: when one pick is
 * the whole answer, and the words of the row that takes the person's own
 * answer.
 */

/** Whether a pick of this option answers its question with nothing more to add
 *  (PI-INTERACTION-313). A question that takes several choices, and an option
 *  that needs text, wait for an explicit send. */
export function pickAnswersQuestion(question: { readonly multiSelect: boolean }, option: { readonly requiresText?: boolean }): boolean {
  return !question.multiSelect && option.requiresText !== true
}

interface OwnAnswerWords {
  /** The agent's label, when it gave one. */
  readonly title: string | undefined
  /** What the empty field shows. */
  readonly placeholder: string
}

/** The label the runtime writes when the agent named none. */
const UNNAMED = "Other"

/** The words of the row where the person types an own answer. */
export function ownAnswerWords(choice: { readonly label: string; readonly placeholder?: string }): OwnAnswerWords {
  return { title: choice.label === UNNAMED ? undefined : choice.label, placeholder: choice.placeholder ?? "Type your own answer" }
}
