/** @jsxImportSource @opentui/solid */
import type { TextareaRenderable } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { useTickPool } from "@tui/context/tick-pool-context"
import { createEffect, createMemo, createSignal, on, onCleanup, onMount, Show, untrack } from "solid-js"
import { normalizeChatInput, type ChatInput, type ChatInputLike } from "../../../infra/substrate/events/chat-input.js"
import { base64ByteLength } from "../../../protocol/client/chat/attachments.js"
import { personShellCommand } from "../../../protocol/client/chat/person-shell.js"
import { personShellProblem } from "../../../protocol/session/person-shell-command.js"
import { createComposerFocus } from "./create-composer-focus.js"
import { createComposerQuestionHandoff } from "./create-composer-question-handoff.js"
import { AgentsCount } from "../chrome/agents-count.js"
import { createSpinnerStatus, spinnerAnimates } from "../activity/create-spinner-status.js"
import { createComposerEditor } from "./suggestions/composer-editor.js"
import { createPasteBurstController } from "./paste-burst.js"
import { createPasteCollapse } from "./paste-collapse.js"
import { createPromptAttachments } from "./attachments/composer-attachments.js"
import { createLiveRenderableRef } from "./create-live-renderable-ref.js"
import { adoptDraftAttachments, mergeInputIntoDraft, UNBOUND_COMPOSER_DRAFT } from "./create-draft-cache.js"
import { replaceDraftMarker, type ComposerDraftPaste } from "./composer-draft.js"
import { normalizedPrintableText, resolveTextEntryAction } from "../../terminal/keymap/text-entry.js"
import { ComposerBody, ComposerFrame, composerBodyGeometry } from "./frame/composer-frame.js"
import { createPromptBorderChunks } from "./frame/composer-border-labels.js"
import type { ComposerProps } from "./composer-types.js"
import type { QueuedRecall } from "../../../protocol/client/chat/chat-submissions.js"
import { handleComposerDown, handleComposerUp } from "./composer-recall.js"

