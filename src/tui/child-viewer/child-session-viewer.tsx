/** @jsxImportSource @opentui/solid */

import { useTerminalSize } from "@tui/context/terminal-size.js"
import { KeyEvent as NativeKeyEvent, RenderableEvents, StyledText, fg as stFg, type PasteEvent, type TextareaRenderable } from "@opentui/core"
import { createEffect, createMemo, createSignal, onCleanup, untrack, type Accessor } from "solid-js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import type { RuntimeClient } from "../../protocol/runtime/app-service-types.js"
import type { OutputWindowCommandType } from "../transcript/output-window/output-window.js"
import type { SessionSurface } from "../hooks/state/sessions/create-session-surface.js"
import type { TextEntryKeyEvent } from "../terminal/keymap/text-entry.js"
import { useTheme } from "../context/theme.js"
import { Button } from "../components/controls/button.js"
import { dispatchInterrupt, offeredSessionControls, resumeMutation, resumeNotice, sessionControls, stopMutation, type ControlRefusal } from "../../protocol/client/work/session-controls.js"
import { sessionHeaderParts } from "../hooks/state/create-header-display.js"
import { ModalFrame, MODAL_FRAME_HORIZONTAL_INSET, sessionViewerBodyHeight, sessionViewerWidth } from "../components/modal/modal-frame.js"
import { bindStyledTextContent } from "../context/find/reactive-text.js"
import { ChildSessionBody, type ChildMessaging, type ChildSessionBodyInput, type ChildSessionBodyProps } from "./child-session-body.js"
import { normalizeChatInput, type ChatInput } from "../../infra/substrate/events/chat-input.js"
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

/** Formats the child viewer's aggregate statistics. Loading replaces all
 * historical values and does not read the live elapsed timer. */
export function childSessionStats(surface: Pick<SessionSurface, "budget" | "elapsed" | "summary">, width: number, threshold: number | undefined): string {
  const parts = sessionHeaderParts({
    ...surface,
    elapsed: () => surface.budget()?.totalsLoading || surface.summary()?.totalsLoading ? 0 : surface.elapsed(),
  }, width, threshold)
  return parts.before + parts.context + parts.after
}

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
}

