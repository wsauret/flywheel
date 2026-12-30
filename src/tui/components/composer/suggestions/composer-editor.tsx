/** @jsxImportSource @opentui/solid */
import type { TextareaRenderable, TextRenderable } from "@opentui/core"
import { StyledText, fg as stFg } from "@opentui/core"
import { useTheme } from "@tui/context/theme"
import { Button } from "../../controls/button.js"
import { type Accessor, createEffect, createMemo, createSignal, Show } from "solid-js"
import type { TextEntryKeyEvent } from "../../../terminal/keymap/text-entry.js"
import { createGhostText } from "./create-ghost-text.js"
import { createMentionSuggestions } from "./create-mention-suggestions.js"
import { createSlashSuggestions } from "./create-slash-suggestions.js"
import { createComposerHistoryPopup } from "./create-composer-history-popup.js"
import { classifyComposerPopupKey } from "./create-composer-popup-key-slot.js"
import { PROMPT_LEFT_INSET } from "../frame/composer-frame.js"
import { SlashSuggestions } from "./slash-suggestions.js"
import { ComposerHistoryPopup } from "./composer-history-popup.js"
import { PROMPT_POPUP_MAX_VISIBLE_ROWS } from "./composer-popup-list.js"
import type { ComposerProps } from "../composer-types.js"

export interface ComposerSuggestions extends Pick<ComposerProps, "projectFiles" | "commandFrequency" | "dispatchableNames"> {
  readonly slashCatalog: Accessor<ComposerProps["slashCatalog"]>
  readonly history: Pick<ComposerProps["history"], "entries" | "add">
}

/** Each mounted prompt owns its caret and selection. The host owns the draft,
 *  admission and settlement, including edits made while a send is in flight. */
