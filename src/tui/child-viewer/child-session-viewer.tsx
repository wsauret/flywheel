/** @jsxImportSource @opentui/solid */

import { useTerminalSize } from "@tui/context/terminal-size.js"
import { fg as stFg, KeyEvent as NativeKeyEvent, RenderableEvents, StyledText, type PasteEvent, type TextareaRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, onCleanup, untrack, type Accessor } from "solid-js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import type { RuntimeClient } from "../../protocol/runtime/app-service-types.js"
import type { OutputWindowCommandType } from "../transcript/output-window/output-window.js"
import type { SessionSurface } from "../hooks/state/sessions/create-session-surface.js"
import type { TextEntryKeyEvent } from "../terminal/keymap/text-entry.js"
import { useTheme } from "../context/theme.js"
import { childCardStatus, dispatchInterrupt, offeredSessionControls, resumeMutation, resumeNotice, sessionControls, stopMutation, type ControlRefusal } from "../../protocol/client/work/session-controls.js"
import type { HeaderDisplay } from "../hooks/state/create-header-display.js"
import { MARKS, markColor } from "../components/activity/background-mark.js"
import { subagentFacts } from "../../protocol/client/work/subagent-facts.js"
import { readingsLine } from "../components/chrome/reading-text.js"
import { displayWidth, fitChunks } from "../terminal/text.js"
import { ModalFrame, MODAL_FRAME_HORIZONTAL_INSET, sessionViewerBodyHeight, sessionViewerWidth } from "../components/modal/modal-frame.js"
import { bindStyledTextContent } from "../context/find/reactive-text.js"
import { ChildSessionBody, type ChildMessaging, type ChildSessionBodyInput, type ChildSessionBodyProps, type ChildSessionViewProps } from "./child-session-body.js"
import { hold, IDLE, type Held } from "../../protocol/runtime/reading.js"
import { asksRetry, READING_RETRY_HOTKEY } from "../components/modal/reading-retry.js"
import { rowReading, transcriptReading } from "./child-readings.js"
import type { ChatInput } from "../../infra/substrate/events/chat-input.js"
import { handleComposerDown, handleComposerUp } from "../components/composer/composer-recall.js"
import type { ChatSubmissions } from "../../protocol/client/chat/chat-submissions.js"
import { personShellCommand } from "../../protocol/client/chat/person-shell.js"
import { createPromptAttachments } from "../components/composer/attachments/composer-attachments.js"
import type { ComposerAttachSlot } from "../components/composer/attachments/create-composer-attach-slot.js"
import { mergeComposerDrafts } from "../components/composer/composer-draft.js"
import { createComposerEditor, type ComposerEditor, type ComposerSuggestions } from "../components/composer/suggestions/composer-editor.js"
import type { Clipboard } from "../terminal/clipboard.js"
import type { Keymap } from "../terminal/keymap/keymap.js"

type KeyEvent = TextEntryKeyEvent

/** The columns between the session's id and its readings. */
const READINGS_GAP = 2

export interface ChildSessionViewerInput extends ChildSessionBodyInput {
  finish(): void
  onKey(event: KeyEvent): void
  onPaste(text: string, event?: PasteEvent): void
  /** The viewer binds what Left does while the composer is empty or
   *  absent: going back (`close`), as a workflow agent's view does, or
   *  `none`, as a subagent's viewer answers, and Left then moves the
   *  cursor. */
  bindBack(back: () => "close" | "none"): void
  /** The viewer binds what Tab and Shift+Tab do: move to the next or the
   *  previous agent of a workflow, which answers true when the view has
   *  agents to move through. */
  bindAgentMove(move: (direction: 1 | -1) => boolean): void
  /** The viewer reads what failed again when the key asks for it, which
   *  answers true. */
  bindRetry(retry: (event: KeyEvent) => boolean): void
}

/** The shell supplies the agent catalog and shares history, files and clipboard with chat. */
export interface ViewerComposerHost extends ComposerSuggestions {
  readonly keymap: Pick<Keymap, "resolve">
  readonly clipboard: Clipboard
  readonly attachSlot: ComposerAttachSlot
}

/** The one owner of a viewer's attachments, because its composer shows one draft. */
const DRAFT_OWNER = "viewer"