/** The shell supplies the agent catalog and shares history, files and clipboard with chat. */
export interface ViewerComposerHost extends ComposerSuggestions {
  readonly keymap: Pick<Keymap, "resolve">
  readonly clipboard: Clipboard
  readonly attachSlot: ComposerAttachSlot
}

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
  let submitting = false
  let finished = false
  // A rewrite of the whole draft passes through an empty buffer; its markers
  // are not deleted by the person, so their loading images stay claimed.
  let rewriting = false
  // The extmark styles resolve against the textarea's own syntax style.
  const promptSyntax = { resolveStyleId: (name: string) => prompt?.syntaxStyle?.resolveStyleId(name) }
  // One viewer composer shows one draft, so its attachments have one owner.
  const attachments = createPromptAttachments(() => promptSyntax, () => undefined, deps.clipboard, { onChange: edited, onReady: edited, report: deps.report })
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
    if (!finished || submitting) return
    const value = draftText()
    const id = messaging.sessionId?.()
    if (value.length > 0 && id && messaging.returnToParent) {
      messaging.returnToParent(id, attachments.toSubmission(value))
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
  async function sendMessage(raw: string, value: string): Promise<boolean> {
    if (!attachments.hasPending(value, undefined)) return messaging.send(attachments.toSubmission(value))
    const input = await attachments.prepareSubmission(value, undefined)
    if (!input) return false
    if (draftText() !== raw) {
      deps.report("The message changed while an image was loading. Press Enter to send.")
      return false
    }
    return messaging.send(input)
  }
  function submit(): void {
    if (!messaging.admits()) return
    if (!messaging.shown()) return
    const raw = draftText()
    if (personShellCommand(raw) !== undefined) {
      deps.report("Run shell commands in a chat, not an agent view.")
      return
    }
    const value = raw.trim()
    if (!value || submitting) return
    submitting = true
    // A command keeps the attachment state: `/attach` captured this draft and
    // adds its files once the chooser closes.
    const command = value.startsWith("/")
    const submission = command ? deps.dispatchCommand(value) : sendMessage(raw, value)
    void submission.then((accepted) => {
      if (!accepted) return
      deps.history.add(raw)
      if (removeSubmitted(raw) && !command) attachments.restore(attachments.serialize(draftText()))
    }).finally(() => { submitting = false; returnDraft() })
  }
  return {
    text,
    lines,
    finish() { finished = true; returnDraft() },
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
      finished = false
      const shortcut = deps.keymap.resolve(event)
      if (shortcut && deps.slashCatalog().some(command => command.id === shortcut)) {
        void deps.dispatchCommand(`/${shortcut}`)
        return
      }
      if (event.name === "v" && (event.ctrl || event.super)) {
        void attachments.pasteFromClipboard(undefined).then((pasted) => { if (pasted) edited() })
        return
      }
      if (event.name === "up" && prompt && handleComposerUp(prompt, event, {
        ready: messaging.ready?.() ?? true, active: true,
        queued: () => {
          const owner = messaging
          const sessionId = owner.sessionId?.()
          return owner.recall?.().then((recalled) => {
            if (!recalled) return null
            if (finished || sessionId !== messaging.sessionId?.()) { if (sessionId) owner.returnToParent?.(sessionId, recalled); return null }
            return recalled
          }) ?? null
        },
        restore: () => {},
        history: () => editor?.historyPopup.open(),
        settle: (pending) => {
          const owner = editor
          void Promise.resolve(pending).then((recalled) => {
            if (!recalled) {
              if (!finished && owner === editor && messaging.shown() && !draftText()) owner?.historyPopup.open()
              return
            }
            const input = normalizeChatInput(recalled)
            const current = draftText()
            const merged = mergeComposerDrafts(
              { text: current, pastes: [], attachments: attachments.serialize(current) },
              { text: input.text, pastes: [], attachments: input.attachments ?? [] },
            )
            writeDraft(merged.text)
            attachments.restore(merged.attachments)
            returnDraft()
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
  }
}

export interface ChildSessionViewerProps extends Omit<ChildSessionBodyProps,
  "surface" | "width" | "height" | "header" | "navigation" | "messaging" | "placeholder" | "controls" | "input" | "agentKind"> {
  createSurface: (sessionId: () => string | undefined) => SessionSurface
  input: ChildSessionViewerInput
  appService: Pick<RuntimeClient, "dispatch" | "query">
  submissions: Pick<ChatSubmissions, "send" | "recallQueued">
  onClose: () => void
  showToast: (opts: { message: string; variant: "info" | "warning" | "error" | "success"; duration?: number }) => void
  compactionThreshold: Accessor<number | undefined>
  returnDraft?: (sourceSessionId: string, input: import("../../infra/substrate/events/chat-input.js").ChatInputLike) => void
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
    return mutation === undefined || cancel === undefined ? {} : { stop: () => cancel(mutation.toolUseId, summary()?.title || "this subagent") }
  }
  const messageable = createMemo(() => controls().message)
  createEffect(() => {
    const row = summary()
    if (props.inputReady?.() !== false && row?.kind === "subagent" && row.runOutcome === "completed") untrack(() => props.input.finish())
  })
  // A message reads the same row as every other control, so a message the
  // row does not admit is never sent, and a refused one shows its reason.
  const send = async (input: ChatInput): Promise<boolean> => {
    if (!messageable()) return false
    try {
      const outcome = await props.submissions.send(props.sessionId, input)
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
  const statsContent = createMemo(() => new StyledText([stFg(theme.text)(childSessionStats(surface, dimensions().width, props.compactionThreshold()))]))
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
  return <ModalFrame title={summary()?.title || "Child session"} width={width()} onClose={props.onClose}>
    <ChildSessionBody {...props} agentKind="subagent" surface={surface} width={contentWidth()} height={height()}
      messaging={{ admits: messageable, shown: messageable, send, sessionId: () => props.sessionId,
        ready: props.inputReady,
        returnToParent: props.returnDraft ? (id, input) => {
          props.returnDraft?.(id, input)
          props.showToast({ message: "This subagent finished. Your unsent draft is in the parent chat's composer.", variant: "info" })
        } : undefined,
        recall }}
      placeholder="Message this subagent"
      controls={() => ({
        ...(offered().primary === "interrupt" ? { interrupt } : {}),
        ...(offered().primary === "resume" ? { resume } : {}),
        ...stopControl(stop()),
      })}
      navigation={<Button label="Close" hotkey="esc" muted onPress={props.onClose} />}
      header={<box flexDirection="row" justifyContent="space-between" flexShrink={0}>
        <text fg={theme.textMuted}>{props.sessionId}</text>
        <text ref={bindStyledTextContent(statsContent)} overflow="hidden" wrapMode="none" />
      </box>} />
  </ModalFrame>
}