export function Composer(props: ComposerProps) {
  const themeCtx = useTheme()
  const { theme } = themeCtx

  const [promptHeight, setComposerHeight] = createSignal(1)
  // The lifecycle-bound ref is the imperative OpenTUI state; inputText is its
  // reactive projection, synced only in widget callbacks.
  const [inputText, setInputText] = createSignal("")
  const shellMode = createMemo(() => personShellCommand(inputText()) !== undefined)
  const shell = createMemo(() => shellMode() ? props.projectShell() : undefined)

  const promptRef = createLiveRenderableRef<TextareaRenderable>()
  let pasteCollapse: ReturnType<typeof createPasteCollapse> | null = null
  // Advances on every buffer replacement, user edit, submit clear, and draft
  // load, so an asynchronous recall can tell whether it still owns the buffer
  // it read from.
  let promptRevision = 0
  // A waiting question can load after its chat's draft. Only a change
  // since that load means the person is writing (PI-INTERACTION-312).
  let editedSinceLoad = false
  let pendingSubmit = 0
  // The tab whose draft the prompt buffer currently displays. The foreground
  // switch effect may run before or after handleSubmit resumes, so submit
  // decides whether to clear the buffer from this ownership record, not from
  // signal timing.
  const draftOwnerId = () => props.foregroundId() ?? UNBOUND_COMPOSER_DRAFT
  let bufferOwnerId = untrack(draftOwnerId)
  // An unreadable image becomes a literal path. It must not become shell
  // input just because the pending marker went away, even on a hidden tab.
  const refusedShellDrafts = new Map<string, string>()
  const promptAttachments = createPromptAttachments(
    () => themeCtx.syntax,
    draftOwnerId,
    untrack(() => props.clipboard),
    {
      onChange: syncComposerText,
      onRefusal: (owner) => {
        const text = props.draftCache.get(owner).text
        if (personShellCommand(text) !== undefined) refusedShellDrafts.set(owner, text)
      },
      onReady: () => {
        persistCurrentDraft()
        promptAttachments.syncExtmarks()
      },
      report: (message) => props.onAttachmentWarning(message),
      displayedOwner: () => bufferOwnerId,
      backgroundBytes: (owner) => props.draftCache.get(owner).attachments.reduce((sum, item) => sum + base64ByteLength(item.data), 0),
      onBackgroundSettled: (owner, marker, result) => {
        const draft = props.draftCache.get(owner)
        if (!draft.text.includes(marker)) return
        props.draftCache.set(owner, typeof result === "string"
          ? replaceDraftMarker(draft, marker, result)
          : { ...draft, attachments: [...draft.attachments, result] })
      },
    },
  )
  const pasteBurst = createPasteBurstController({
    insertTyped(text) {
      const prompt = promptRef.current()
      if (!prompt) return
      prompt.insertText(text)
      syncComposerText()
    },
    applyPaste,
    onPendingStart: () => { promptRevision += 1 },
    textBeforeCursor() {
      const prompt = promptRef.current()
      if (!prompt) return ""
      return (prompt.plainText ?? "").slice(0, prompt.editBuffer.getCursorPosition().offset)
    },
    retractBeforeCursor(start, end) {
      const prompt = promptRef.current()
      if (!prompt) return
      const coordinates = (offset: number) => {
        const lines = (prompt.plainText ?? "").slice(0, offset).split("\n")
        return { line: lines.length - 1, column: lines.at(-1)?.length ?? 0 }
      }
      const from = coordinates(start)
      const to = coordinates(end)
      prompt.deleteRange(from.line, from.column, to.line, to.column)
    },
  })
  onCleanup(() => {
    pasteBurst.flushBeforeModifiedInput()
    persistCurrentDraft()
    pasteBurst.dispose()
  })
  let programmaticEdit = false
  // A pending question owns the keys. The prompt stays on screen until the
  // dock has measured itself, but it must not take a key in that frame.
  const attachComposerFocus = createComposerFocus(() => props.captureFocus() && !pendingQuestionOwner(), () => props.foregroundId())

  const editor = createComposerEditor({
    inputText: () => shellMode() ? "" : inputText(), replaceContent, edited: syncComposerText, submit: handleSubmit,
    slashCatalog: () => props.slashCatalog,
    completableNames: () => props.completableNames(),
    dispatchableNames: () => props.dispatchableNames(),
    commandFrequency: () => props.commandFrequency(),
    projectFiles: (query) => props.projectFiles(query),
    history: untrack(() => props.history),
  })
  const { historyPopup } = editor
  onMount(() => {
    // eslint-disable-next-line solid/reactivity -- the shell probes ownership when the key arrives
    props.promptPopupKeySlot.register((key) => !props.pendingQuestion() && (editor.claimsPopupKey(key)
      || (key.name === "escape" && (shellMode() || personShellCommand(textWithPendingPaste(inputText())) !== undefined))))
  })

  function replaceContent(text: string, options: { persist?: boolean } = {}): void {
    const prompt = promptRef.current()
    if (!prompt) return
    promptRevision += 1
    promptAttachments.invalidateClaims()
    runProgrammaticEdit(() => {
      prompt.clear()
      pasteCollapse?.restore([])
      if (text) prompt.insertText(text)
      setInputText(text)
    })
    recalcComposerHeight()
    if (options.persist ?? true) persistCurrentDraft()
  }

  function restoreInput(input: ChatInputLike): void {
    const normalized = normalizeChatInput(input)
    promptAttachments.clear()
    replaceContent(normalized.text, { persist: false })
    promptAttachments.restore(normalized.attachments ?? [])
    persistCurrentDraft()
  }

  function syncComposerText(): void {
    // Native marker replacement sends more than one content event.
    const text = promptRef.current()?.plainText ?? ""
    if (text !== untrack(inputText)) editedSinceLoad = true
    if (refusedShellDrafts.get(bufferOwnerId) !== text) refusedShellDrafts.delete(bufferOwnerId)
    promptAttachments.reconcilePendingMarkers()
    // Ordinary editing dismisses the history browser; it never edits back.
    historyPopup.close()
    promptRevision += 1
    setInputText(text)
    persistCurrentDraft()
    promptAttachments.syncExtmarks()
    recalcComposerHeight()
  }

  function applyPaste(text: string): void {
    const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n")
    const insert = (ordinaryText: string) => {
      pasteCollapse?.applyPaste(ordinaryText)
      syncComposerText()
    }
    if (!promptAttachments.claimPasteText(normalized)) insert(normalized)
  }

  function textWithPendingPaste(text: string, cursor = promptRef.current()?.editBuffer.getCursorPosition().offset ?? text.length): string {
    const pending = pasteBurst.snapshot()
    if (!pending) return text
    return text.slice(0, cursor) + pending + text.slice(cursor)
  }

  function currentDraft(text = promptRef.current()?.plainText ?? "", cursor?: number) {
    const completeText = textWithPendingPaste(text, cursor)
    const pendingLength = completeText.length - text.length
    const insertionOffset = cursor ?? promptRef.current()?.editBuffer.getCursorPosition().offset ?? text.length
    return {
      text: completeText,
      pastes: currentDraftPastes().map((paste) => paste.start >= insertionOffset
        ? { ...paste, start: paste.start + pendingLength, end: paste.end + pendingLength }
        : paste),
      attachments: promptAttachments.serialize(completeText),
      caret: insertionOffset + pendingLength,
    }
  }

  function persistCurrentDraft(): void {
    if (!programmaticEdit && promptRef.current()) props.draftCache.set(bufferOwnerId, currentDraft())
  }
  function currentDraftPastes(): readonly ComposerDraftPaste[] { return pasteCollapse?.serialize() ?? [] }

  function runProgrammaticEdit(edit: () => void): void {
    programmaticEdit = true
    try {
      edit()
    } finally {
      programmaticEdit = false
    }
  }

  function recalcComposerHeight(): void {
    const prompt = promptRef.current()
    if (!prompt) { setComposerHeight(1); return }
    setComposerHeight(Math.max(1, prompt.editorView.getTotalVirtualLineCount()))
  }

  function loadDraftIntoPrompt(fgId: string): void {
    const prompt = promptRef.current()
    if (!prompt) return
    promptRevision += 1
    editedSinceLoad = false
    const draft = props.draftCache.get(fgId)
    runProgrammaticEdit(() => {
      pasteBurst.clear()
      prompt.clear()
      if (draft.text) prompt.insertText(draft.text)
      pasteCollapse?.restore(draft.pastes)
      promptAttachments.restore(draft.attachments)
      if (draft.caret !== undefined) prompt.cursorOffset = draft.caret
      setInputText(prompt.plainText ?? "")
    })
    recalcComposerHeight()
  }

  onMount(() => props.ref?.({
    persistDraft: persistCurrentDraft,
    appendInput: (sessionId, input) => mergeIntoDraft(input, sessionId),
    loadsAttachment: promptAttachments.loading,
    isEmpty: () => textWithPendingPaste(inputText()) === "",
    adoptDraft(pendingKey, sessionId) {
      if (promptRef.current() && (bufferOwnerId === pendingKey || bufferOwnerId === sessionId)) {
        pasteBurst.flushBeforeModifiedInput()
        props.draftCache.set(bufferOwnerId, currentDraft())
      }
      adoptDraftAttachments(props.draftCache, pendingKey, sessionId, promptAttachments.adoptPending)
      if (bufferOwnerId === pendingKey || bufferOwnerId === sessionId) {
        bufferOwnerId = sessionId
        loadDraftIntoPrompt(sessionId)
      }
    },
  }))

  createEffect(on(() => props.lineWidth(), () => {
    queueMicrotask(recalcComposerHeight)
  }))

  const pendingQuestionOwner = createComposerQuestionHandoff({
    foregroundId: () => props.foregroundId(),
    pendingQuestion: () => props.pendingQuestion(),
    // eslint-disable-next-line solid/reactivity -- the draft cache is one object for the composer's lifetime
    draftCache: props.draftCache,
    onDock: () => { pasteBurst.flushBeforeModifiedInput(); persistCurrentDraft() },
    onDraftMoved: loadDraftIntoPrompt,
  })

  createEffect(on(draftOwnerId, (fgId) => {
    const prompt = promptRef.current()
    if (prompt) props.draftCache.set(bufferOwnerId, currentDraft(prompt.plainText ?? ""))
    if (bufferOwnerId === UNBOUND_COMPOSER_DRAFT && fgId !== UNBOUND_COMPOSER_DRAFT && !props.draftCache.hasDraft(fgId)) {
      adoptDraftAttachments(props.draftCache, UNBOUND_COMPOSER_DRAFT, fgId, promptAttachments.adoptPending)
    }
    loadDraftIntoPrompt(fgId)
    bufferOwnerId = fgId
    historyPopup.close()
  }, { defer: true }))

  function submitPrepared(v: string, submission: ChatInput, originFgId: string): void {
    // A command may switch the foreground synchronously (e.g. /clear opens a
    // fresh tab); the switch effect persists the submitted text into the
    // origin tab's draft, so clear the origin's draft, not the new one's.
    // eslint-disable-next-line solid/reactivity -- boundary: submit runs both callbacks synchronously inside this key handler
    promptAttachments.submit(() => props.onSubmit(submission), (result) => {
      if (!result) return
      if (result !== true) void result.accepted.then((accepted) => untrack(() => { if (!accepted) mergeIntoDraft(submission, originFgId) }))
      props.history.add(v)
      props.draftCache.clear(originFgId)
      // Clear the buffer only while it still shows the submitted text. After a
      // foreground switch's effect has run, the buffer holds the new tab's
      // draft; clearing it then would wipe that draft. If the switch effect has
      // not run yet, it will persist the buffer we clear here, which correctly
      // leaves the origin tab without a draft.
      if (bufferOwnerId !== originFgId) return
      promptRevision += 1
      runProgrammaticEdit(() => {
        promptRef.current()?.clear()
        promptAttachments.clear()
        setInputText("")
      })
      setComposerHeight(1)
    })
  }

  function backToChat(): void {
    pasteBurst.flushBeforeModifiedInput()
    const prompt = promptRef.current()
    if (!prompt || !shellMode()) return
    const caret = prompt.cursorOffset
    // A negated command starts with another bang. Keep the separator
    // so the draft is now chat, not a second shell prefix.
    const remove = personShellCommand(prompt.plainText.slice(2)) === undefined ? 2 : 1
    prompt.deleteRange(0, 0, 0, remove)
    prompt.cursorOffset = Math.max(0, caret - remove)
    syncComposerText()
  }

  let launching = false
  function runCommand(): void {
    const target = shell()
    const owner = draftOwnerId()
    const draft = currentDraft()
    const command = personShellCommand(draft.text)
    if (!target || launching || command === undefined || owner !== bufferOwnerId || props.pendingQuestion() || !props.captureFocus()) return
    if ("problem" in target) {
      props.onAttachmentWarning(target.problem)
      return
    }
    if (refusedShellDrafts.get(owner) === draft.text) {
      props.onAttachmentWarning("A file could not be added. Edit the command before running it.")
      return
    }
    const problem = draft.text !== inputText() || draft.pastes.length || draft.attachments.length || promptAttachments.hasPending(draft.text, owner)
      ? "Use a visible command without attachments."
      : personShellProblem(command)
    if (problem) {
      props.onAttachmentWarning(problem)
      return
    }
    launching = true
    void target.run(command).then(sessionId => {
      launching = false
      if (!sessionId) return
      // A fresh chat adopts the unbound draft. Only clear the exact draft
      // it accepted, not a newer edit or the tab now in front.
      const displayed = sessionId === bufferOwnerId && promptRef.current()
      const current = displayed ? currentDraft() : props.draftCache.get(sessionId)
      if (current.text !== draft.text || current.pastes.length || current.attachments.length) return
      if (displayed) replaceContent("", { persist: false })
      props.draftCache.clear(sessionId)
    })
  }

  function handleSubmit(): void {
    pasteBurst.flushBeforeModifiedInput()
    const visible = promptRef.current()?.plainText ?? ""
    const v = pasteCollapse?.expandForSubmit() ?? promptRef.current()?.plainText ?? ""
    const originFgId = draftOwnerId()
    // A popup or other synthetic submit is never permission to run a command.
    if (personShellCommand(visible) !== undefined) return
    if (personShellCommand(v) !== undefined) {
      props.onAttachmentWarning("Use a visible command without attachments.")
      return
    }
    if (promptAttachments.hasPending(v, originFgId)) {
      const revision = promptRevision
      const request = ++pendingSubmit
      void promptAttachments.prepareSubmission(v, originFgId).then((submission) => untrack(() => {
        if (request !== pendingSubmit || !submission || draftOwnerId() !== originFgId || bufferOwnerId !== originFgId) return
        if (promptRevision !== revision || promptRef.current()?.plainText !== visible) {
          props.onAttachmentWarning("The message changed while an image was loading. Press Enter to send.")
          return
        }
        pendingSubmit += 1
        promptAttachments.invalidateClaims()
        submitPrepared(v, submission, originFgId)
      }))
      return
    }
    pendingSubmit += 1
    promptAttachments.invalidateClaims()
    submitPrepared(v, promptAttachments.toSubmission(v), originFgId)
  }

  /** Settles a recall that asked the runtime. It opens history only when the
   *  recall says so, never for a message that stays (PI-INTERACTION-227).
   *
   *  Recall is destructive at the runtime, so a settlement that no longer owns
   *  the buffer must not drop the message: it merges into the draft of the
   *  session it came from, and reloads that draft only if it is still live. */
  async function restoreRecalledInput(
    recall: Promise<QueuedRecall>,
    originSessionId: string,
    originRevision: number,
  ): Promise<void> {
    const recalled = await recall
    const stillOwns = draftOwnerId() === originSessionId && promptRevision === originRevision
    if (recalled.kind !== "input") {
      if (recalled.kind === "history" && stillOwns && (promptRef.current()?.plainText ?? "").length === 0) historyPopup.open()
      return
    }
    if (stillOwns) { restoreInput(recalled.input); return }
    mergeIntoDraft(recalled.input, originSessionId)
  }

  /** Returns input that left the prompt to the draft of the session it came
   *  from, after anything typed there since, and shows it if that draft is live. */
  function mergeIntoDraft(input: ChatInputLike, originSessionId: string): void {
    if (draftOwnerId() === originSessionId) pasteBurst.flushBeforeModifiedInput()
    mergeInputIntoDraft(props.draftCache, originSessionId, input)
    if (draftOwnerId() === originSessionId) loadDraftIntoPrompt(originSessionId)
  }

  function handleKeyDown(key: { name: string; ctrl?: boolean; meta?: boolean; shift?: boolean; super?: boolean; preventDefault?: () => void }): void {
    const prompt = promptRef.current()
    if (!prompt) return
    const now = Date.now()
    const printable = key.super ? null : normalizedPrintableText(key)
    if (printable !== null) {
      key.preventDefault?.()
      pasteBurst.onCharacter(printable, now)
      return
    }
    const plain = !key.ctrl && !key.meta && !key.super
    const lineEnd = key.name === "return" || key.name === "linefeed"
    if (plain && (lineEnd || key.name === "tab")) {
      const control = lineEnd ? "\n" : "\t"
      if (pasteBurst.onControl(control, now)) {
        key.preventDefault?.()
        return
      }
      if (lineEnd && pasteBurst.newlineShouldInsert(now)) {
        key.preventDefault?.()
        prompt.insertText("\n")
        syncComposerText()
        return
      }
    }
    pasteBurst.flushBeforeModifiedInput()
    if (editor.handleKey(key, prompt)) { key.preventDefault?.(); return }
    if (shellMode() && key.name === "escape") {
      key.preventDefault?.()
      backToChat()
      return
    }
    if (shellMode() && resolveTextEntryAction(key) === "submit") {
      key.preventDefault?.()
      runCommand()
      return
    }
    if (key.name === "v" && (key.ctrl || key.super)) {
      key.preventDefault?.()
      const owner = draftOwnerId()
      void promptAttachments.pasteFromClipboard(owner).then((pasted) => { if (pasted) syncComposerText() })
      return
    }
    if (key.name === "up" && handleComposerUp(prompt, key, {
      ready: true,
      local: props.onRecallLocal, queued: props.onRecallQueued, restore: restoreInput,
      settle: (recall) => { void restoreRecalledInput(recall, draftOwnerId(), promptRevision) },
      history: () => historyPopup.open(),
    })) key.preventDefault?.()
    if (key.name === "down" && handleComposerDown(prompt, key)) key.preventDefault?.()
  }

  const placeholder = createMemo(() => {
    if (props.interruptible()) return "Send a message, or press esc to interrupt"
    return props.inChat() ? "Send a message" : "Send a message..."
  })

  const geometry = createMemo(() => composerBodyGeometry(props.lineWidth(), promptHeight(), shell()))
  // The composer owns its status line's fold, so no visibility gate can come
  // between them: the frame stays on screen under an overlay, such as a child
  // viewer, and must show the foreground session's current state there.
  const spinnerSource = untrack(() => props.spinnerSource)
  const spinnerTick = useTickPool().createSharedTick(50, () => spinnerAnimates(spinnerSource))
  const { status: spinnerStatus } = createSpinnerStatus({ source: spinnerSource, terminalWidth: () => Math.max(20, props.lineWidth() - 4), tick: spinnerTick })
  const borderChunks = createPromptBorderChunks({
    theme,
    layout: () => {
      const layout = props.promptBorderLayout()
      const target = shell()
      if (!target || props.pendingQuestion()) return layout
      const back = { key: "esc", label: "back" }
      return { ...layout, sessionsClickHint: null, hints: "problem" in target ? [back] : [{ key: "enter", label: "run" }, back] }
    },
    lineWidth: () => props.lineWidth(),
    status: spinnerStatus,
  })
  // The prompt stays until the dock has measured itself, so the prompt area
  // swaps from the prompt to the dock in one frame and is never empty.
  const [dockMeasured, setDockMeasured] = createSignal(false)
  const docked = () => pendingQuestionOwner() && dockMeasured()
  const dockAgents = () => docked() && props.promptBorderLayout().agents
  return (
    <box flexDirection="column" flexShrink={1} minHeight={0} paddingBottom={dockAgents() ? 0 : 1}>
      <Show when={!docked()}>
        <box flexDirection="column" selectable={false}>
          <ComposerFrame
            theme={theme}
            width={props.lineWidth()}
            bodyHeight={geometry().height}
            onMouseDown={() => promptRef.current()?.focus?.()}
            topRightChunks={borderChunks.topRightChunks}
            bottomLeftChunks={borderChunks.bottomLeftChunks}
            bottomRightChunks={borderChunks.bottomRightChunks}
            controls={borderChunks.controls}
            onModuleAction={props.onModuleAction}
            actions={{
              update: props.onDismissUpdate,
              sessions: props.onOpenSessions,
              model: props.onOpenModel,
              new: props.onNew,
              close: props.onClose,
              switch: props.onNextTab,
              agents: props.onOpenAgents,
              background: props.onOpenBackground,
              watch: () => props.onRevealWatch?.(),
              resume: props.onResume,
              run: runCommand,
              chat: backToChat,
            }}
            popupHeight={editor.popupHeight()}
            popupNote={editor.popupNote()}
            popup={<editor.Popup width={geometry().width} />}
          >
            <ComposerBody theme={theme} width={props.lineWidth()} lines={promptHeight()} shell={shell()} text={inputText()} placeholder={placeholder()} onSubmit={handleSubmit}
                attach={(r: TextareaRenderable) => {
                  promptRef.attach(r)
                  const pc = createPasteCollapse(r, () => themeCtx.syntax)
                  pasteCollapse = pc
                  promptAttachments.attach(r)
                  // `/attach` lands here: the picked files become markers in this
                  // textarea, the same way a pasted image does.
                  props.promptAttachSlot.register(promptAttachments.captureAppender)
                  editor.attach(r, promptAttachments.syncExtmarks)
                  r.onPaste = (event) => {
                    pasteBurst.flushBeforeModifiedInput()
                    if (event.metadata?.mimeType?.startsWith("image/") && promptAttachments.handlePaste(event)) {
                      syncComposerText()
                      return
                    }
                    event.preventDefault()
                    applyPaste(new TextDecoder().decode(event.bytes))
                  }
                  r.onContentChange = () => {
                    if (programmaticEdit) return
                    syncComposerText()
                  }
                  r.onKeyDown = handleKeyDown
                  // The prompt can remount in another chat before the switch
                  // effect saves the buffer. This buffer already belongs there.
                  bufferOwnerId = draftOwnerId()
                  loadDraftIntoPrompt(bufferOwnerId)
                  attachComposerFocus(r)
                }}
              >
              <editor.Ghost top={geometry().top} />
            </ComposerBody>
          </ComposerFrame>
        </box>
      </Show>
      <Show when={pendingQuestionOwner()}>
        {(pq) => (
          <props.questionDock
            sessionId={pq().sessionId}
            question={pq().question}
            startFolded={props.captureFocus() && bufferOwnerId === pq().sessionId
              && (pasteBurst.snapshot() !== "" || (editedSinceLoad && inputText() !== ""))}
            draftCache={props.draftCache}
            width={props.lineWidth()}
            onAnswer={(answers) => props.onAnswerQuestion(pq().question.toolUseId, answers)}
            onCancel={() => props.onCancelQuestion(pq().question.toolUseId)}
            captureFocus={props.captureFocus} onMeasured={setDockMeasured}
            needsYouCount={props.needsYouCount()}
            onOpenSessions={props.onOpenSessions}
          />
        )}
      </Show>
      <Show when={dockAgents()}>{(agents) => (
        <box flexDirection="row" flexShrink={0} paddingLeft={2}>
          <AgentsCount header={agents()} onOpen={props.onOpenAgents} />
        </box>
      )}</Show>
    </box>
  )
}
