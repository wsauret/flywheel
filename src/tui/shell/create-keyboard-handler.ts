import type { Accessor } from "solid-js"
import type { Keymap } from "../terminal/keymap/keymap.js"
import type { OutputWindowCommandType } from "../transcript/output-window/output-window.js"
import type { OverlayLayers } from "../components/modal-stack.js"
import { shouldShowGlobalHints } from "../components/composer/frame/key-hint-row-state.js"
import type { QuestionInputContext } from "./question/question-input.js"
import type { ComposerPopupKeySlot } from "../components/composer/suggestions/create-composer-popup-key-slot.js"
import type { ShellSignals } from "../hooks/state/shell-state.js"
import type { ChatModeHook } from "../hooks/use-chat-mode.js"
import type { SessionControlsHook } from "../hooks/sessions/use-session-controls.js"
import type { FindBar } from "../transcript/output-window/create-find-bar.js"
import type { TuiFaultAction } from "../tui-module.js"

type KeyboardEventLike = { name: string; ctrl?: boolean; meta?: boolean; shift?: boolean; super?: boolean; sequence?: string; raw?: string; preventDefault?: () => void }

interface BindingActions {
  help: (evt: KeyboardEventLike) => void
  new: (evt: KeyboardEventLike) => void
  sessions: (evt: KeyboardEventLike) => void
  "chat.pin": (evt: KeyboardEventLike) => void
  "chat.last": (evt: KeyboardEventLike) => void
  "chat.needs-you": (evt: KeyboardEventLike) => void
  find: (evt: KeyboardEventLike) => void
  "tab.close": (evt: KeyboardEventLike) => void
  resume: (evt: KeyboardEventLike) => void
  "tab.next": (evt: KeyboardEventLike) => void
  "tab.previous": (evt: KeyboardEventLike) => void
  "tab.1": (evt: KeyboardEventLike) => void
  "tab.2": (evt: KeyboardEventLike) => void
  "tab.3": (evt: KeyboardEventLike) => void
  "tab.4": (evt: KeyboardEventLike) => void
  "tab.5": (evt: KeyboardEventLike) => void
  "tab.6": (evt: KeyboardEventLike) => void
  "tab.7": (evt: KeyboardEventLike) => void
  "tab.8": (evt: KeyboardEventLike) => void
  "tab.9": (evt: KeyboardEventLike) => void
  "output.page-up": (evt: KeyboardEventLike) => void
  "output.page-down": (evt: KeyboardEventLike) => void
  "output.half-page-up": (evt: KeyboardEventLike) => void
  "output.half-page-down": (evt: KeyboardEventLike) => void
  "output.top": (evt: KeyboardEventLike) => void
  "output.bottom": (evt: KeyboardEventLike) => void
  "output.dismiss": (evt: KeyboardEventLike) => void
}

/** What the keys do in the project in front. */
export interface ProjectKeys {
  readonly signals: Pick<ShellSignals, "interruptible" | "pendingQuestion">
  readonly chat: Pick<ChatModeHook, "interruptChat">
  readonly openSessionsModal: () => void
  readonly openCommandPalette: () => void
  readonly sessionControls: Pick<SessionControlsHook, "offered" | "resume">
  /** The act that the project's fault notice offers now, if any. */
  readonly faultAction: Accessor<TuiFaultAction | undefined>
  readonly promptPopup: Pick<ComposerPopupKeySlot, "input">
  /** Whether the message box holds the keys and no text, so that a left or right arrow has nothing to move over. */
  readonly messageBoxEmpty: Accessor<boolean>
  readonly findBar: Pick<FindBar, "open" | "input">
  readonly dispatchOutputCommand: (command: OutputWindowCommandType) => void
  /** Removes the temporary box in the transcript. False when none shows. */
  readonly dismissInset: () => boolean
}

interface KeyboardHandlerDeps {
  keymap: Keymap
  exit: () => void
  overlay: Pick<OverlayLayers, "input" | "isOpen">
  questionInput: Pick<QuestionInputContext, "input">
  /** The keys of the project in front, absent while its view failed. The tab
   *  keys and the exit work also then, and a new chat says that the view must
   *  open again first. */
  front: Accessor<ProjectKeys | undefined>
  /** The moves between the tabs of every project. */
  navigation: { next(): void; previous(): void; showAt(index: number): void; closeFront(): void }
  /** The moves to a chat that no tab shows yet. */
  chats: { pin(): void; last(): void; nextNeedsYou(): void }
  /** The arrow that points to the side of the Sessions list, which opens it from an empty message box. */
  openingArrow: Accessor<"left" | "right">
  /** Starts a chat in the project in front. */
  newChat: () => void
  /** Opens the Sessions list while no view is in front, so that the chats of the other projects stay in reach. */
  openSessions: () => void
}

/** ESC ownership below the pre-handler key consumers, in priority order. */
export type EscapeModeId = "interrupt"

/** The terminal's one key handler: it gives each key to the open overlay, then
 *  to the parts of the project in front, then to the keymap. */
