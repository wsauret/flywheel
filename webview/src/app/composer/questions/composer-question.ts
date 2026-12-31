import { createComputed, createEffect, createMemo, on, type Accessor } from "solid-js"

import type { ClientViewState } from "../../../client/session/view-state.js"
import type { FrontendQuestionBlock } from "../../../client/questions/question-answer.js"
import { createQuestionInteractions } from "./question-panel.js"

/** The question the agent is waiting on, if any, and whether its card is in
 *  the place of the message box, as in the TUI. A child asks its parent, never
 *  the person, so a child's pane docks none. */
export function createComposerQuestion(options: {
  readonly state: Accessor<ClientViewState>
  readonly child: Accessor<boolean>
  /** The command menu and a shell line keep the box, and the question waits behind them. */
  readonly hidden: Accessor<boolean>
  /** The number of the attention request that names the open session. */
  readonly attention: Accessor<number | undefined>
  readonly footer: Accessor<HTMLElement | undefined>
  readonly onCover: () => void
  /** The message box has the keyboard and holds words. */
  readonly writing: () => boolean
}) {
  const { state, hidden } = options
  const interactions = createQuestionInteractions()
  let card: HTMLElement | undefined
  // The question projection is the one authority on what waits (ARCH-PROTOCOL-068):
  // every settlement path advances it, including one no live transcript patch
  // reports. Once a current reading no longer names the question a session
  // docked, its picks retire, so an old window that shows it again starts clean.
  // The reading of a session that the page dropped can answer after its window,
  // so a missing question counts only once this opening has shown one.
  const dockedBySession = new Map<string, string>()
  let seenIn: string | undefined
  createEffect(() => {
    const { windowCurrent, sessionId, pendingQuestion: waiting } = state()
    if (waiting !== undefined) seenIn = sessionId
    else if (seenIn !== sessionId) seenIn = undefined
    if (!windowCurrent || sessionId === undefined || seenIn === undefined) return
    const docked = dockedBySession.get(sessionId)
    if (docked !== undefined && docked !== waiting?.toolUseId) interactions.forget(sessionId, docked)
    if (waiting === undefined) dockedBySession.delete(sessionId)
    else dockedBySession.set(sessionId, waiting.toolUseId)
  })
  const pending = createMemo<{ readonly sessionId: string; readonly block: FrontendQuestionBlock } | undefined>((previous) => {
    const sessionId = state().sessionId
    if (options.child() || sessionId === undefined) return undefined
    // A kept window shown before its merge may name a question another
    // client already answered. Keep its form, but hold settlement until current.
    if (!state().windowCurrent && previous?.sessionId === sessionId) return previous
    const block = state().pendingQuestion
    return block === undefined ? undefined : { sessionId, block }
  })
  // A question that arrives in the middle of a message starts folded: the
  // person's next digit must not send an answer (PI-INTERACTION-312). A draft
  // that only came back with its session is not a message being written. This
  // runs before the render, because a covered box loses the keyboard.
  let editedIn: string | undefined
  createComputed<{ readonly sessionId: string | undefined; readonly asked: string | undefined }>((before) => {
    const { sessionId } = state()
    const question = pending()
    const asked = question?.block.toolUseId
    if (question !== undefined && asked !== before.asked && sessionId === before.sessionId && sessionId === editedIn && options.writing()) interactions.fold(question.sessionId, question.block)
    if (sessionId !== before.sessionId) editedIn = undefined
    return { sessionId, asked }
  }, { sessionId: undefined, asked: undefined })
  // The question can load after the tap that asks for it, so the request waits
  // for it here and then opens it once (PI-REMOTE-028).
  let attended: number | undefined
  createEffect(() => {
    const request = options.attention()
    const question = pending()
    if (request === undefined || request === attended || question === undefined) return
    attended = request
    interactions.unfold(question.sessionId, question.block)
  })
  /** The box stays mounted out of view (PI-INTERACTION-009, PI-INTERACTION-312). */
  const covered = createMemo(() => {
    const question = pending()
    return question !== undefined && !hidden() && !interactions.folded(question.sessionId, question.block)
  })
  const fold = () => {
    const question = pending()
    if (question) interactions.fold(question.sessionId, question.block)
  }
  /** Gives the keyboard to the control of the card that had it last, else to the card. */
  const focusCard = () => {
    const question = pending()
    if (card === undefined || question === undefined || card.contains(card.ownerDocument.activeElement)) return
    const last = interactions.lastFocus(question.sessionId, question.block.toolUseId)
    const control = last && [...card.querySelectorAll<HTMLElement & Partial<Pick<HTMLTextAreaElement, "setSelectionRange">>>("[data-input-focus]")].find((element) => element.dataset.inputFocus === last.key)
    if (control === undefined) return card.focus()
    control.focus()
    if (last?.selection) control.setSelectionRange?.(...last.selection)
  }
  createEffect(on(covered, (covers) => {
    if (!covers) return
    options.onCover()
    // The keyboard moves with the place it had, so Escape and a screen reader find the question.
    const footer = options.footer()
    if (footer?.contains(footer.ownerDocument.activeElement)) focusCard()
  }))
  // A click on a session row takes the keyboard from the card before the
  // switch, so the card takes it back when its question returns. A row that
  // the person reached with the keyboard shows its focus and keeps it.
  createEffect(on(createMemo(() => { const question = pending(); return question && `${question.sessionId}\u0000${question.block.toolUseId}` }), () => {
    const question = pending()
    if (question === undefined || !covered() || !interactions.lastFocus(question.sessionId, question.block.toolUseId)) return
    if (card?.ownerDocument.activeElement?.matches(":focus-visible") !== true) focusCard()
  }))
  return {
    interactions, pending, covered, hidden,
    docked: () => {
      const question = pending()
      return question === undefined ? [] : [question]
    },
    /** Changes when the composer can change its height with the question. */
    place: createMemo(() => `${pending()?.block.toolUseId} ${covered()}`),
    /** An edit behind a hidden card folds it, so it does not take the box from under the person's typing. */
    boxEdited: () => {
      editedIn = state().sessionId
      if (hidden()) fold()
    },
    /** Brings the box back for something that the person put into it. */
    showBox: () => { if (covered()) fold() },
    attachCard: (element: HTMLElement) => { card = element },
    focusCard,
  }
}
