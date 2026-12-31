import { createEffect, createMemo, createSignal, on, onCleanup, onMount, Show, untrack, type Accessor } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { scrollEdges } from "../../controls/scroll-edges.js"

import { applyNamedText, resolveQuestionAnswer, type FrontendQuestionBlock, type FrontendQuestionEntry, type NamedSelectionState, type QuestionAnswer } from "../../../client/questions/question-answer.js"
import { actionKey } from "../../../client/action-key.js"
import { forgetUndoHistory } from "../../../client/input/undo-history.js"
import { ownAnswerWords, pickAnswersQuestion } from "../../../../../src/protocol/client/chat/questions/question-choices.js"
import { questionSkip } from "../../../../../src/protocol/client/chat/questions/question-settlement.js"
import { useClient, type ClientContextValue } from "../../client-context.js"
import type { ClientActions } from "../../../client/actions.js"
import { Icon, ICONS } from "../../controls/icons.js"
import { appleKeyboard } from "../../controls/mod-key.js"
import { CLAIMED_ELSEWHERE, isBareTypingKey } from "../composer-claim.js"
import { QuestionImage } from "../../transcript/blocks/message/question-image.js"

type FrontendQuestionOption = Extract<FrontendQuestionEntry["choices"][number], { kind: "option" }>

interface QuestionInteraction {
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
const answerOf = ({ chosen, freeform, otherOpen }: QuestionInteraction, entry: FrontendQuestionEntry) =>
  resolveQuestionAnswer(entry, chosen[entry.question], otherOpen[entry.question] ? freeform[entry.question] : undefined)

/** Whether an answer to the question, or a skip of it, waits on the runtime. */
const settling = (actions: Pick<ClientActions, "working">, toolUseId: string) =>
  actions.working(actionKey("answer", toolUseId)) || actions.working(actionKey("skip", toolUseId))

/** Keeps each session's unanswered question choices until current data settles them. */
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
    /** Skips the question with the picks held for it. Skip keeps every
     *  complete answer while it leaves another question unanswered, so the
     *  record marks only the skipped questions cancelled (PI-INTERACTION-009).
     *  With nothing to keep, it cancels the question. An answer or a skip on
     *  its way holds it. */
    skip(actions: Pick<ClientActions, "answer" | "cancelQuestion" | "working">, sessionId: string, block: FrontendQuestionBlock): void {
      if (settling(actions, block.toolUseId)) return
      const interaction = stateOf(sessionId, block)[0]()
      const settlement = questionSkip(block.questions.map((entry) => [entry.question, answerOf(interaction, entry)]))
      if (settlement.kind === "answer") actions.answer(block.toolUseId, settlement.answers)
      else actions.cancelQuestion(block.toolUseId)
    },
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

/** An attention tap reveals the question without discarding a slash draft.
 *  Editing the draft makes the command panel available again. */
export function createQuestionAttention(client: ClientContextValue, draft: Accessor<string>) {
  const [hiddenDraft, setHiddenDraft] = createSignal<string>()
  const request = createMemo(() => {
    const attention = client.attention?.()
    return attention?.sessionId === client.state().sessionId ? attention?.sequence : undefined
  })
  let handled = 0
  createEffect(on(request, (sequence) => {
    if (sequence === undefined || sequence === handled) return
    handled = sequence
    setHiddenDraft(untrack(draft))
  }))
  return { request, panelHidden: () => draft() === hiddenDraft() }
}

/** The number of one choice, which its number key picks, or a check once it is
 *  picked. It is a component because a helper called in the row's JSX with the
 *  current pick builds a new mark on every update of the question. */
function QuestionMark(props: { readonly number: number; readonly picked: boolean }) {
  return (
    <span class="question-mark" classList={{ "question-mark-on": props.picked }} aria-hidden="true">
      <Show when={props.picked} fallback={props.number}><Icon path={ICONS.check} size={12} /></Show>
    </span>
  )
}

/** A field for the words of an answer. Its height follows its text, so an
 *  answer wraps and stays in view from its first word (PI-INTERACTION-004).
 *  Enter sends and Shift+Enter breaks the line; a touch keyboard has no
 *  practical Shift+Enter, so there Return breaks the line (PI-INTERACTION-058). */
function AnswerField(props: {
  readonly focusKey: string
  readonly label: string
  /** What a screen reader adds to the label. */
  readonly description?: string | undefined
  readonly placeholder: string
  readonly value: string
  /** Only a field that is laid out can be measured. */
  readonly shown: boolean
  readonly held: boolean
  readonly touch: boolean
  readonly ref: (element: HTMLTextAreaElement) => void
  readonly onText: (text: string) => void
  readonly onSend: () => void
}) {
  let field!: HTMLTextAreaElement
  // The measure runs at height auto, so the field also shrinks when text goes;
  // the border is outside `scrollHeight` and is added back.
  createEffect(on(() => [props.shown, props.value] as const, ([shown]) => {
    if (!shown) return
    field.style.height = "auto"
    field.style.height = `${field.scrollHeight + field.offsetHeight - field.clientHeight}px`
  }))
  return (
    <textarea
      data-input-focus={props.focusKey}
      ref={(element) => { field = element; props.ref(element) }}
      class="question-input"
      rows="1"
      placeholder={props.placeholder}
      aria-label={props.label}
      aria-description={props.description}
      enterkeyhint={props.touch ? "enter" : "send"}
      readOnly={props.held}
      value={props.value}
      onInput={(event) => props.onText(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.shiftKey || event.isComposing || props.touch) return
        event.preventDefault()
        props.onSend()
      }}
    />
  )
}