export function createKeyboardHandler(deps: KeyboardHandlerDeps) {
  const { overlay, navigation } = deps

  function handleEscape(): void {
    // Idle Escape remains available to the focused editor.
    const front = deps.front()
    if (front?.signals.interruptible()) front.chat.interruptChat()
  }

  /** The escape mode a press would run now, or null when an earlier key
   *  consumer owns Escape. */
  function activeEscapeMode(): EscapeModeId | null {
    const front = deps.front()
    if (overlay.isOpen() || !front) return null
    if (front.signals.pendingQuestion()) return null
    if (front.promptPopup.input({ name: "escape" })) return null
    return front.signals.interruptible() ? "interrupt" : null
  }

  /** Whether the key opens the list like a drawer (PI-INTERACTION-284). A
   *  popup of the prompt and its shell mode claim Escape while they are open,
   *  and an arrow keeps its meaning in them. */
  function opensDrawer(evt: KeyboardEventLike, front: ProjectKeys | undefined): boolean {
    if (evt.name !== deps.openingArrow() || evt.ctrl || evt.meta || evt.shift || evt.super) return false
    return front !== undefined && !front.signals.pendingQuestion() && !front.promptPopup.input({ name: "escape" }) && front.messageBoxEmpty()
  }

  function outputCommand(command: OutputWindowCommandType): (evt: KeyboardEventLike) => void {
    return (evt) => {
      evt.preventDefault?.()
      deps.front()?.dispatchOutputCommand(command)
    }
  }

  // Tab stays with the composer, which must see one inside a paste. A chord that
  // a person bound instead can also be an editing key, such as Ctrl+J.
  function tabCycle(cycle: () => void): (evt: KeyboardEventLike) => void {
    return (evt) => {
      if (evt.name !== "tab") evt.preventDefault?.()
      cycle()
    }
  }

  function tabActivation(index: number): (evt: KeyboardEventLike) => void {
    return (evt) => {
      evt.preventDefault?.()
      navigation.showAt(index)
    }
  }

  // What each resolved binding does. Adding a binding means adding a row to
  // DEFAULT_BINDINGS plus an entry here; the Record is exhaustive over the
  // binding command ids, so the compiler enforces the pairing.
  //
  // Actions that consume a chord the focused textarea also binds must
  // preventDefault (Ctrl+w previously both closed the tab AND deleted a word
  // from the draft - close is async, so the renderable's default still
  // fired).
  const openSessions = (evt: KeyboardEventLike): void => {
    evt.preventDefault?.()
    const open = deps.front()?.openSessionsModal ?? deps.openSessions
    open()
  }

  const bindingActions: BindingActions = {
    help: (evt) => { evt.preventDefault?.(); deps.front()?.openCommandPalette() },
    new: (evt) => { evt.preventDefault?.(); deps.newChat() },
    sessions: openSessions,
    "chat.pin": (evt) => { evt.preventDefault?.(); deps.chats.pin() },
    "chat.last": (evt) => { evt.preventDefault?.(); deps.chats.last() },
    "chat.needs-you": (evt) => { evt.preventDefault?.(); deps.chats.nextNeedsYou() },
    find: (evt) => { evt.preventDefault?.(); deps.front()?.findBar.open() },
    // Browser muscle memory: Ctrl+w closes the tab, deliberately consuming
    // the textarea's "delete word backward" default (see comment above).
    "tab.close": (evt) => { evt.preventDefault?.(); navigation.closeFront() },
    // Ctrl+r acts only while its prompt hint shows, by the same two rules the
    // border layout reads; otherwise the key passes to the focused textarea.
    // An open modal gets the key first (the model modal binds its own Ctrl+r
    // reset), because overlay input routes before the keymap. A fault notice
    // that offers an act shows the chord on it, and nothing resumes meanwhile.
    resume: (evt) => {
      const front = deps.front()
      const faultAction = front?.faultAction()
      if (faultAction) {
        evt.preventDefault?.()
        faultAction.run()
        return
      }
      const hintShown = front?.sessionControls.offered().primary === "resume"
        && shouldShowGlobalHints({ hasPendingQuestion: front.signals.pendingQuestion() !== undefined })
      if (!hintShown) return
      evt.preventDefault?.()
      front.sessionControls.resume()
    },
    "tab.next": tabCycle(() => { navigation.next() }),
    "tab.previous": tabCycle(() => { navigation.previous() }),
    "tab.1": tabActivation(0),
    "tab.2": tabActivation(1),
    "tab.3": tabActivation(2),
    "tab.4": tabActivation(3),
    "tab.5": tabActivation(4),
    "tab.6": tabActivation(5),
    "tab.7": tabActivation(6),
    "tab.8": tabActivation(7),
    "tab.9": tabActivation(8),
    "output.page-up": outputCommand("page-up"),
    "output.page-down": outputCommand("page-down"),
    "output.half-page-up": outputCommand("half-page-up"),
    "output.half-page-down": outputCommand("half-page-down"),
    "output.top": outputCommand("top"),
    "output.bottom": outputCommand("bottom"),
    "output.dismiss": (evt) => { if (deps.front()?.dismissInset()) evt.preventDefault?.() },
  }

  const handleKey = function handleKey(evt: KeyboardEventLike): void {
    if (overlay.input(evt)) return
    if (evt.ctrl && evt.name === "c") { evt.preventDefault?.(); deps.exit(); return }
    const front = deps.front()
    if (front?.findBar.input(evt)) return
    if (deps.questionInput.input(evt)) return
    // The prompt's popups (slash suggestions, history) claim escape (dismiss,
    // not interrupt), plain tab (complete, not session-cycle), and their
    // navigation keys while open; the popups act on them in the prompt
    // textarea's own key handler.
    if (front?.promptPopup.input(evt)) return
    // Escape is interrupt/mode semantics owned by the escape-mode stack above,
    // not a remappable app command.
    if (evt.name === "escape") { handleEscape(); return }
    if (opensDrawer(evt, front)) { openSessions(evt); return }
    const commandId = deps.keymap.resolve(evt)
    if (commandId) bindingActions[commandId](evt)
  }

  return { handleKey, activeEscapeMode }
}
