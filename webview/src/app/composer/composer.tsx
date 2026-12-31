import { createEffect, createMemo, createSignal, on, onCleanup, onMount, Show, untrack } from "solid-js"
import { Key } from "@solid-primitives/keyed"

import { sessionNoun, summaryOf } from "../../client/session/view-state.js"
import { actionKey, controlActionKey } from "../../client/action-key.js"
import { useClient } from "../client-context.js"
import { childCancelRequest } from "../controls/child-cancel.js"
import { createCommandPanel } from "./menus/command-panel.js"
import { CommandsSheet } from "../sheets/commands/commands-sheet.js"
import { commandRefusal } from "../sheets/commands/surfaces.js"
import { insertMention, mentionAt } from "../../../../src/protocol/client/chat/mention.js"
import { offCommandRefusal } from "../../../../src/protocol/client/commands/off-command.js"
import { parseSlashCommand } from "../../../../src/protocol/commands/slash-command.js"
import { UNKNOWN_COMMAND_NOTICE, type SettledSlashRoute } from "../../../../src/protocol/client/commands/slash-route.js"
import type { SlashOwner } from "../../client/actions.js"
import { subagentOutcomeNotice } from "../../../../src/protocol/client/work/session-controls.js"
import type { ConversationInput } from "../../web-module-client.js"
import { createRunControls } from "../../client/reading/run-controls.js"
import { createMentionPanel } from "./menus/mention-panel.js"
import { createAttachMenu } from "./menus/attach-menu.js"
import { createComposerAttachments, transferredFiles } from "./attachments/attachments.js"
import { createShellInput } from "./drafts/person-shell.js"
import { createAutocorrect } from "./drafts/autocorrect.js"
import { AttachmentPicker } from "./attachments/attachment-picker.js"
import { CLAIMED_ELSEWHERE, isBareTypingKey } from "./composer-claim.js"
import { Icon, ICONS } from "../controls/icons.js"
import { appleKeyboard } from "../controls/mod-key.js"
import type { FrontendQuestionBlock } from "../../client/questions/question-answer.js"
import { createQuestionAttention, createQuestionInteractions, QuestionPanel } from "./questions/question-panel.js"
import { publishPaneHeight } from "../transcript/transcript-scroll.js"
import type { SessionDrafts } from "../../client/session/residents/session-holds.js"
import { ModelButton } from "../sheets/models/model-button.js"
import { ReadingNotUpdated } from "../sheets/sheet.js"
import "../../styles/composer.css"
import { ComposerCheckpointSchema, type ComposerCheckpointSource } from "../../client/input/input-reload-checkpoint.js"
import { forgetUndoHistory } from "../../client/input/undo-history.js"
import { Schema } from "effect"
import { createComposerSessionDrafts } from "./drafts/composer-session-drafts.js"
import { atHistoryEdge, browseHistory, createProjectHistory, draftOf, focusRecalled, historyRows, sentMessages, type ComposerText } from "./composer-history.js"

/** What a send answers while the shown agent's row is read. The terminal says the same. */
const AGENT_WAITS = "This agent is not ready yet. Your text stays here."

type SlashCommand = NonNullable<ReturnType<typeof parseSlashCommand>>

/** What the app can ask the composer to do from outside it. */
export interface ComposerHandle extends ComposerCheckpointSource {
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a composer checkpoint that a previous page load saved in browser or editor storage
  adopt(checkpoint: unknown): void
  focus(): void
  insertText(text: string): void
  appendInput(sessionId: string, input: import("../../../../src/protocol/runtime/app-service-types.js").ProtocolChatInputObject): void
  /** Opens the slash panel when empty, or Commands without editing unsent work. */
  openCommands(): void
  /** Starts an `@` at the caret, which opens the file picker. */
  openMentions(): void
  /** Opens the device's file chooser; what it picks attaches to the next message. */
  pickFiles(): void
  /** Takes the message `entryId` names, or the newest one that did not go
   *  through, out of the transcript and puts its words and files here for
   *  editing, after any draft. A message that waits for the connection
   *  stays, and the page says why. */
  recallLocal(entryId?: string): void
}

/** The composer: the primary affordance, and the one place the keyboard lives.
 *
 *  Enter sends and Shift+Enter breaks a line, because this is a chat input
 *  first and a text editor second. A touch keyboard has no practical
 *  Shift+Enter, so there Return breaks a line in a message and the Send
 *  button sends it (PI-INTERACTION-058). Arrow keys at the edges of the text walk
 *  history the way a shell does; a leading slash opens the command panel and
 *  the panel owns its keys while it is open. Escape skips a docked question,
 *  and with none it interrupts a running turn, the way it does in the terminal. */