const NO_MESSAGING: ChildMessaging = { admits: () => false, shown: () => false, send: async () => false }

/** One viewer-local input owner, so mounting and popping nested viewers
 * preserves its identity and its draft. A child asks its parent, never the
 * person, so the viewer routes no question input (PI-AGENT-024). Its
 * attachments go through the chat composer's attachment owner, so a pasted
 * image, a dropped image path, and `/attach` become `[Image #n]` markers
 * that the message carries as images (PI-INTERACTION-031). */
export function createChildSessionViewerInput(deps: ViewerComposerHost & {
  onClose: () => void
  /** Routes slash text the way the chat composer does, and resolves true
   *  when a command took it. Slash text is never a message to the agent. */
  dispatchCommand: (text: string) => Promise<boolean>
  /** Says why an attachment did not attach. */
  report: (message: string) => void
}): ChildSessionViewerInput {
  const [text, setText] = createSignal("")
  const [lines, setLines] = createSignal(1)
  let prompt: TextareaRenderable | undefined
  let editor: ComposerEditor | undefined
  let dispatchOutput: ((command: OutputWindowCommandType) => void) | undefined
  let messaging = NO_MESSAGING
  let back: () => "close" | "none" = () => "none"
  let moveAgent: (direction: 1 | -1) => boolean = () => false
  let retry: (event: KeyEvent) => boolean = () => false
  let submitting = false
  // A send or recall can settle after the same prompt takes a new assignment.
  let assignment = 0
  // A rewrite of the whole draft passes through an empty buffer; its markers
  // are not deleted by the person, so their loading images stay claimed.
  let rewriting = false
  // The extmark styles resolve against the textarea's own syntax style.
  const promptSyntax = { resolveStyleId: (name: string) => prompt?.syntaxStyle?.resolveStyleId(name) }
  const attachments = createPromptAttachments(() => promptSyntax, () => DRAFT_OWNER, deps.clipboard, {
    onChange: edited, onReady: edited, report: deps.report,
    // The composer hid while the image loaded, and the draft outlives it.
    onBackgroundSettled(_owner, marker, result) {
      if (typeof result === "string") writeDraft(draftText().replace(marker, () => result))
      else attachments.restore([...attachments.serialize(draftText()), result])
    },
  })
  const draftText = (): string => prompt?.plainText ?? untrack(text)
  function writeDraft(value: string): void {
    if (!prompt) { setText(value); return }
    rewriting = true
    try { prompt.clear(); prompt.insertText(value) } finally { rewriting = false }
    edited()
  }
  function measure(): void {
    setText(prompt?.plainText ?? "")
    setLines(Math.max(1, prompt?.editorView.getTotalVirtualLineCount() ?? 1))
  }
  function edited(): void {
    if (rewriting) return
    editor?.historyPopup.close()
    attachments.reconcilePendingMarkers()
    measure()
    attachments.syncExtmarks()
  }
  function returnDraft(): void {
    const value = draftText()
    if (value.length > 0 && messaging.returnDraft) {
      messaging.returnDraft(attachments.toSubmission(value))
      writeDraft("")
      attachments.clear()
    }
  }
  /** Removes the accepted text from the front of the draft, keeping what the
   *  person typed while the submission was in flight. */
  function removeSubmitted(raw: string): boolean {
    const current = draftText()
    if (!current.startsWith(raw)) return false
    writeDraft(current.slice(raw.length))
    return true
  }
  /** Waits for the images this message names to load, as the chat composer
   *  does, and never sends a message whose image failed. */
  async function sendMessage(raw: string, value: string, started: number): Promise<boolean> {
    const to = messaging.sessionId?.()
    if (!attachments.hasPending(value, DRAFT_OWNER)) return messaging.send(attachments.toSubmission(value), to)
    const input = await attachments.prepareSubmission(value, DRAFT_OWNER)
    if (!input || started !== assignment) return false
    if (draftText() !== raw) {
      deps.report("The message changed while an image was loading. Press Enter to send.")
      return false
    }
    return messaging.send(input, to)
  }
  /** Whether the shown composer's agent takes an action now. While the agent
   *  is not read yet, the draft stays and the person hears why. */
  function admitted(): boolean {
    if (messaging.admits()) return true
    deps.report("This agent is not ready yet. Your text stays here.")
    return false
  }
  function submit(): void {
    if (!messaging.shown()) return
    if (draftText().trim() === "" || !admitted()) return
    const raw = draftText()
    if (personShellCommand(raw) !== undefined) {
      deps.report("Run shell commands in a session, not in an agent view.")
      return
    }
    const value = raw.trim()
    if (!value || submitting) return
    submitting = true
    const started = assignment
    // A command keeps the attachment state: `/attach` captured this draft and
    // adds its files once the chooser closes.
    const command = value.startsWith("/")
    const submission = command ? deps.dispatchCommand(value) : sendMessage(raw, value, started)
    void submission.then((accepted) => {
      if (!accepted) return
      deps.history.add(raw)
      if (removeSubmitted(raw) && !command) attachments.restore(attachments.serialize(draftText()))
    }).finally(() => { submitting = false; if (started !== assignment) returnDraft() })
  }
  return {
    text,
    lines,
    finish() { assignment++; if (!submitting) returnDraft() },
    mountEditor() {
      const slashCatalog = createMemo(deps.slashCatalog)
      const mounted = createComposerEditor({
        ...deps, slashCatalog, inputText: text, replaceContent: writeDraft, edited, submit,
        completableNames: () => slashCatalog().flatMap(row => [row.id, ...(row.aliases ?? [])]),
      })
      editor = mounted
      onCleanup(() => { if (editor === mounted) editor = undefined })
      return mounted
    },
    attach(value) {
      prompt = value
      // The draft outlives the textarea: a composer that hides and shows
      // again takes the draft back.
      value.once(RenderableEvents.DESTROYED, () => { if (prompt === value) prompt = undefined })
      const draft = untrack(text)
      if (draft.length > 0 && value.plainText.length === 0) value.insertText(draft)
      value.onContentChange = edited
      attachments.attach(value)
      value.once(RenderableEvents.DESTROYED, deps.attachSlot.register(attachments.captureAppender))
      editor?.attach(value, attachments.syncExtmarks, measure)
      measure()
    },
    focus() { prompt?.focus() },
    onKey(event) {
      event.preventDefault?.()
      if (retry(event)) return
      if (messaging.shown() && prompt && editor?.handleKey(event, prompt)) return
      if (event.name === "escape") { deps.onClose(); return }
      if (event.name === "left" && (!messaging.shown() || untrack(text) === "") && back() === "close") {
        deps.onClose()
        return
      }
      if (event.name === "tab" && moveAgent(event.shift === true ? -1 : 1)) return
      if (event.name === "pageup" || event.name === "pagedown") {
        dispatchOutput?.(event.name === "pageup" ? "page-up" : "page-down")
        return
      }
      if (!messaging.shown()) return
      const shortcut = deps.keymap.resolve(event)
      if (shortcut && deps.slashCatalog().some(command => command.id === shortcut)) {
        if (!admitted()) return
        void deps.dispatchCommand(`/${shortcut}`)
        return
      }
      if (event.name === "v" && (event.ctrl || event.super)) {
        void attachments.pasteFromClipboard(DRAFT_OWNER).then((pasted) => { if (pasted) edited() })
        return
      }
      if (event.name === "up" && prompt && handleComposerUp(prompt, event, {
        ready: messaging.ready?.() ?? true,
        queued: () => messaging.recall?.() ?? { kind: "history" },
        restore: () => {},
        history: () => editor?.historyPopup.open(),
        settle: (recall) => {
          const asked = editor
          const owner = messaging
          const sessionId = owner.sessionId?.()
          const started = assignment
          void recall.then((recalled) => {
            if (recalled.kind !== "input") {
              if (recalled.kind === "history" && started === assignment && asked === editor && messaging.shown() && !draftText()) asked?.historyPopup.open()
              return
            }
            const { input } = recalled
            if (started !== assignment || sessionId !== messaging.sessionId?.()) {
              owner.returnDraft?.(input)
              return
            }
            const current = draftText()
            const merged = mergeComposerDrafts(
              { text: current, pastes: [], attachments: attachments.serialize(current) },
              { text: input.text, pastes: [], attachments: input.attachments ?? [] },
            )
            writeDraft(merged.text)
            attachments.restore(merged.attachments)
          })
        },
      })) return
      if (event.name === "down" && prompt && handleComposerDown(prompt, event)) return
      prompt?.handleKeyPress(new NativeKeyEvent({
        name: event.name, ctrl: event.ctrl ?? false, meta: event.meta ?? false, shift: event.shift ?? false,
        super: event.super, option: false, number: false, sequence: event.sequence ?? event.raw ?? event.name,
        raw: event.raw ?? event.sequence ?? "", eventType: "press", source: "raw",
      }))
      measure()
    },
    onPaste(pastedText, event) {
      if (!messaging.shown()) return
      if (event?.metadata?.mimeType?.startsWith("image/") && attachments.handlePaste(event)) { edited(); return }
      const normalized = pastedText.replaceAll("\r\n", "\n").replaceAll("\r", "\n")
      if (!attachments.claimPasteText(normalized)) prompt?.insertText(normalized)
      measure()
    },
    submit,
    bindOutput(dispatch) { dispatchOutput = dispatch },
    bindMessaging(value) { messaging = value },
    bindBack(value) { back = value },
    bindAgentMove(value) { moveAgent = value },
    bindRetry(value) { retry = value },
  }
}