/** A question the agent is waiting on, in the place of the message box.
 *
 *  Answering is the next thing to do, and the place to do it is where typing
 *  happens, so the card covers the box until the question settles or the
 *  person folds it to one line. It leaves once the runtime records the answer;
 *  the transcript then carries the record.
 *
 *  Every choice is one numbered row: a title, and the description under it. The
 *  person's own answer is the last row, under a rule. With one question that
 *  row stays below the scrolling choices with the send control at its end, and
 *  a pick that needs nothing more sends at once (PI-INTERACTION-313). With
 *  several, each question ends with its own answer row and the foot of the card
 *  counts and sends them. A choice that needs words opens its field inside its
 *  own row once picked, so the field can only ever belong to the choice above
 *  it. An image that the agent showed previews under its question or its
 *  choice's text, in a box of its own, so looking at it never picks the choice. */
export function QuestionPanel(props: {
  readonly block: Accessor<FrontendQuestionBlock>
  readonly interactions: ReturnType<typeof createQuestionInteractions>
  readonly sessionId: Accessor<string>
  readonly current?: Accessor<boolean>
  readonly hidden?: Accessor<boolean>
  /** Whether the page's primary pointer is a finger, so Return adds a line. */
  readonly touch?: boolean
  readonly ref?: (card: HTMLElement) => void
  /** The card goes away while it has the keyboard. */
  readonly onLeave?: () => void
}) {
  const client = useClient()
  const state = () => props.interactions.state(props.sessionId(), props.block())
  const interaction = () => state()[0]()
  const update = (change: Partial<QuestionInteraction> | ((current: QuestionInteraction) => Partial<QuestionInteraction>)) => {
    state()[1]((current) => ({ ...current, ...(typeof change === "function" ? change(current) : change) }))
  }
  const chosen = () => interaction().chosen
  const freeform = () => interaction().freeform
  const collapsed = () => interaction().collapsed
  const shown = () => !collapsed() && props.hidden?.() !== true
  /** An answer or a skip waits on the runtime; the control that sent it says so. */
  const answering = () => client.actions.working(actionKey("answer", props.block().toolUseId))
  const skipping = () => client.actions.working(actionKey("skip", props.block().toolUseId))
  const sent = () => settling(client.actions, props.block().toolUseId)
  const stale = () => props.current?.() === false
  const staleTitle = () => stale() ? "Waiting for the latest messages" : undefined
  const held = () => stale() || sent()

  const questions = () => props.block().questions
  const only = () => questions().length === 1
  const answerFor = (entry: FrontendQuestionEntry) => answerOf(interaction(), entry)
  const answered = createMemo(() => questions().filter(entry => answerFor(entry) !== undefined).length)
  const complete = () => answered() === questions().length
  const progress = () => `${answered()} of ${questions().length} answered`

  let card!: HTMLDivElement
  let strip: HTMLButtonElement | undefined
  const sections = new Map<string, HTMLElement>()
  const fields = new Map<string, HTMLTextAreaElement>()
  const keyOf = (...control: readonly (string | undefined)[]) => JSON.stringify([props.sessionId(), props.block().toolUseId, ...control])
  const ownKey = (entry: FrontendQuestionEntry) => keyOf(entry.question, "freeform")
  const holdsFocus = (element: HTMLElement | undefined) => element?.contains(element.ownerDocument.activeElement) === true

  const submit = () => {
    if (held() || !complete()) return
    const answers: { [question: string]: QuestionAnswer } = {}
    for (const entry of questions()) {
      const answer = answerFor(entry)
      if (answer) answers[entry.question] = answer
    }
    client.actions.answer(props.block().toolUseId, answers)
    forgetUndoHistory()
  }
  const skip = () => {
    if (stale()) return
    props.interactions.skip(client.actions, props.sessionId(), props.block())
    forgetUndoHistory()
  }
  /** Skip is the only way to dismiss a question. The folded line keeps every
   *  pick and draft, and a person reads the transcript or writes a message. */
  const fold = () => {
    const focused = holdsFocus(card)
    update({ collapsed: true })
    if (focused) strip?.focus()
  }
  const unfold = () => {
    update({ collapsed: false })
    card.focus()
  }

  /** Focus lands in the field a pick just opened, so the next thing typed goes
   *  where it belongs, and the field scrolls into the card's view: on a phone
   *  the keyboard shrinks the card, and the row that opened may sit past its
   *  fold. */
  const openField = (element: HTMLTextAreaElement) => queueMicrotask(() => {
    if (props.interactions.restored(props.sessionId(), props.block().toolUseId)) return
    element.focus()
    element.scrollIntoView({ block: "nearest" })
  })

  const pick = (entry: FrontendQuestionEntry, option: FrontendQuestionOption) => {
    const { choiceId } = option
    props.interactions.edit(props.sessionId(), props.block().toolUseId)
    // The marks keep showing the answer that was sent.
    if (!choiceId || sent()) return
    update((current) => {
      const existing = current.chosen[entry.question] ?? { ids: [], text: {} }
      const selected = existing.ids.includes(choiceId)
      const ids = entry.multiSelect ? (selected ? existing.ids.filter((id) => id !== choiceId) : [...existing.ids, choiceId]) : [choiceId]
      return { otherOpen: { ...current.otherOpen, [entry.question]: false }, chosen: { ...current.chosen, [entry.question]: { ...existing, ids } } }
    })
    if (only() && pickAnswersQuestion(entry, option)) submit()
    else if (option.requiresText) fields.get(keyOf(entry.question, choiceId, "text"))?.focus()
  }
  const typeNamed = (entry: FrontendQuestionEntry, choiceId: string, text: string) => {
    update((current) => ({ chosen: { ...current.chosen, [entry.question]: applyNamedText(current.chosen[entry.question] ?? { ids: [], text: {} }, choiceId, text, entry.multiSelect) } }))
  }
  /** The person's own words replace the picks once there are any, not when the field gets the keyboard. */
  const typeOwn = (entry: FrontendQuestionEntry, text: string) => {
    props.interactions.edit(props.sessionId(), props.block().toolUseId)
    if (sent()) return
    update((current) => ({
      otherOpen: { ...current.otherOpen, [entry.question]: true },
      freeform: { ...current.freeform, [entry.question]: text },
      ...(text.trim() ? { chosen: { ...current.chosen, [entry.question]: { ...(current.chosen[entry.question] ?? { text: {} }), ids: [] } } } : {}),
    }))
  }
  const ownText = (entry: FrontendQuestionEntry) => freeform()[entry.question] ?? ""
  /** Words kept from before a pick answer again when the person returns to them. */
  const useOwn = (entry: FrontendQuestionEntry) => { if (ownText(entry).trim()) typeOwn(entry, ownText(entry)) }
  const isPicked = (question: string, choiceId: string | undefined) => choiceId ? chosen()[question]?.ids.includes(choiceId) ?? false : false
  const isOwn = (entry: FrontendQuestionEntry) => answerFor(entry)?.kind === "freeform"
  /** The shade marks the recommended choice until the person makes theirs, and then the picked ones. */
  const isShaded = (entry: FrontendQuestionEntry, option: FrontendQuestionOption) => isPicked(entry.question, option.choiceId)
    || (option.recommended === true && !entry.multiSelect && !isOwn(entry) && !chosen()[entry.question]?.ids.length)

  /** The question a key acts on: the one that has the keyboard, else the first
   *  one without an answer, else the last one. */
  const questionForKeys = () => questions().find((entry) => holdsFocus(sections.get(entry.question)))
    ?? questions().find((entry) => answerFor(entry) === undefined) ?? questions().at(-1)
  const startOwn = (entry: FrontendQuestionEntry) => {
    const field = fields.get(ownKey(entry))
    if (!field || sent()) return
    field.focus()
    const end = ownText(entry).length
    field.setSelectionRange(end, end)
  }
  /** While the card covers the message box, keys that no field or dialog has
   *  act on it (PI-INTERACTION-010). */
  const apple = appleKeyboard(navigator.platform)
  const onPageKey = (event: KeyboardEvent) => {
    // A surface over the conversation takes the card out of the layout, and keys must not answer an unseen question.
    if (event.defaultPrevented || !shown() || card.offsetParent === null || card.closest("[inert]")) return
    if (event.target instanceof Element && event.target.closest(CLAIMED_ELSEWHERE)) return
    if (event.key === "Escape") {
      event.preventDefault()
      skip()
      return
    }
    const entry = questionForKeys()
    if (!entry || !isBareTypingKey(event, apple)) return
    if (!/^[1-9]$/.test(event.key)) return startOwn(entry)
    event.preventDefault()
    const choice = entry.choices[Number(event.key) - 1]
    if (event.repeat || choice === undefined) return
    if (choice.kind === "freeform") {
      useOwn(entry)
      return startOwn(entry)
    }
    pick(entry, choice)
    // The next number toggles another choice of the same question.
    if (entry.multiSelect && !choice.requiresText) sections.get(entry.question)?.focus()
  }
  const keepFocus = (target: EventTarget | null) => {
    const control = [...card.querySelectorAll<HTMLElement>("[data-input-focus]")].find((candidate) => candidate === target)
    const field = [...fields.values()].find((candidate) => candidate === target)
    props.interactions.keepFocus(props.sessionId(), props.block().toolUseId, {
      key: control?.dataset.inputFocus ?? keyOf("card"),
      ...(field === undefined ? {} : { selection: [field.selectionStart, field.selectionEnd] as const }),
    })
  }
  onMount(() => { globalThis.addEventListener("keydown", onPageKey) })
  onCleanup(() => {
    globalThis.removeEventListener("keydown", onPageKey)
    if (holdsFocus(card)) keepFocus(card.ownerDocument.activeElement)
    props.interactions.leave(props.sessionId(), props.block().toolUseId)
    // A tap leaves the focus on a button of a phone, where no keyboard is up to keep.
    const typing = [...fields.values()].some(holdsFocus)
    if (props.touch ? typing : holdsFocus(card)) props.onLeave?.()
  })
  /** Escape in a field of the card, or on a control, skips the question, as it
   *  does at the message box and in the terminal (PI-INTERACTION-009). */
  const onEscape = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.isComposing) return
    event.preventDefault()
    event.stopPropagation()
    skip()
  }

  const sendProps = () => ({
    "data-input-focus": keyOf("answer"),
    disabled: !complete(),
    "aria-disabled": held() ? "true" as const : undefined,
    "aria-busy": answering() || undefined,
    title: staleTitle(),
  })

  function OwnAnswer(own: { readonly entry: FrontendQuestionEntry }) {
    const choice = () => own.entry.choices.find((candidate) => candidate.kind === "freeform")
    return (
      <Show when={choice()}>
        {(value) => {
          const words = () => ownAnswerWords(value())
          return (
            <div class="question-own" data-active={isOwn(own.entry) ? "true" : "false"}>
              <label class="question-own-entry" onClick={() => useOwn(own.entry)}>
                <QuestionMark number={own.entry.choices.length} picked={isOwn(own.entry)} />
                <span class="question-choice-body">
                  <Show when={words().title}>{(title) => <span class="question-choice-title">{title()}</span>}</Show>
                  <AnswerField
                    focusKey={ownKey(own.entry)}
                    ref={(element) => { fields.set(ownKey(own.entry), element) }}
                    label={`${words().title ?? "Your own answer"}: ${own.entry.question}`}
                    description={ownText(own.entry).trim() ? isOwn(own.entry) ? "Selected" : "Not selected" : undefined}
                    placeholder={words().placeholder}
                    value={ownText(own.entry)}
                    shown={shown()}
                    held={sent()}
                    touch={props.touch === true}
                    onText={(text) => typeOwn(own.entry, text)}
                    onSend={() => { useOwn(own.entry); submit() }}
                  />
                </span>
              </label>
              <Show when={only()}>
                <button class="question-send" aria-label="Answer" onClick={submit} {...sendProps()}
                  // The field keeps the keyboard, as in the message box.
                  onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()}><Icon path={ICONS.arrowUp} size={16} /></button>
              </Show>
            </div>
          )
        }}
      </Show>
    )
  }

  /** The folded line names the question. With several, it counts them and
   *  names each one, so none waits unseen. */
  const foldedText = () => only()
    ? questions()[0]?.question
    : questions().map((entry) => entry.header ?? entry.question).join(" · ")

  return (
    <div class="command-panel question-panel" style={{ display: props.hidden?.() ? "none" : undefined }} role="group" aria-label="A question from the agent" data-collapsed={collapsed() ? "true" : "false"}
      tabindex="-1" data-input-focus={keyOf("card")} ref={(element) => { card = element; element.addEventListener("focusout", (event) => keepFocus(event.target)); props.ref?.(element) }} onKeyDown={onEscape}>
      <Show when={collapsed()}>
        <button ref={(element) => { strip = element }} data-input-focus={keyOf("expand")} class="question-collapsed" aria-expanded="false" title="Show the question" onClick={unfold}>
          <Show when={!only()}><span class="question-collapsed-count">{progress()}</span></Show>
          <span class="question-collapsed-text">{foldedText()}</span>
          <Icon path={ICONS.chevronUp} />
        </button>
      </Show>
      <div class="panel-scroll scroll-edges" style={{ display: collapsed() ? "none" : undefined }} ref={scrollEdges}>
        <div class="panel-scroll-content">
        <Key each={questions()} by="question">
          {(question, index) => (
            <section class="question-entry" tabindex="-1" data-input-focus={keyOf(question().question)} ref={(element) => { sections.set(question().question, element) }}>
              <div class="question-text">
                {question().question}
                <Show when={question().multiSelect}><span class="question-multiple">Pick any that apply</span></Show>
              </div>
              <Show when={question().image}>
                {(image) => <QuestionImage sessionId={props.sessionId()} toolUseId={props.block().toolUseId} question={index()} image={image()} label={question().header ?? question().question} />}
              </Show>
              <div class="question-choices" role={question().multiSelect ? "group" : "radiogroup"} aria-label={question().question}>
                <Key each={question().choices.filter((choice) => choice.kind === "option")} by={(choice) => choice.choiceId ?? choice.label}>
                  {(option, position) => {
                    const picked = () => isPicked(question().question, option().choiceId)
                    const sending = () => only() && answering() && picked()
                    const textKey = () => keyOf(question().question, option().choiceId, "text")
                    return (
                      <div class="question-choice" data-active={picked() ? "true" : "false"} data-shaded={isShaded(question(), option()) || undefined}>
                        <button
                          data-input-focus={keyOf(question().question, option().choiceId, "pick")}
                          class="question-choice-row"
                          role={question().multiSelect ? "checkbox" : "radio"}
                          aria-checked={picked()}
                          aria-disabled={sent() || undefined}
                          aria-busy={sending() || undefined}
                          onClick={() => pick(question(), option())}
                        >
                          <QuestionMark number={position() + 1} picked={picked()} />
                          <span class="question-choice-body">
                            <span class="question-choice-head">
                              <span class="question-choice-title">{option().label}</span>
                              <Show when={sending() || option().recommended}><span class="question-choice-note">{sending() ? "Sending…" : "Recommended"}</span></Show>
                            </span>
                            <Show when={option().description}><span class="question-choice-description">{option().description}</span></Show>
                          </span>
                        </button>
                        <Show when={option().image}>
                          {(image) => <QuestionImage sessionId={props.sessionId()} toolUseId={props.block().toolUseId} question={index()} choiceId={option().choiceId} image={image()} label={option().label} />}
                        </Show>
                        <Show when={option().requiresText && option().choiceId && picked()}>
                          <AnswerField
                            focusKey={textKey()}
                            ref={(element) => { fields.set(textKey(), element); openField(element) }}
                            label={`${option().label}: ${question().question}`}
                            placeholder="Add the details this choice needs"
                            value={chosen()[question().question]?.text[option().choiceId ?? ""] ?? ""}
                            shown={shown()}
                            held={sent()}
                            touch={props.touch === true}
                            onText={(text) => typeNamed(question(), option().choiceId ?? "", text)}
                            onSend={submit}
                          />
                        </Show>
                      </div>
                    )
                  }}
                </Key>
              </div>
              <Show when={!only()}><OwnAnswer entry={question()} /></Show>
            </section>
          )}
        </Key>
        </div>
      </div>
      <div class="question-foot" style={{ display: collapsed() ? "none" : undefined }}>
        <Show when={only()} fallback={<div class="panel-actions">
          <span class="question-progress" aria-live="polite">{progress()}</span>
          <button class="primary" onClick={submit} {...sendProps()}>{answering() ? "Answering…" : "Answer"}</button>
        </div>}>
          <Show when={questions()[0]}>{(entry) => <OwnAnswer entry={entry()} />}</Show>
        </Show>
      </div>
      <div class="question-tools" style={{ display: collapsed() ? "none" : undefined }}>
        <button data-input-focus={keyOf("skip")} class="ghost-text" title={staleTitle() ?? "Continue without answering"} aria-disabled={held() ? "true" : undefined} aria-busy={skipping() || undefined} onClick={skip}>Skip</button>
        <button data-input-focus={keyOf("minimize")} class="ghost" aria-expanded="true" title="Fold the question and keep your answer" aria-label="Minimize question" onClick={fold}>
          <Icon path={ICONS.chevronDown} />
        </button>
      </div>
    </div>
  )
}
