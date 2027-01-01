import { createSignal } from "solid-js"

import { resolveQuestionAnswer, type FrontendQuestionBlock, type FrontendQuestionEntry, type NamedSelectionState } from "../../questions/question-answer.js"

export interface QuestionInteraction {
  readonly chosen: { readonly [question: string]: NamedSelectionState }
  readonly freeform: { readonly [question: string]: string }
  readonly otherOpen: { readonly [question: string]: boolean }
  readonly collapsed: boolean
}

/** The control of a card that had the keyboard last, by its focus key, with
 *  the selection of a text field. */
interface CardFocus {
  readonly key: string
  readonly selection?: readonly [start: number, end: number]
}

/** A multi-select question opens with its recommended choices picked, so
 *  submitting it unchanged accepts them. */
const initialInteraction = (block: FrontendQuestionBlock): QuestionInteraction => ({
  chosen: Object.fromEntries(block.questions.flatMap((entry) => {
    const ids = entry.multiSelect ? entry.choices.flatMap((choice) => choice.kind === "option" && choice.recommended === true && choice.choiceId ? [choice.choiceId] : []) : []
    return ids.length > 0 ? [[entry.question, { ids, text: {} }]] : []
  })),
  freeform: {},
  otherOpen: {},
  collapsed: false,
})

/** The answer the form shows for one question. The person's own words answer
 *  only while `otherOpen` names them, so a pick replaces them and still keeps them. */
export const answerOf = ({ chosen, freeform, otherOpen }: QuestionInteraction, entry: FrontendQuestionEntry) =>
  resolveQuestionAnswer(entry, chosen[entry.question], otherOpen[entry.question] ? freeform[entry.question] : undefined)

export type QuestionInteractions = ReturnType<typeof createQuestionInteractions>

/** Keeps each session's unanswered question choices until current data settles
 *  them. The page has one, in its draft owner, so every composer that shows a
 *  session shows the same choices, and a reload saves them all. */
export function createQuestionInteractions() {
  const states = new Map<string, ReturnType<typeof createSignal<QuestionInteraction>>>()
  // Questions whose card mounts with earlier choices, so the text field of a pick does not take the keyboard.
  const restored = new Set<string>()
  // Not in the reload checkpoint, which restores the page's own focus.
  const focused = new Map<string, CardFocus>()
  const keyOf = (sessionId: string, toolUseId: string) => `${sessionId}\u0000${toolUseId}`
  const stateOf = (sessionId: string, block: FrontendQuestionBlock) => {
    const key = keyOf(sessionId, block.toolUseId)
    let state = states.get(key)
    if (state === undefined) {
      state = createSignal(initialInteraction(block))
      states.set(key, state)
    }
    return state
  }
  return {
    state: stateOf,
    forget(sessionId: string, toolUseId: string): void {
      const key = keyOf(sessionId, toolUseId)
      restored.delete(key)
      focused.delete(key)
      states.delete(key)
    },
    /** The control that a card mounted again gives the keyboard back to. */
    lastFocus: (sessionId: string, toolUseId: string) => focused.get(keyOf(sessionId, toolUseId)),
    keepFocus: (sessionId: string, toolUseId: string, focus: CardFocus) => { focused.set(keyOf(sessionId, toolUseId), focus) },
    /** The card unmounts while its question can still wait, as on a session switch. */
    leave: (sessionId: string, toolUseId: string) => { restored.add(keyOf(sessionId, toolUseId)) },
    restored: (sessionId: string, toolUseId: string) => restored.has(keyOf(sessionId, toolUseId)),
    edit: (sessionId: string, toolUseId: string) => { restored.delete(keyOf(sessionId, toolUseId)) },
    folded: (sessionId: string, block: FrontendQuestionBlock) => stateOf(sessionId, block)[0]().collapsed,
    fold: (sessionId: string, block: FrontendQuestionBlock) => { stateOf(sessionId, block)[1]((current) => ({ ...current, collapsed: true })) },
    unfold: (sessionId: string, block: FrontendQuestionBlock) => { stateOf(sessionId, block)[1]((current) => ({ ...current, collapsed: false })) },
    capture: (): { readonly [key: string]: QuestionInteraction } => Object.fromEntries([...states].map(([key, [read]]) => [key, read()])),
    adopt(saved: { readonly [key: string]: QuestionInteraction }): void {
      for (const [key, value] of Object.entries(saved)) {
        restored.add(key)
        const current = states.get(key)
        if (current === undefined) states.set(key, createSignal(value))
        else current[1](value)
      }
    },
  }
}