export interface ChildSessionViewerProps extends ChildSessionViewProps, Pick<ChildSessionBodyProps, "active" | "focused"> {
  readonly sessionId: string
  createSurface: (sessionId: () => string | undefined) => SessionSurface
  input: ChildSessionViewerInput
  appService: Pick<RuntimeClient, "dispatch" | "query">
  submissions: Pick<ChatSubmissions, "send" | "recallQueued" | "recalled">
  onClose: () => void
  showToast: (opts: { message: string; variant: "info" | "warning" | "error" | "success"; duration?: number }) => void
  /** The readings that the person chose for the header, for this child. */
  readingsOf: HeaderDisplay["readingsOf"]
  returnDraft?: ChildMessaging["returnDraft"]
  inputReady?: Accessor<boolean>
}

/** A subagent is an ordinary session inside modal chrome. Only navigation
 * is specialized: child links push another viewer and Close pops this one.
 * A workflow opens as its full-size card instead. */
export function ChildSessionViewer(props: ChildSessionViewerProps) {
  const dimensions = useTerminalSize()
  const { theme } = useTheme()
  const surface = untrack(() => props.createSurface(() => props.sessionId))
  const width = createMemo(() => sessionViewerWidth(dimensions().width))
  const contentWidth = () => width() - MODAL_FRAME_HORIZONTAL_INSET
  const height = createMemo(() => sessionViewerBodyHeight(dimensions().height))
  const summary = surface.summary
  // The row is the one reader of what the child admits (ARCH-PROTOCOL-050); every
  // control below derives from it and none holds its own state.
  const controls = createMemo(() => sessionControls(summary() ?? undefined))
  // Interrupt only while the child runs, Resume only while it does not.
  const offered = createMemo(() => offeredSessionControls(summary() ?? undefined, surface.interruptible()))
  // Cancel terminates the parent's tool call, so it names the parent session,
  // not this child, and goes through the parent's process controls, which
  // ask the person to confirm it as every other child Cancel does.
  const stop = createMemo(() => stopMutation(summary() ?? undefined))
  const stopControl = (mutation: ReturnType<typeof stopMutation>) => {
    const cancel = mutation === undefined ? undefined : props.createProcessControls(mutation.sessionId).onStopChild
    return mutation === undefined || cancel === undefined ? {} : { stop: () => cancel(mutation.toolUseId, summary()?.title || "this subagent", { kind: "subagent", interruptible: offered().primary === "interrupt" }) }
  }
  const messageable = createMemo(() => controls().message)
  // Only the transition hands back a draft, not a refresh of the completed row.
  const completed = createMemo<boolean>((last) => {
    const row = summary()
    if (row?.kind !== "subagent" || props.inputReady?.() === false) return last
    return row.runOutcome === "completed"
  }, false)
  createEffect(() => { if (completed()) untrack(() => props.input.finish()) })
  // A message reads the same row as every other control, so a message the
  // row does not admit is never sent, and a refused one shows its reason.
  const send = async (input: ChatInput): Promise<boolean> => {
    if (!messageable()) return false
    try {
      const outcome = await props.submissions.send(props.sessionId, input, completed() ? true : undefined)
      if (outcome.kind === "draft_kept") { props.showToast({ message: outcome.error, variant: "warning" }); return false }
      return outcome.kind === "failed" ? report({ ok: false, error: outcome.error }) : true
    } catch (error) {
      props.showToast({ message: `Message failed: ${errorMessage(error)}`, variant: "error" })
      return false
    }
  }
  const recallQueuedMessage = () => props.appService.query({ type: "recallQueuedMessage", sessionId: props.sessionId })
  const recall = () => props.submissions.recallQueued(props.sessionId, recallQueuedMessage)
  const interrupt = () => {
    const row = summary()
    if (row) void dispatchInterrupt(props.appService, row).then(reportRefusal)
  }
  const resume = () => {
    const row = summary()
    if (row) void props.appService.dispatch(resumeMutation(row)).then(report)
  }
  const readings = createMemo(() => readingsLine(props.readingsOf(surface), contentWidth() - displayWidth(props.sessionId) - READINGS_GAP, theme))
  const facts = createMemo(() => {
    const said = subagentFacts(summary(), { interruptible: surface.interruptible(), waitingOn: childCardStatus(surface.status() ?? undefined, summary()?.parentSessionId).waitingOn }, props.modelLabel())
    if (said === undefined) return new StyledText([])
    const { mark, parts } = said
    return new StyledText(fitChunks([stFg(markColor(mark, theme))(MARKS[mark]), stFg(theme.textMuted)(` ${parts.join(" · ")}`)], contentWidth()))
  })
  const reportRefusal = (refusal: ControlRefusal | undefined): void => {
    if (refusal) props.showToast({ message: `Interrupt failed: ${refusal.reason}`, variant: refusal.variant })
  }
  const report = (result: { ok: true; starting?: true; nothingToResume?: true } | { ok: false; error: string }): boolean => {
    if (!result.ok) {
      props.showToast({ message: result.error, variant: "error" })
      return false
    }
    const notice = resumeNotice(result)
    if (notice) props.showToast({ message: notice, variant: "info" })
    return true
  }
  const row = createMemo(() => rowReading(surface))
  const transcript = createMemo<Held<string>>((shown) => hold(shown, props.sessionId, transcriptReading(surface)), IDLE)
  untrack(() => props.input.bindRetry(retryKey))
  function retryKey(event: KeyEvent): boolean {
    const asked = asksRetry(event, row()) || asksRetry(event, transcript())
    if (asked) surface.retry()
    return asked
  }
  return <ModalFrame title={summary()?.title || "Subagent"} width={width()} onClose={props.onClose} reading={{ of: row(), what: "this subagent", retryHotkey: READING_RETRY_HOTKEY }}>
    <ChildSessionBody {...props} transcript={transcript()} transcriptOf={() => ({ surface, layoutSlot: props.layoutSlot, sessionIntro: props.sessionIntro })} onRetry={surface.retry} recalledSubmissions={props.submissions.recalled()} agentKind="subagent" surface={surface} width={contentWidth()} height={height()}
      messaging={{ admits: messageable, shown: messageable, send, sessionId: () => props.sessionId,
        ready: props.inputReady,
        returnDraft: props.returnDraft ? (input) => {
          props.returnDraft?.(input)
          props.showToast({ message: "This subagent finished. Your unsent draft is in the session's composer.", variant: "info" })
        } : undefined,
        recall }}
      placeholder={completed() ? "New assignment" : "Message this subagent"}
      controls={() => ({
        ...(offered().primary === "interrupt" ? { interrupt } : {}),
        ...(offered().primary === "resume" ? { resume } : {}),
        ...stopControl(stop()),
      })}
      navigation={<text fg={theme.textMuted}>esc close</text>}
      header={<box flexDirection="column" flexShrink={0}>
        <box flexDirection="row" justifyContent="space-between" flexShrink={0}>
          <text fg={theme.textMuted}>{props.sessionId}</text>
          <text ref={bindStyledTextContent(readings)} overflow="hidden" wrapMode="none" />
        </box>
        <text ref={bindStyledTextContent(facts)} overflow="hidden" wrapMode="none" />
      </box>} />
  </ModalFrame>
}