export function createComposerEditor(options: ComposerSuggestions & {
  readonly completableNames: ComposerProps["completableNames"]
  readonly inputText: Accessor<string>
  readonly edited: () => void
  readonly replaceContent: (text: string) => void
  readonly submit: () => void
}) {
  const themeCtx = useTheme()
  const { theme } = themeCtx
  const { inputText, replaceContent } = options
  const [cursorOffset, setCursorOffset] = createSignal(0)
  const [cursorRow, setCursorRow] = createSignal(0)
  const [cursorCol, setCursorCol] = createSignal(0)
  const rankedNames = createMemo(() => {
    const names = options.completableNames()
    const frequency = options.commandFrequency()
    return names.slice().sort((a, b) => (frequency.get(b) ?? 0) - (frequency.get(a) ?? 0))
  })
  const textBeforeCursor = createMemo(() => inputText().slice(0, cursorOffset()))
  const completableNameSet = createMemo(() => new Set(options.completableNames().map(n => n.toLowerCase())))
  const dispatchableNameSet = createMemo(() => new Set(options.dispatchableNames().map(n => n.toLowerCase())))
  const suggestions = createSlashSuggestions({
    textBeforeCursor,
    inputText,
    catalog: options.slashCatalog,
    frequency: options.commandFrequency,
    dispatchableTokens: dispatchableNameSet,
  })
  const mentions = createMentionSuggestions({
    textBeforeCursor,
    inputText,
    cursorOffset,
    projectFiles: options.projectFiles,
  })
  // The slash popup and the @ picker are the same kind of thing to the keys
  // and the frame: whichever is open is the popup. A leading slash token
  // wins, since it owns the whole input.
  const popup = () => suggestions.visible() ? suggestions : mentions.visible() ? mentions : undefined
  const historyPopup = createComposerHistoryPopup({ entries: options.history.entries })
  const rawGhostText = createGhostText(textBeforeCursor, rankedNames)
  // The command hint follows the highlight. Other lists hide it, and Escape
  // keeps it hidden until the token changes. The hint draws over the line, so
  // it shows only where nothing follows the caret on that line.
  const ghostText = createMemo(() => {
    if (historyPopup.visible() || suggestions.dismissedHere()) return ""
    const next = inputText()[cursorOffset()]
    if (next !== undefined && next !== "\n") return ""
    const active = popup()
    if (active === suggestions) return suggestions.ghostSuffix()
    return active ? "" : rawGhostText()
  })

  const commandSpans = createMemo((): { start: number; end: number }[] => {
    const text = inputText()
    if (!text.includes("/")) return []
    const names = completableNameSet()
    const spans: { start: number; end: number }[] = []
    // Match the leading whitespace/start as a non-captured boundary, then a
    // single capture for the command token. The whole match starts at the
    // boundary; the command starts at the "/" inside it, so cmdStart is the
    // match index plus the offset of "/" within match[0].
    const re = /(?:^|[\s])(\/[a-zA-Z][\w-]*(?::[\w-]*)?)/g
    for (const match of text.matchAll(re)) {
      const whole = match[0]
      const slash = whole.indexOf("/")
      const cmdText = whole.slice(slash)
      const cmdStart = match.index + slash
      const cmdName = cmdText.slice(1).toLowerCase()
      if (names.has(cmdName)) spans.push({ start: cmdStart, end: cmdStart + cmdText.length })
    }
    return spans
  })
  function attach(prompt: TextareaRenderable, syncAttachments: () => void, onCursor?: () => void): void {
    const commandTypeId = prompt.extmarks.registerType("command")
    createEffect(() => {
      prompt.syntaxStyle = themeCtx.syntax
      for (const extmark of prompt.extmarks.getAllForTypeId(commandTypeId)) {
        prompt.extmarks.delete(extmark.id)
      }
      const styleId = themeCtx.syntax.resolveStyleId("prompt")
      if (styleId !== null) {
        for (const span of commandSpans()) {
          prompt.extmarks.create({ start: span.start, end: span.end, styleId, typeId: commandTypeId })
        }
      }
      syncAttachments()
    })
    prompt.onCursorChange = (event) => {
      setCursorOffset(prompt.cursorOffset)
      setCursorRow(event.line)
      setCursorCol(event.visualColumn)
      onCursor?.()
    }
  }

  /** Non-destructive activation: the selected entry's original exact text is
   *  inserted (replacing and persisting the draft) but never submitted. The
   *  single path for both Enter and row clicks. */
  function activateHistoryEntry(index: number): void {
    const entry = historyPopup.rows()[index]
    historyPopup.close()
    if (entry !== undefined) replaceContent(entry)
  }

  function acceptSuggestion(submit: boolean, index?: number): void {
    const active = popup()
    const placeholder = active?.placeholder?.()
    if (placeholder) return placeholder.retry?.()
    if (!active?.claim(index)) return
    const text = active.completedText()
    if (text === undefined) return
    replaceContent(text)
    // A picked command is a message ready to go; a picked file is a word in
    // one still being written.
    if (submit && active === suggestions) options.submit()
  }

  function popupKey(key: TextEntryKeyEvent) {
    if (popup()) return classifyComposerPopupKey(key, { acceptsTab: true })
    if (historyPopup.visible()) return classifyComposerPopupKey(key, { acceptsTab: false })
    return undefined
  }

  function handleKey(key: TextEntryKeyEvent, prompt: TextareaRenderable): boolean {
    const active = popup()
    const list = active ?? historyPopup
    switch (popupKey(key)) {
      case "up": list.moveSelection(-1); break
      case "down":
        if (!active && historyPopup.selectedIndex() === historyPopup.rows().length - 1) historyPopup.close()
        else list.moveSelection(1)
        break
      case "tab": acceptSuggestion(false); break
      case "return":
        if (active) acceptSuggestion(true)
        else activateHistoryEntry(historyPopup.selectedIndex())
        break
      case "escape":
        if (active) active.dismiss()
        else historyPopup.close()
        break
      default: {
        if (key.name !== "right" || key.ctrl || key.meta || key.shift) return false
        const suffix = ghostText()
        if (!suffix) return false
        if (popup()?.claim() === false) break
        prompt.insertText(suffix)
        options.edited()
        // The caret callback arrives later; a second Right in the same burst
        // must see the accepted hint, not insert it again.
        setCursorOffset(prompt.cursorOffset)
      }
    }
    return true
  }

  const ghostContent = createMemo(() => {
    const gt = ghostText()
    if (!gt) return null
    return new StyledText([stFg(theme.textMuted)(gt)])
  })

  const popupHeight = createMemo(() => {
    const active = popup()
    if (active?.placeholder?.()) return 1
    if (active !== undefined) return Math.min(active.matches().length, PROMPT_POPUP_MAX_VISIBLE_ROWS)
    if (historyPopup.visible()) return Math.min(historyPopup.rows().length, PROMPT_POPUP_MAX_VISIBLE_ROWS)
    return 0
  })

  function Popup(size: { width: number }) {
    const width = () => Math.max(0, size.width - PROMPT_LEFT_INSET)
    return (
      <box paddingLeft={PROMPT_LEFT_INSET}>
        <Show when={popup()} fallback={
          <ComposerHistoryPopup
            history={historyPopup}
            width={width}
            onActivate={activateHistoryEntry}
          />
        }>
          {(active) => (
            <Show when={active().placeholder?.()} fallback={
              <SlashSuggestions
                suggestions={active()}
                width={width}
                onActivate={(index) => acceptSuggestion(true, index)}
              />
            }>
              {(placeholder) => <box flexDirection="row" width={width()}>
                <text selectable={false} fg={placeholder().retry ? theme.error : theme.textMuted} flexShrink={1} overflow="hidden" wrapMode="none" truncate>{placeholder().text}</text>
                <Show when={placeholder().retry}>
                  {(retry) => <Button label="Retry" hotkey="enter" onPress={() => retry()()} />}
                </Show>
              </box>}
            </Show>
          )}
        </Show>
      </box>
    )
  }

  function Ghost(size: { top: number }) {
    return (
      <Show when={ghostContent()}>
        <text
          ref={(el: TextRenderable) => {
            createEffect(() => { el.content = ghostContent() ?? new StyledText([]) })
          }}
          selectable={false}
          position="absolute" top={cursorRow() + size.top} left={cursorCol() + PROMPT_LEFT_INSET}
          overflow="hidden" wrapMode="none"
        />
      </Show>
    )
  }

  return {
    attach, handleKey, claimsPopupKey: (key: TextEntryKeyEvent) => popupKey(key) !== undefined, historyPopup, popupHeight,
    /** What the open list waits for, for the divider under it. */
    popupNote: () => popup()?.note?.(),
    Popup, Ghost,
  }
}

export type ComposerEditor = ReturnType<typeof createComposerEditor>