export function Composer(props: {
  readonly register: (handle: ComposerHandle) => void
  /** Module-owned input copy and restrictions for this conversation. */
  readonly input?: () => ConversationInput | undefined
}) {
  const client = useClient()
  const state = client.state
  const interrupt = () => { if (!controls().held && controls().interrupt) client.actions.interrupt() }
  const resume = () => { if (!controls().held && state().windowCurrent) client.actions.resume() }
  /** Whether a run control's action on the open session waits on the runtime. */
  const working = (control: "interrupt" | "resume" | "stop") => {
    const sessionId = state().sessionId
    return client.actions.working(control === "stop" || sessionId === undefined ? actionKey(control, sessionId) : controlActionKey(control, sessionId)) || undefined
  }
  /** The command, launch, or recall the composer last started: whether it
   *  runs in a session, as the actions layer answers, and the words that name
   *  it. The composer keeps only which one it started, because the draft that
   *  named it is gone once the composer clears. It shows only in the session
   *  it runs in, because one composer serves every session. */
  const [started, setStarted] = createSignal<{ readonly runs: (sessionId: string | undefined) => boolean; readonly label: string }>()
  const startedRunning = (): string | undefined => {
    const action = started()
    return action !== undefined && action.runs(state().sessionId) ? action.label : undefined
  }
  /** Whether a command the composer took waits for the command catalog. */
  const [awaitingCatalog, setAwaitingCatalog] = createSignal(false)
  /** The one holder of the box's text, the history position, and the draft
   *  that history holds aside. */
  const [box, setBox] = createSignal<ComposerText>({ kind: "live", text: "" })
  const draft = createMemo(() => box().text)
  /** Shows a draft that moved here from another place, which is not an edit. */
  const showDraft = (text: string): void => {
    setBox({ kind: "live", text })
    forgetUndoHistory()
  }
  /** Every other write of the text, except history navigation, is the person's edit, so it is live. */
  const setDraft = (next: string | ((current: string) => string)): void => {
    drafts.edited()
    setBox((current) => ({ kind: "live", text: typeof next === "string" ? next : next(current.text) }))
  }
  // Where the caret is, kept beside the draft: the `@` picker reads the token
  // the caret is in, which the text alone cannot say.
  const [caret, setCaret] = createSignal(0)
  let composer: HTMLTextAreaElement | undefined
  const syncCaret = (): void => { if (composer) setCaret(composer.selectionStart) }

  /** Files waiting to ride with the next message, from the chooser, a paste,
   *  or a drop. A file that cannot attach is reported in words and skipped. */
  const fileFailure = (source: string | undefined, message: string) => {
    drafts.refuseFile(source)
    client.report("warning", message)
  }
  const attachments = createComposerAttachments()
  const holdsFiles = () => attachments.preparing() || attachments.items().length > 0
  const removeFile = (marker: string) => {
    drafts.edited()
    attachments.remove(marker)
  }
  /** Adds files to the draft. An agent view's composer takes words only,
   *  so it says that and adds nothing. */
  const addFiles = (files: readonly File[]) => {
    if (props.input?.()?.wordsOnly) {
      client.report("warning", "This message takes words only, so the file was not added.")
      return
    }
    const source = state().sessionId
    const refuse = (message: string) => fileFailure(source, message)
    void attachments.add(files, refuse).catch(() => refuse("Flywheel could not read the file."))
  }
  let fileInput: HTMLInputElement | undefined
  const [dropping, setDropping] = createSignal(false)
  const pickFiles = (): void => fileInput?.click()
  const history = createProjectHistory(client.host, message => client.report("warning", message))
  const attachMenu = createAttachMenu({
    rows: [
      { id: "add-files", label: "Attach files", description: "Attach images or text files from this device", run: pickFiles },
      { id: "mention-file", label: "Mention a project file", description: "Put a project file's path into the message for the agent to read", run: () => handle.openMentions() },
      { id: "history", label: "History", description: "Recall messages and commands from this project on this device", run: openHistory },
    ],
  })
  // A memo, because every repaint publishes the session's id again and only another session closes the menu.
  createEffect(on(createMemo(() => state().sessionId), attachMenu.close, { defer: true }))

  function openHistory(): void {
    const rows = historyRows(history.read(), handle.insertText, state().busy || state().localSubmissions.length ? () => {
      if (!recallLocal()) recallQueued(() => client.report("info", "No pending message to recall."))
    } : undefined)
    if (!rows.length) client.report("info", "No history for this project on this device yet.")
    else attachMenu.show("History", rows)
  }

  const selectedRow = () => summaryOf(state(), state().sessionId)
  /** Whether the runtime has yet to say what the shown agent takes. The person's text stays, and nothing acts. */
  const agentWaits = () => props.input?.()?.waiting === true
  // A module's input addresses an agent, also before the agent's row arrives.
  const child = () => props.input?.() !== undefined || selectedRow()?.kind === "subagent" || selectedRow()?.kind === "workflow-agent"
  // Interrupt, Resume, and Cancel for the open session, whatever its kind,
  // from its row, the one reader of what the runtime admits (ARCH-PROTOCOL-050,
  // PI-INTERACTION-043, PI-INTERACTION-103, PI-INTERACTION-044, PI-INTERACTION-115, PI-AGENT-020); the composer
  // holds no control state of its own. Interrupt is offered only while
  // there is something to interrupt and Resume only while there is not: the
  // row admits both from durable evidence, and the live status says which
  // applies now.
  const controls = createRunControls({ state, row: selectedRow, child, waits: agentWaits, statusDue: () => props.input?.()?.statusDue })
  const editable = () => !child() || controls().message
  /** The title of an agent's run control, or why it does nothing while the last agent's control stands in. */
  const controlTitle = (title: string) => controls().held ? AGENT_WAITS : title
  /** Resume keeps its place while the window is read again, and waits for it, because the run may have resumed elsewhere. */
  const resumeButton = (title: string) =>
    <button data-input-focus={focusKey("resume")} class="composer-stop" title={controlTitle(state().windowCurrent ? title : "Waiting for the latest messages")} aria-label="Resume"
      aria-disabled={controls().held || !state().windowCurrent || undefined} aria-busy={working("resume")} onClick={resume}>
      <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M3 1.5v13l11-6.5z" />
      </svg>
    </button>
  const composerPlaceholder = () => {
    const running = startedRunning()
    if (running !== undefined) return running
    const input = props.input?.()
    if (input !== undefined) return input.placeholder
    if (child()) return controls().message ? `Message this ${sessionNoun(selectedRow()?.kind)}` : `This ${sessionNoun(selectedRow()?.kind)} is read-only`
    return "Send a message"
  }

  /** The composer's height follows its content up to the CSS ceiling, past
   *  which the textarea scrolls on its own. One effect covers every path that
   *  sets the draft (typing, a suggestion, an inserted selection) rather than
   *  each call site remembering to resize. */
  function grow(element: HTMLTextAreaElement): void {
    element.style.height = "auto"
    element.style.height = `${element.scrollHeight}px`
  }
  createEffect(() => {
    draft()
    if (composer) grow(composer)
  })

  const asCommand = createMemo(() => parseSlashCommand(draft()))

  const questionAttention = createQuestionAttention(client, draft)
  const builtIn = (token: string) => {
    const name = token.toLowerCase()
    return state().builtInCommands.find((command) => command.id === name || command.aliases.includes(name))
  }
  const commandHeld = (opens: string | undefined) => {
    if (!client.submissionHeld?.()) return false
    if (state().stage !== "needs_provider" || opens === undefined) return true
    const surface = client.surface(opens)
    return surface?.action === true || surface?.listed?.() === false
  }
  const submissionHeld = createMemo(() => {
    if (attachments.preparing()) return true
    if (!client.submissionHeld?.()) return false
    if (state().stage !== "needs_provider" || attachments.items().length > 0 || !draft().trimStart().startsWith("/")) return true
    // Unknown tokens still need the catalog wait or a refusal, never a provider.
    const command = asCommand()
    const known = command && builtIn(command.name)
    return known !== undefined && commandHeld(known.opens)
  })
  const heldReason = () => attachments.preparing() ? "Wait for the files to load, then send again." : "Waiting for Flywheel and a connected provider. Your draft is kept."

  /** Attachments make the draft a message. A known catalog token followed by
   *  whitespace starts command arguments. Other single-line slash text stays
   *  searchable as an action label. */
  const panelQuery = createMemo((): string | undefined => {
    const text = draft()
    if (questionAttention.panelHidden() || holdsFiles() || !text.startsWith("/") || text.includes("\n")) return undefined
    if (text === "/") return ""
    const command = asCommand()
    if (!command || !state().builtInCommands.length) return undefined
    const exact = builtIn(command.name)
    if (exact) {
      if (/\s/.test(text)) return undefined
      if (exact.opens !== undefined) {
        const surface = client.surface(exact.opens)
        if (!surface || surface.listed?.() === false) return undefined
      }
    } else if (offCommandRefusal(state().offCommands, command.name)) return undefined
    return text.slice(1)
  })

  const panel = createCommandPanel({
    client,
    query: panelQuery,
    chooseCommand: (token, complete) => {
      setDraft(`/${token}${complete ? " " : ""}`)
      if (!complete) submit()
    },
    // Clears the draft only. Focus is already in the composer when the panel
    // closes from its keyboard, a mousedown pick never moved it, and a row
    // that opened a sheet has just handed it to the sheet, which pulling it
    // back would hide behind the modal.
    close: () => setDraft(""),
  })

  /** Each session keeps its own unsent words and files, so a person who checks another session and
   *  comes back finds the message as they left it, and words typed for one
   *  session never go to another. The new chat's pane keeps its own while no
   *  session is open, and the chat its first message creates takes over
   *  what the person typed while the runtime created it. */
  const activeDraft = () => ({ text: draftOf(box()), attachments: attachments.toInput("").attachments })
  const subagentFinished = () => {
    const row = selectedRow(); return row?.kind === "subagent" && row.runOutcome === "completed"
  }
  const outcomeNotice = () => subagentOutcomeNotice(selectedRow())
  const pageDrafts: SessionDrafts = client.residents.drafts ?? { inactive: new Map() }
  const composing = () => untrack(() => draftOf(box()).length > 0 || holdsFiles())
  pageDrafts.composing = composing
  onCleanup(() => { if (pageDrafts.composing === composing) pageDrafts.composing = undefined })
  const drafts = createComposerSessionDrafts({
    sessionId: () => state().sessionId, chatSessionId: () => state().chatSessionId, created: () => client.residents.destination.created === true,
    finished: (id) => (id === state().sessionId && state().windowCurrent && subagentFinished()) || (id !== undefined && props.input?.()?.finished?.(id) === true),
    continues: (left, next) => props.input?.()?.continues?.(left, next) === true,
    inactive: pageDrafts.inactive, orphaned: pageDrafts.orphaned, read: activeDraft,
    write: (input) => { showDraft(input.text); attachments.adopt(input.attachments ?? []) }, commit: showDraft,
    send: (input) => { history.add(input.text); return client.actions.send(input.text, input.attachments) },
    report: () => client.report("info", "The agent finished. Your unsent draft is in the session's composer."),
  })
  const focusKey = (action: string, item?: string) => JSON.stringify(["composer", state().sessionId ?? null, action, item])
  const shell = createShellInput({
    draft, edit: setDraft, field: () => composer, focusKey, accepted: drafts.acceptCommand, fileRefused: drafts.fileRefused,
    files: holdsFiles,
    otherInput: () => props.input?.() !== undefined,
  })
  const touch = matchMedia("(pointer: coarse)").matches
  const returnKey = createMemo(() => {
    if (shell.active()) return "go"
    // A draft with files is a message even when its words start with a slash.
    if (touch && (holdsFiles() || !draft().trimStart().startsWith("/"))) return "enter"
    return "send"
  })
  const autocorrect = createAutocorrect({ field: () => composer, focusKey, touch, returnKey })
  const mention = createMentionPanel({
    client,
    token: () => shell.active() ? undefined : mentionAt(draft(), caret()),
    pick: (entry) => {
      const token = mentionAt(draft(), caret())
      if (!token) return
      const next = insertMention(draft(), token, entry.path, entry.directory)
      setDraft(next.text)
      composer?.focus()
      composer?.setSelectionRange(next.caret, next.caret)
      setCaret(next.caret)
    },
  })

  function moveHistory(delta: 1 | -1): boolean {
    const next = browseHistory(box(), sentMessages(state().blocks), delta)
    if (next === undefined) return false
    setBox(next)
    focusRecalled(composer)
    return true
  }

  const clear = () => {
    setDraft("")
    forgetUndoHistory()
    if (composer) composer.style.height = "auto"
  }

  const submit = () => {
    if (shell.active()) return shell.run()
    const text = draft().trim()
    const attached = attachments.items().length > 0
    if (submissionHeld()) {
      if (attachments.preparing()) client.report("info", heldReason())
      else if (state().stage === "needs_provider" && (attached || (text && !text.startsWith("/")))) client.openSheet("providers")
      return
    }
    if (child() && !controls().message) return
    if (agentWaits()) {
      if (text) client.report("info", AGENT_WAITS)
      return
    }
    // A message with files is a message, even when its words start with a
    // slash, as in the terminal. Any other leading token is a command in
    // every view, so an agent view refuses an unknown one too (PI-INTERACTION-081).
    if (!attached && text.startsWith("/")) {
      const command = asCommand()
      if (command === undefined) client.report("warning", UNKNOWN_COMMAND_NOTICE)
      else submitCommand(command, draft())
      return
    }
    if (selectedRow()?.kind === "subagent") { drafts.submitChild(draft()); return }
    history.add(text)
    // An agent view's message is words for one item or agent: no file,
    // because an agent reads text only.
    if (props.input?.()?.wordsOnly) {
      if (text.length === 0) return
      const source = state().sessionId
      clear()
      // A refused message comes back into the agent's empty composer, so the
      // person can address it again.
      void client.actions.send(text).then((sent) => { if (!sent) drafts.restore(source, text) })
      return
    }
    if (text.length === 0 && !attached) return
    sendDraft(text)
  }

  /** Only typed commands own draft text to clear or restore. */
  function submitCommand(command: SlashCommand, text?: string): void {
    const source = state().sessionId
    const routing = client.actions.routeSlashCommand(command.name)
    function settle(settled: SettledSlashRoute<SlashOwner>): void {
      if (client.signal.aborted) return
      let refusal: string | undefined
      if (source !== state().sessionId) refusal = "The view changed before the command ran. Try again."
      else if (settled.kind === "loading") refusal = settled.notice
      else if (settled.kind === "unowned") refusal = UNKNOWN_COMMAND_NOTICE
      else if (settled.route.kind === "refused") refusal = settled.route.refusal
      else {
        refusal = commandRefusal(client, settled.route.command, command.args)
        if (refusal === undefined && commandHeld(settled.route.command.opens)) refusal = heldReason()
      }
      const restore = text === undefined ? undefined : () => drafts.restore(source, text)
      if (refusal !== undefined) {
        client.report("warning", refusal)
        if (routing.kind === "waiting") restore?.()
        return
      }
      if (text !== undefined) {
        history.add(text)
        // A surface may change the active pane or capture its draft synchronously.
        if (routing.kind !== "waiting") clear()
      }
      setStarted({ runs: (id) => client.actions.commandWorking(id, command.name, command.args), label: `Running /${command.name}…` })
      client.actions.invokeCommand(command.name, command.args, restore)
    }
    if (routing.kind !== "waiting") return settle(routing)
    if (text !== undefined) clear()
    setAwaitingCatalog(true)
    setStarted({ runs: (id) => id === source && awaitingCatalog(), label: `Running /${command.name}…` })
    void routing.settled.then((settled) => {
      setAwaitingCatalog(false)
      settle(settled)
    })
  }

  function sendDraft(text: string): void {
    const input = attachments.toInput(text)
    // The message shows in the transcript at once, as queued, so the
    // composer clears in the same tap: in the open session, or with none
    // open in the new chat the send moves to. A failed send stays there,
    // marked as not delivered, until the person takes it back to edit.
    for (const item of attachments.items()) attachments.remove(item.marker)
    clear()
    void client.actions.send(input.text, input.attachments)
  }

  /** A message that did not go through, taken back from the transcript with
   *  its files. Up on an empty composer takes the newest before anything
   *  else, the way the terminal does; a message's Edit control takes that
   *  message. True when Up ends here: a message that waits for the
   *  connection stays where it is, and the action says why. */
  function recallLocal(entryId?: string): boolean {
    const recalled = client.actions.recallLocal(entryId)
    if (recalled?.kind !== "input") return recalled !== undefined
    drafts.recall(state().sessionId, recalled.input)
    focusRecalled(composer)
    return true
  }

  /** The message the runtime is holding for the next turn, recalled into the
   *  composer for editing. `nothingQueued` runs only when no message waits,
   *  in this call unless the runtime had to say so, and never for a message
   *  that stays, which the action reports (PI-INTERACTION-227). */
  function recallQueued(nothingQueued: () => void): void {
    const source = state().sessionId
    if (client.actions.working(actionKey("recall-queued", source))) return
    const answer = client.actions.recallQueued()
    if (!(answer instanceof Promise)) {
      if (answer.kind === "history") nothingQueued()
      return
    }
    setStarted({ runs: (sessionId) => client.actions.working(actionKey("recall-queued", sessionId)), label: "Recalling the queued message…" })
    void answer.then((recalled) => {
      if (recalled.kind === "input") {
        drafts.recall(source, recalled.input)
        if (source === state().sessionId) composer?.focus()
      } else if (recalled.kind === "history" && source === state().sessionId && draft().length === 0) nothingQueued()
    })
  }

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.isComposing) return
    if (event.key === "Escape" && shell.active()) {
      event.preventDefault()
      shell.back()
      return
    }
    if (mention.onKeyDown(event)) return
    if (panel.onKeyDown(event)) return
    if (event.key === "Enter" && !event.shiftKey && returnKey() !== "enter") {
      event.preventDefault()
      submit()
      return
    }
    const question = pendingQuestion()
    if (event.key === "Escape" && question !== undefined) {
      // Escape skips the question at the prompt; it interrupts only while no
      // question waits (PI-INTERACTION-009, PI-INTERACTION-043).
      event.preventDefault()
      if (state().windowCurrent) questionInteractions.skip(client.actions, question.sessionId, question.block)
      return
    }
    if (event.key === "Escape" && controls().interrupt && !controls().held) {
      // An open agent keeps its scope even when its address is unavailable.
      event.preventDefault()
      interrupt()
      return
    }
    if (event.key === "ArrowUp" && atHistoryEdge(composer, "up")) {
      if (draft().length === 0) {
        event.preventDefault()
        if (attachments.items().length > 0 || !recallLocal()) recallQueued(() => { moveHistory(1) })
      } else if (moveHistory(1)) event.preventDefault()
      return
    }
    if (event.key === "ArrowDown" && atHistoryEdge(composer, "down") && moveHistory(-1)) event.preventDefault()
  }

  const handle: ComposerHandle = {
    appendInput: drafts.appendInput,
    settled: attachments.settled,
    capture: () => ({ ...drafts.capture(), active: activeDraft(), questions: questionInteractions.capture() }),
    adopt: (bytes) => {
      const saved = Schema.decodeUnknownSync(ComposerCheckpointSchema)(bytes)
      const active = drafts.adopt(saved)
      questionInteractions.adopt(saved.questions)
      attachments.adopt(active?.attachments ?? [])
      showDraft(active?.text ?? "")
    },
    focus: () => composer?.focus(),
    insertText: (text) => {
      setDraft((current) => (current.length === 0 ? text : `${current}\n${text}`))
      composer?.focus()
    },
    openCommands: () => {
      if (draft().length || attachments.preparing() || attachments.items().length) {
        client.openLocalSheet(() => <CommandsSheet onPick={name => submitCommand({ name, args: undefined })} />)
        return
      }
      setDraft("/")
      composer?.focus()
    },
    pickFiles,
    recallLocal: (entryId) => { recallLocal(entryId) },
    openMentions: () => {
      // A bare slash query is the command panel's, not a message: the row
      // that got here replaces it rather than mentioning a file after it.
      const current = /^\/\S*$/.test(draft()) ? "" : draft()
      const next = current.length === 0 || /\s$/.test(current) ? `${current}@` : `${current} @`
      setDraft(next)
      composer?.focus()
      composer?.setSelectionRange(next.length, next.length)
      setCaret(next.length)
    },
  }

  // Typing from anywhere lands here, as it does in the TUI. Focus moves in
  // keydown, before the browser inserts the character, so the key itself
  // becomes the first thing in the draft rather than being dropped. The window
  // hears a key after every document listener, so a bracket that moved the
  // agent view is already taken here and focus stays out of the composer.
  const apple = appleKeyboard(navigator.platform)
  const claim = (event: KeyboardEvent) => {
    if (event.defaultPrevented || !composer || composer.closest("[inert]") || document.activeElement === composer || !isBareTypingKey(event, apple)) return
    if (event.target instanceof Element && event.target.closest(CLAIMED_ELSEWHERE)) return
    composer.focus()
    const end = composer.value.length
    composer.setSelectionRange(end, end)
  }
  globalThis.addEventListener("keydown", claim)
  onCleanup(() => globalThis.removeEventListener("keydown", claim))

  /** The question the agent is waiting on, if any. It docks here, as in the
   *  TUI; the command panel takes precedence while a slash is being typed. A
   *  child asks its parent, never the person, so a child's pane docks none. */
  const questionInteractions = createQuestionInteractions()
  props.register(handle)
  // The question projection is the one authority on what waits (ARCH-PROTOCOL-068):
  // every settlement path advances it, including one no live transcript patch
  // reports. Once a current reading no longer names the question a session
  // docked, its picks retire, so an old window that shows it again starts clean.
  const dockedBySession = new Map<string, string>()
  createEffect(() => {
    const { windowCurrent, sessionId, pendingQuestion: waiting } = state()
    if (!windowCurrent || sessionId === undefined) return
    const docked = dockedBySession.get(sessionId)
    if (docked !== undefined && docked !== waiting?.toolUseId) questionInteractions.forget(sessionId, docked)
    if (waiting === undefined) dockedBySession.delete(sessionId)
    else dockedBySession.set(sessionId, waiting.toolUseId)
  })
  const pendingQuestion = createMemo<{ readonly sessionId: string; readonly block: FrontendQuestionBlock } | undefined>((previous) => {
    const sessionId = state().sessionId
    if (child() || sessionId === undefined) return undefined
    // A kept window shown before its merge may name a question another
    // client already answered. Keep its form, but hold settlement until current.
    if (!state().windowCurrent && previous?.sessionId === sessionId) return previous
    const block = state().pendingQuestion
    return block === undefined ? undefined : { sessionId, block }
  })
  const dockedQuestions = () => {
    const pending = pendingQuestion()
    return pending === undefined ? [] : [pending]
  }

  // The composer floats over the pane, so the pane learns its height from it:
  // the transcript keeps that much room below the newest output, a landing
  // centers its row above it, and the jump control sits just above it. The
  // field grows with its text and a docked question can be any height.
  let footer: HTMLElement | undefined
  onMount(() => {
    if (footer) onCleanup(publishPaneHeight(footer, "--fw-composer-height", createMemo(() => pendingQuestion()?.block.toolUseId)))
  })

  return (
    <footer class="composer" ref={(el) => (footer = el)}>
      {attachMenu.view()}
      {mention.view()}
      {panel.view()}
      <Key each={dockedQuestions()} by={(question) => `${question.sessionId}\u0000${question.block.toolUseId}`}>
        {(question) => <QuestionPanel block={() => question().block} sessionId={() => question().sessionId} interactions={questionInteractions} current={() => state().windowCurrent} hidden={() => panel.open() || (shell.active() && !questionAttention.panelHidden())} expand={questionAttention.request} />}
      </Key>

      {/* Part of the composer, so the transcript keeps room for it as for the box, and its first rows never move. */}
      <Show when={props.input?.()?.source}>{(source) => <div class="composer-notice"><ReadingNotUpdated of={source().reading} onRetry={() => source().retry()} /></div>}</Show>

      <div
        class="composer-field"
        style={{ display: subagentFinished() ? "none" : undefined }}
        classList={{ dropping: dropping(), "shell-input": shell.active() }}
        // Keep the textarea's focus and keyboard while tapping its actions.
        onPointerDown={(event) => { if (event.target.closest("button")) event.preventDefault() }}
        onMouseDown={(event) => { if (event.target.closest("button")) event.preventDefault() }}
        // A drag carries no file list until it drops, only the fact that it
        // holds files; that is enough to light the card.
        onDragOver={(event) => { if (event.dataTransfer?.types.includes("Files")) { event.preventDefault(); setDropping(true) } }}
        onDragLeave={() => setDropping(false)}
        onDrop={(event) => {
          setDropping(false)
          const files = transferredFiles(event.dataTransfer)
          if (files.length === 0) return
          event.preventDefault()
          addFiles(files)
        }}
      >
        <AttachmentPicker attachments={attachments} remove={removeFile} addFiles={addFiles} focusKey={focusKey} register={el => { fileInput = el }} />
        <Show when={shell.active()}>{shell.target()}</Show>
        <textarea
          data-input-focus={focusKey("text")}
          ref={(el) => (composer = el)}
          // One row, because the grow effect measures with height:auto and a
          // taller rows value becomes the floor scrollHeight can never report
          // below: the box would jump to that height on the first character
          // and refuse to contract past it.
          rows="1"
          placeholder={composerPlaceholder()}
          value={draft()}
          autocapitalize="off"
          autocorrect={autocorrect.corrects() ? "on" : "off"}
          spellcheck={false}
          enterkeyhint={returnKey()}
          disabled={!editable()}
          onInput={(event) => {
            setDraft(event.currentTarget.value)
            setCaret(event.currentTarget.selectionStart)
            grow(event.currentTarget)
          }}
          onFocus={autocorrect.focused}
          onKeyDown={onKeyDown}
          onKeyUp={syncCaret}
          onClick={syncCaret}
          onSelect={syncCaret}
          onPaste={(event) => {
            const files = transferredFiles(event.clipboardData)
            if (files.length === 0) return
            event.preventDefault()
            addFiles(files)
          }}
        />
        <div class="composer-actions">
          <Show when={shell.active()}>{shell.backButton()}</Show>
          <Show when={!child() && !shell.active()}>
            <button class="composer-slash" data-input-focus={focusKey("commands")} title="Settings and commands" aria-label="Commands" onClick={handle.openCommands}>/</button>
          {/* The ways to put something other than typed words into the message:
              files or photos from this device, or a project file's path. Commands
              stay with the slash button beside it, which acts rather than adds. */}
          <button
            class="composer-attach"
            data-input-focus={focusKey("attach")}
            title="Attach files, mention a project file, or recall history"
            aria-label="Add to message"
            aria-haspopup="menu"
            aria-expanded={attachMenu.open()}
            ref={(el) => attachMenu.attachAnchor(el)}
            onClick={() => attachMenu.toggle()}
          >
            <Icon path={ICONS.plus} />
          </button>
          </Show>
          <Show when={editable() && !shell.active()}>{autocorrect.button()}</Show>
          <ModelButton focusKey={focusKey("model")} />
          {/* One slot, the TUI's rule: Send whenever there is something to send,
              which during a turn queues it for the next tool boundary, and
              Interrupt only while the box is empty during a turn. Interrupting
              is how a queued message goes now instead of after the current
              tool call. Resume sits beside it while the session waits to
              continue. */}
          <Show when={!shell.active()} fallback={shell.runButton()}>
          <Show when={!child()} fallback={
            <>
              {/* Interrupt keeps the child's work and Resume continues it
                  from there; Cancel ends it for good (PI-INTERACTION-140). */}
              <Show when={controls().interrupt}>
                <button data-input-focus={focusKey("interrupt")} class="composer-stop" title={controlTitle("Interrupt this agent. Its work so far is kept and it can resume.")} aria-label="Interrupt" aria-disabled={controls().held || undefined} aria-busy={working("interrupt")} onClick={interrupt}>
                  <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <rect x="1" y="1" width="14" height="14" rx="2" />
                  </svg>
                </button>
              </Show>
              <Show when={controls().resume}>{resumeButton("Resume this agent from where it stopped")}</Show>
              <Show when={controls().stop}>
                <button data-input-focus={focusKey("stop")} class="composer-stop" title={controlTitle("Cancel this run for good. It cannot resume.")} aria-label="Cancel" aria-disabled={controls().held || undefined} aria-busy={working("stop")} onClick={() => {
                  const sessionId = state().sessionId
                  if (sessionId === undefined || controls().held) return
                  void client.confirm(childCancelRequest(selectedRow()?.title || "this run", { kind: "subagent", interruptible: controls().interrupt })).then((confirmed) => { if (confirmed) client.actions.stop(sessionId) })
                }}>
                  <Icon path={ICONS.stop} size={16} />
                </button>
              </Show>
              <Show when={controls().message}>
                <button data-input-focus={focusKey("send")} class="composer-send" title={agentWaits() ? AGENT_WAITS : submissionHeld() ? heldReason() : `Message this ${sessionNoun(selectedRow()?.kind)}`} aria-label="Send message" aria-disabled={agentWaits() || submissionHeld() || undefined} disabled={draft().trim().length === 0} onClick={submit}>
                  <Icon path={ICONS.arrowUp} size={16} />
                </button>
              </Show>
            </>
          }>
            <Show when={controls().resume}>{resumeButton("Resume from where it stopped, with no new message")}</Show>
            <Show
              when={controls().interrupt && draft().trim().length === 0 && attachments.items().length === 0}
              fallback={
                <button
                  class="composer-send"
                  data-input-focus={focusKey("send")}
                  title={submissionHeld() ? heldReason() : state().busy ? "Queue for the next tool call. Interrupt the turn to send it now." : "Send"}
                  aria-label={state().busy ? "Queue message" : "Send"}
                  aria-disabled={submissionHeld() || undefined}
                  aria-busy={startedRunning() !== undefined || undefined}
                  disabled={draft().trim().length === 0 && attachments.items().length === 0}
                  onClick={submit}
                >
                  <Icon path={ICONS.arrowUp} size={16} />
                </button>
              }
            >
              <button data-input-focus={focusKey("interrupt")} class="composer-stop" title="Interrupt the turn. Its work so far is kept and it can resume." aria-label="Interrupt" aria-busy={working("interrupt")} onClick={interrupt}>
                <svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                  <rect x="1" y="1" width="14" height="14" rx="2" />
                </svg>
              </button>
            </Show>
          </Show>
          </Show>
        </div>
      </div>
      <Show when={outcomeNotice()}>{(notice) => <p class="composer-finished-notice">{notice()}</p>}</Show>
    </footer>
  )
}
