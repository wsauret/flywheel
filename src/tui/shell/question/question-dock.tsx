/** @jsxImportSource @opentui/solid */

import type { QuestionBlock, QuestionChoice, QuestionEntry, QuestionImage } from "@infra/substrate/events/output-blocks"
import { MouseButton, StyledText, bg as stBg, bold as stBold, fg as stFg, type BoxRenderable, type MouseEvent, type TextChunk, type TextRenderable } from "@opentui/core"
import { useRenderer } from "@opentui/solid"
import { useQuestionInput } from "./question-input.js"
import { OpaqueBox } from "@tui/components/layout/opaque-box"
import { useTheme } from "@tui/context/theme"
import { blendToward } from "@tui/context/theme/color-contrast.js"
import { useAttachmentImages, useQuestionImages } from "@tui/context/attachment-images.js"
import { VerticalBarBorder } from "@tui/transcript/output-blocks/border"
import { createMeasuredWidth } from "@tui/components/layout/create-measured-width"
import { batch, createEffect, createMemo, createSignal, onCleanup, onMount, Show } from "solid-js"
import { Key } from "@solid-primitives/keyed"
import { ownAnswerWords } from "../../../protocol/client/chat/questions/question-choices.js"
import { markdownPreview } from "../../../protocol/client/work/markdown-preview.js"
import type { AgentInputAnswer } from "../../../protocol/session/question-protocol-types.js"
import type { DraftCache } from "../../components/composer/create-draft-cache.js"
import { MarkdownBody } from "../../transcript/output-blocks/markdown/markdown-body.js"
import { QuestionImagePreview } from "../../transcript/output-blocks/message-images.js"
import { createQuestionForm } from "../../components/composer/question-dock-form.js"
import { layoutQuestionDockEditor } from "./question-dock-editor-layout.js"
import { createModalScrollController } from "../../components/modal/scroll/modal-scroll-controller.js"
import { ChromeControl } from "../../components/chrome/chrome-control.js"
import { needsYouCountLabel } from "../../components/composer/frame/composer-border-layout.js"
import { useHoverHighlight } from "../../components/controls/use-hover-highlight.js"
import { wrapHints } from "../../terminal/hint-lines.js"
import { chunksWidth, displayWidth, fitChunks } from "../../terminal/text.js"

interface QuestionAnswers {
  [question: string]: AgentInputAnswer
}

export interface QuestionDockProps {
  sessionId: string
  question: QuestionBlock
  startFolded?: boolean
  draftCache: DraftCache
  width: number
  /** False while an overlay covers the dock, so the dock leaves the terminal cursor alone. */
  captureFocus: () => boolean
  escapeHint?: string
  /** How many listed chats other than this one need the person. The dock
   *  hides the composer border that shows this count, so it shows it at the
   *  right end of its hint row (PI-INTERACTION-184). */
  needsYouCount: number
  /** Opens the Sessions list, where the chats that need the person lead. */
  onOpenSessions: () => void
  onAnswer: (answers: QuestionAnswers) => Promise<boolean>
  onCancel: () => Promise<boolean>
  /** Reports whether the dock has measured its content. Until it has, it
   *  takes no rows and paints nothing, so its owner keeps showing what the
   *  dock replaces. */
  onMeasured?: (measured: boolean) => void
}

const NUMBER_SHORTCUT_CEILING = 9
const QUESTION_DOCK_CHROME_WIDTH = 5
const RECOMMENDED = "Recommended"
/** The columns the word takes beside a title, with the gap before it. */
const RECOMMENDED_WIDTH = RECOMMENDED.length + 2
// An image previews under its question or choice, indented past the choice
// number, and small enough that several choices fit in the dock's rows.
const IMAGE_PREVIEW_INDENT = 3
const IMAGE_PREVIEW_ROWS = 6

// The blank rows that separate the dock's parts. The dock gives them back in
// this order when its rows are short, so the content rows (the header, the
// question, every choice, and the key hint) show before any blank row. The
// gap above the choices helps the reader most and the outer padding helps
// least.
const SPACING_SLOTS = ["choicesTop", "headerBottom", "choicesBottom", "top", "bottom"] as const
type SpacingSlot = typeof SPACING_SLOTS[number]

// The header stays above the scrolling body, so its fold control is always
// in reach, and it is the one row a folded dock keeps.
const HEADER_ROWS = 1
const DISCLOSURE_WIDTH = 2
// A key hint, or the word at the end of a row that takes text, shows only while the title or the text keeps this many columns.
const TITLE_MIN_WIDTH = 12

/** The name a question goes by beside the others of its call. */
function shortName(question: QuestionEntry, index: number): string {
  return question.header ?? `Q${index + 1}`
}

/** The option whose image the dock can read: the query names it by its id. */
function imageChoice(choice: QuestionChoice | undefined): { choiceId: string; label: string; image: QuestionImage } | undefined {
  return choice?.kind === "option" && choice.image && choice.choiceId !== undefined ? { choiceId: choice.choiceId, label: choice.label, image: choice.image } : undefined
}

/** The spacing slots of `slots` the dock keeps when it gets `allottedRows` rows
 *  and its content without spacing needs `contentRows`. Only spare rows become
 *  blank rows. */
function dockSpacing(slots: readonly SpacingSlot[], allottedRows: number, contentRows: number): ReadonlySet<SpacingSlot> {
  return new Set(slots.slice(0, Math.max(0, allottedRows - contentRows)))
}

export function QuestionDock(props: QuestionDockProps) {
  const themeContext = useTheme()
  const { theme } = themeContext
  const renderer = useRenderer()
  const scroll = createModalScrollController()
  onCleanup(scroll.detach)

  const form = createQuestionForm({
    question: () => props.question,
    ownerId: () => props.sessionId,
    startFolded: () => props.startFolded === true,
    // eslint-disable-next-line solid/reactivity -- the draft cache is one object for the dock's lifetime
    drafts: props.draftCache.questions,
    onAnswer: (answers) => props.onAnswer(answers),
    onCancel: () => props.onCancel(),
  })

  // Registers with the single question-input authority instead of an
  // independent global listener, so a real modal opened over a pending
  // question (e.g. the auth modal) is dispatched to first - see
  // question-input.tsx.
  const questionInput = useQuestionInput()
  onMount(() => {
    onCleanup(questionInput.register({
      onKey: (event) => viewImage(event) || form.handleKey(event),
      onPaste: form.handlePaste,
      onReveal: () => { if (form.collapsed()) form.toggleCollapsed() },
    }))
  })

  // The editable row under the dock cursor places the terminal cursor while it
  // renders, as the prompt textarea does. Nothing renders a caret elsewhere, so
  // the dock hides the cursor when the caret leaves the editable rows.
  const caretShown = () => props.captureFocus() && !form.collapsed() && form.isOnEditable()
  createEffect(() => { if (!caretShown()) renderer.setCursorPosition(0, 0, false) })
  onCleanup(() => renderer.setCursorPosition(0, 0, false))

  const headerWidth = createMeasuredWidth(() => props.width - QUESTION_DOCK_CHROME_WIDTH)
  const questionText = () => form.currentQuestion()?.question ?? ""
  const inlineQuestion = createMemo(() => {
    const asked = questionText()
    return form.questions().length === 1 && displayWidth(asked) + DISCLOSURE_WIDTH + " ctrl+t".length <= headerWidth.width()
      && markdownPreview(asked) === asked
  })

  function headerTitles(folded: boolean): [full: TextChunk[], compact?: TextChunk[]] {
    const questions = form.questions()
    const title = (text: string) => folded ? stBold(stFg(theme.primary)(text)) : stFg(theme.textMuted)(text)
    const separator = stFg(theme.textMuted)(" \u00B7 ")
    if (questions.length > 1) {
      if (folded) return [[title(`${questions.length} questions`), separator, stFg(theme.text)(markdownPreview(questions[0]?.question ?? ""))]]
      const active = form.currentQuestion()?.header ?? "Question"
      const chips = questions.map((entry, index) => {
        const current = index === form.tab()
        const answered = form.isAnswered(index)
        const color = current ? theme.primary : answered ? theme.success : theme.textMuted
        return stFg(color)(`${index ? "  " : ""}${current || answered ? "●" : "○"} ${shortName(entry, index)}`)
      })
      return [chips, [title(`${form.tab() + 1}/${questions.length} ${active}`)]]
    }
    if (folded) return [[title(markdownPreview(questionText()))]]
    return [inlineQuestion() ? [stBold(stFg(theme.textBright)(questionText()))] : []]
  }

  const needsYouLabel = () => needsYouCountLabel(props.needsYouCount)
  // The Sessions control pads one column on each side of its label.
  const needsYouWidth = () => {
    const label = needsYouLabel()
    return label ? displayWidth(label) + 2 : 0
  }
  // The header row fits its title and key hint to the columns it has, which
  // can be fewer than the shell's line width on a phone terminal. The title
  // keeps priority over the hint, and a title that fits no way is cut.
  const header = createMemo(() => {
    const folded = form.collapsed()
    const room = headerWidth.width() - DISCLOSURE_WIDTH - (folded ? needsYouWidth() : 0)
    const [full, compact = full] = headerTitles(folded)
    const compactWidth = chunksWidth(compact)
    const minimum = compactWidth <= room ? compactWidth : TITLE_MIN_WIDTH
    const hints = folded ? ["ctrl+t"] : ["ctrl+t hide", "ctrl+t"]
    const hint = hints.find(text => minimum + 1 + text.length <= room) ?? ""
    const width = room - (hint ? hint.length + 1 : 0)
    const title = full !== compact && chunksWidth(full) <= width ? full : fitChunks(compact, width)
    const arrow = stFg(theme.primary)(folded ? "\u25B8 " : "\u25BE ")
    return { title: new StyledText([arrow, ...title]), hint }
  })
  const headerHover = useHoverHighlight()

  const previewWidth = () => props.width - QUESTION_DOCK_CHROME_WIDTH - IMAGE_PREVIEW_INDENT
  const questionImageLabel = () => form.currentQuestion()?.header ?? "image"

  function ImagePreviewRow(previewProps: { choiceId?: string; label: string; image: QuestionImage }) {
    return (
      <box paddingLeft={IMAGE_PREVIEW_INDENT} flexShrink={0}>
        <QuestionImagePreview
          address={{ sessionId: props.sessionId, toolUseId: props.question.toolUseId, question: form.tab(), ...(previewProps.choiceId === undefined ? {} : { choiceId: previewProps.choiceId }) }}
          size={previewProps.image}
          label={previewProps.label}
          width={previewWidth()}
          rows={IMAGE_PREVIEW_ROWS}
        />
      </box>
    )
  }

  // The image that `v` opens: the focused choice's, or else the question's.
  // A choice with a text field takes `v` as text, so it offers no key.
  const attachments = useAttachmentImages()
  const reads = useQuestionImages()
  const viewable = () => {
    if (!reads || !attachments.open || form.collapsed() || form.isOnEditable()) return undefined
    const choice = imageChoice(form.currentChoices()[form.cursor()])
    if (choice) return { choiceId: choice.choiceId, label: choice.label }
    return form.currentQuestion()?.image ? { choiceId: undefined, label: questionImageLabel() } : undefined
  }
  function viewImage(event: { name: string; ctrl?: boolean; meta?: boolean; shift?: boolean; preventDefault?: () => void }): boolean {
    const target = viewable()
    if (event.name !== "v" || event.ctrl || event.meta || event.shift || !target || !reads || form.settlement() !== "idle") return false
    event.preventDefault?.()
    const address = { sessionId: props.sessionId, toolUseId: props.question.toolUseId, question: form.tab(), ...(target.choiceId === undefined ? {} : { choiceId: target.choiceId }) }
    void reads.read(address).then((result) => { if (result.kind === "image") attachments.open?.({ mediaType: result.mediaType, data: result.data }, target.label) })
    return true
  }

  /** A lone question that takes one choice sends its pick, so only the others mark one. */
  const marked = () => form.multi() || form.total() > 1

  function choiceHeading(choice: QuestionChoice, choiceIndex: number) {
    const isCursor = form.cursor() === choiceIndex
    const picked = form.isPicked(choiceIndex)
    const glyph = form.multi()
      ? (picked ? "\u25A3" : "\u25A1")
      : (picked ? "\u25CF" : "\u25CB")
    const number = choiceIndex < NUMBER_SHORTCUT_CEILING ? `${choiceIndex + 1}` : " "
    const prefix = `${number}  ${marked() ? `${glyph} ` : ""}`
    const words = choice.kind === "freeform" ? ownAnswerWords(choice) : { title: choice.label, placeholder: "" }
    const title = words.title ?? ""
    const recommended = choice.kind === "option" && choice.recommended === true
    const typed = choice.kind === "option" && choice.requiresText ? TITLE_MIN_WIDTH : 0
    return {
      prefix,
      indent: displayWidth(prefix),
      prefixColor: picked || isCursor ? theme.primary : theme.textMuted,
      titleColor: isCursor ? theme.textBright : theme.text,
      title,
      placeholder: words.placeholder,
      description: choice.kind === "option" ? choice.description ?? "" : "",
      recommended,
      // The word stands at the right end of the title's row, or under a title that leaves it, and the text typed after the title, no room.
      recommendedAside: recommended && displayWidth(prefix + title) + typed + RECOMMENDED_WIDTH <= headerWidth.width(),
      isCursor,
      // The cursor's row has the stronger ground, because Enter takes it.
      ground: isCursor ? theme.backgroundElement : recommended ? blendToward(theme.backgroundRaised, theme.backgroundElement, 0.5) : undefined,
    }
  }
  type ChoiceHeading = ReturnType<typeof choiceHeading>

  function titleContent({ titleColor, title, isCursor }: ChoiceHeading): StyledText {
    const name = stFg(titleColor)(title)
    return new StyledText([isCursor ? stBold(name) : name])
  }

  function EditableRow(rowProps: { heading: ChoiceHeading; choiceIndex: number }) {
    const measured = createMeasuredWidth(() => headerWidth.width() - (rowProps.heading.recommendedAside ? RECOMMENDED_WIDTH : 0))
    let textElement: TextRenderable | undefined
    // One layout per change serves content, mouse hit testing, and the cursor placed on every frame.
    const layout = createMemo(() => {
      const style = rowProps.heading
      const presentation = form.editorPresentation(rowProps.choiceIndex)
      const separator = !style.title ? "" : presentation.value ? ": " : style.isCursor || style.placeholder ? " " : ""
      const result = layoutQuestionDockEditor({
        prefix: style.prefix + style.title + separator,
        indent: style.indent,
        value: presentation.value,
        cursor: presentation.cursor,
        selection: presentation.selection,
        width: measured.width() || 10_000,
        showCaret: style.isCursor && props.captureFocus(),
      })
      form.setEditorVisualLines(rowProps.choiceIndex, result.visualLines)
      return result
    })
    const content = () => {
      const style = rowProps.heading
      const currentLayout = layout()
      const text = currentLayout.text
      const boundaries = new Set([0, style.prefix.length, text.length])
      const title = currentLayout.prefixRange(style.prefix.length, style.prefix.length + style.title.length)
      boundaries.add(title.end)
      for (const selection of currentLayout.selections) { boundaries.add(selection.start); boundaries.add(selection.end) }
      const points = [...boundaries].sort((left, right) => left - right)
      const chunks: TextChunk[] = []
      for (let index = 0; index < points.length - 1; index++) {
        const start = points[index] ?? 0
        const end = points[index + 1] ?? start
        const value = text.slice(start, end)
        if (!value) continue
        if (currentLayout.selections.some((selection) => start >= selection.start && end <= selection.end)) {
          chunks.push(stBg(theme.selectionBackground)(stFg(theme.selectionForeground)(value)))
        } else {
          const chunk = stFg(start < style.prefix.length ? style.prefixColor : style.titleColor)(value)
          chunks.push(style.isCursor && start >= title.start && end <= title.end ? stBold(chunk) : chunk)
        }
      }
      if (!form.editorPresentation(rowProps.choiceIndex).value) chunks.push(stFg(theme.textMuted)(style.placeholder))
      return new StyledText(chunks)
    }
    const placeCursor = (event: MouseEvent) => {
      if (event.button !== MouseButton.LEFT || !textElement) return
      event.preventDefault()
      event.stopPropagation()
      form.focusEditor(rowProps.choiceIndex, layout().cursorOffsetAt(event.x - textElement.x, event.y - textElement.y))
    }
    return (
      <box ref={(element: BoxRenderable) => {
        measured.ref(element)
        // The box, not the text, places the cursor: text renderables skip
        // renderAfter. The text sits at the box's origin.
        // oxlint-disable-next-line solid/reactivity -- boundary: OpenTUI calls renderAfter on every frame, so it reads the current layout untracked
        element.renderAfter = function () {
          const caret = layout().caret
          if (!caret) return
          // The scrollbox clips glyphs, not the terminal cursor.
          const row = this.screenY + caret.row
          if (!scroll.showsScreenRow(row)) { renderer.setCursorPosition(0, 0, false); return }
          // Terminal cursor coordinates are one-based.
          renderer.setCursorPosition(this.screenX + caret.column + 1, row + 1, true)
          renderer.setCursorStyle({ style: "block", blinking: true, color: themeContext.cursorColor })
        }
      }} flexGrow={1} flexShrink={1} flexBasis={0} selectable={false} onMouseDown={placeCursor}>
        <text ref={(element: TextRenderable) => {
          textElement = element
          createEffect(() => {
            element.content = content()
            if (form.cursor() === rowProps.choiceIndex) scroll.scrollIntoView(element, { preferTop: true, row: layout().caret?.row })
          })
        }} overflow="hidden" wrapMode="none" selectable={false} />
      </box>
    )
  }

  const footerWidth = createMeasuredWidth(headerWidth.width)
  const hintsContent = () => {
    if (form.settlement() !== "idle") {
      return [form.settlement() === "sending" ? "Sending response..." : "Response received"]
    }
    // Enter moves to the next question until the last one, which it submits.
    // Inside a text row the arrow keys move the caret, not the question.
    const enter = form.tab() < form.total() - 1 ? "enter next" : "enter submit"
    const hints = ["↑↓ move"]
    if (form.isOnEditable()) {
      hints.push("shift+enter newline", enter)
    } else {
      const last = Math.min(NUMBER_SHORTCUT_CEILING, form.currentChoices().length)
      const numbers = last === 1 ? "1" : `1-${last}`
      if (form.multi()) hints.push(`space or ${numbers} toggle`, enter)
      else hints.push(`enter or ${numbers} select`)
    }
    if (viewable()) hints.push("v view image")
    if (form.total() > 1 && !form.isOnEditable()) hints.push("←→ question")
    hints.push(`esc ${props.escapeHint ?? "skip"}`)
    return hints
  }
  const hintLines = createMemo(() => wrapHints(hintsContent(), footerWidth.width() - needsYouWidth()))

  // The dock gets the rows its layout leaves. It scrolls inside them and
  // keeps the focused choice visible, with the question above it whenever
  // both fit, so a long question never pushes the choices out of the frame.
  // Yoga cannot size a shrinking scrollbox from its content reliably. Ask
  // for the unpadded content plus every spacing slot, then drop spacing
  // to fit the actual height. The first measurement stays out of the flow
  // and transparent so the prompt stays put until the dock takes its rows.
  //
  // Apply both measurements together before the next layout. Changing the
  // spacing in a size callback can cause a second layout in the same frame:
  // the dock then counts the new padding as content when it reopens wider.
  //
  // A folded dock takes its one header row and needs no measurement. Its
  // body stays mounted but leaves the layout, so the body keeps its last
  // measured height, and a dock that opens for the first time takes one
  // row more than its header while it measures, never zero rows.
  // With the whole question in the header, the choices follow it, and the gap above them is the only one.
  const slots = createMemo(() => inlineQuestion() && !form.currentQuestion()?.image ? SPACING_SLOTS.filter((slot) => slot !== "headerBottom") : SPACING_SLOTS)
  const [contentRows, setContentRows] = createSignal(0)
  let laidOutContentRows = 0
  const [allottedRows, setAllottedRows] = createSignal<number>()
  let laidOutRows: number | undefined
  const rows = () => form.collapsed() ? HEADER_ROWS : contentRows() > 0 ? contentRows() + slots().length : undefined
  const measured = createMemo((placed: boolean) => placed || rows() !== undefined, false)
  createEffect(() => props.onMeasured?.(measured()))
  onCleanup(() => props.onMeasured?.(false))
  const spacing = createMemo(() => dockSpacing(slots(), allottedRows() ?? Number.POSITIVE_INFINITY, contentRows()))
  const gap = (slot: SpacingSlot) => spacing().has(slot) ? 1 : 0
  // The top slot pads the header, outside the scrolling body.
  const bodyPadding = () => spacing().size - gap("top")
  // The scrollbar shows only while the content does not fit. Its own rule
  // reads the sizes of the previous layout, so it would flash on the first
  // frame of every question.
  const overflowing = () => contentRows() > (allottedRows() ?? Number.POSITIVE_INFINITY)
  const content = () => (
    <box flexDirection="column" flexShrink={0} paddingTop={gap("headerBottom")} paddingBottom={gap("bottom")}
      onSizeChange={function (this: BoxRenderable) {
        if (!Number.isFinite(this.height) || form.collapsed()) return
        laidOutContentRows = this.height - bodyPadding() + HEADER_ROWS
        if (laidOutContentRows !== contentRows()) this.requestRender()
      }}>
      <Show when={!inlineQuestion()}>
        <MarkdownBody cache={true} textColor={theme.textBright}>{questionText()}</MarkdownBody>
      </Show>
      <Show when={form.currentQuestion()?.image}>
        {(image) => <ImagePreviewRow label={questionImageLabel()} image={image()} />}
      </Show>

      <box flexDirection="column" paddingTop={gap("choicesTop")} paddingBottom={gap("choicesBottom")}>
        {/* Choice ids repeat between questions, so the key names the question too. A row
            kept for the next question reads its removed image while it updates, and
            Solid throws a stale read. */}
        <Key each={form.currentChoices()} by={(choice) => `${form.tab()}:${choice.kind === "option" ? `option:${choice.choiceId}` : "freeform"}`}>
          {(choice, i) => {
            const editable = () => { const current = choice(); return current.kind === "freeform" || current.requiresText }
            const heading = createMemo(() => choiceHeading(choice(), i()))
            // A plain choice scrolls into view with its image, so focus
            // never leaves the image it picks below the fold.
            let shown: BoxRenderable | undefined
            return (
            <>
              <Show when={choice().kind === "freeform" && i() > 0}>
                <text fg={theme.border} wrapMode="none" overflow="hidden" selectable={false}>{"\u2500".repeat(headerWidth.width())}</text>
              </Show>
              <box ref={(element: BoxRenderable) => { shown = element }} flexDirection="column" flexShrink={0}>
                <box flexDirection="column" backgroundColor={heading().ground}>
                  <box flexDirection="row">
                    {editable()
                      ? <EditableRow heading={heading()} choiceIndex={i()} />
                      : (
                        <>
                          <text flexShrink={0} fg={heading().prefixColor} wrapMode="none">{heading().prefix}</text>
                          <text flexGrow={1} flexShrink={1} flexBasis={0}
                            ref={(element: TextRenderable) => {
                              createEffect(() => {
                                element.content = titleContent(heading())
                                if (form.cursor() === i() && shown) scroll.scrollIntoView(shown, { preferTop: true })
                              })
                            }}
                            wrapMode="word"
                          />
                        </>
                      )}
                    <Show when={heading().recommendedAside}>
                      <text flexShrink={0} fg={theme.textSubtle} wrapMode="none">{`  ${RECOMMENDED}`}</text>
                    </Show>
                  </box>
                  <Show when={heading().recommended && !heading().recommendedAside}>
                    <text marginLeft={heading().indent} fg={theme.textSubtle} wrapMode="none">{RECOMMENDED}</text>
                  </Show>
                  <Show when={heading().description}>
                    {(description) => <text marginLeft={heading().indent} fg={theme.textMuted} wrapMode="word">{description()}</text>}
                  </Show>
                </box>
                <Show when={imageChoice(choice())}>
                  {(option) => <ImagePreviewRow choiceId={option().choiceId} label={option().label} image={option().image} />}
                </Show>
              </box>
              <Show when={form.editorError()?.choiceIndex === i() ? form.editorError() : undefined}>
                {(error) => <text fg={theme.error}>{`${" ".repeat(IMAGE_PREVIEW_INDENT)}${error().message}`}</text>}
              </Show>
            </>
          )}}
        </Key>
        <Show when={form.editorError()?.choiceIndex === undefined ? form.editorError() : undefined}>
          {(error) => <text fg={theme.error}>{`${" ".repeat(IMAGE_PREVIEW_INDENT)}${error().message}`}</text>}
        </Show>
      </box>

      <box ref={footerWidth.ref} flexDirection="row" height={hintLines().length}>
        <text flexGrow={1} flexShrink={1} fg={theme.textMuted} wrapMode="none">{hintLines().join("\n")}</text>
        <NeedsYou />
      </box>
    </box>
  )
  function NeedsYou() {
    return (
      <Show when={needsYouLabel()}>
        {(label) => (
          <ChromeControl hoverColor={theme.backgroundElement} onPress={() => props.onOpenSessions()}>
            <text fg={theme.warning} selectable={false} wrapMode="none">{label()}</text>
          </ChromeControl>
        )}
      </Show>
    )
  }
  // The dock scrolls only its content. The rail and the fill stay
  // outside the scrollbox, because a scrollbox clips its content rows but
  // not the border of a box taller than its viewport. The vertical padding
  // moves inside the scrollbox as spacing slots, so a short dock spends its
  // rows on content first. The dock scrolls only when even its content
  // without spacing is taller than its rows.
  return (
    <OpaqueBox
      flexDirection="column"
      flexShrink={1}
      position={measured() ? "relative" : "absolute"}
      left={0}
      right={0}
      bottom={0}
      opacity={measured() ? 1 : 0}
      flexBasis={measured() ? rows() ?? HEADER_ROWS + 1 : "auto"}
      onSizeChange={function (this: BoxRenderable) {
        if (!Number.isFinite(this.height) || form.collapsed() || contentRows() === 0) return
        laidOutRows = this.height
        if (laidOutRows !== allottedRows()) this.requestRender()
      }}
      // Assigned before insertion, so the parent registers the pass.
      ref={(element: BoxRenderable) => { element.onLifecyclePass = () => batch(() => {
        setContentRows(laidOutContentRows)
        setAllottedRows(laidOutRows)
      }) }}
      paddingLeft={2}
      paddingRight={2}
      // The raised fill sits inside the border ring: the rail column keeps
      // the default background so Terminal.app renders the bar connected.
      interiorColor={theme.backgroundRaised}
      // The left divider acts as an attachment point to the transcript above:
      // this dock is the active input surface, not a passive status card.
      border={["left"]}
      borderColor={theme.primary}
      customBorderChars={VerticalBarBorder}
    >
      <box ref={headerWidth.ref} flexDirection="row" flexShrink={0} paddingTop={form.collapsed() ? 0 : gap("top")}>
        <box flexDirection="row" flexGrow={1} flexShrink={1} height={HEADER_ROWS} selectable={false}
          backgroundColor={headerHover.background()} {...headerHover.handlers}
          onMouseDown={(event: MouseEvent) => { if (event.button !== MouseButton.LEFT) return; event.stopPropagation(); form.toggleCollapsed() }}>
          <text flexGrow={1} flexShrink={1} ref={(el: TextRenderable) => { createEffect(() => { el.content = header().title }) }} overflow="hidden" wrapMode="none" selectable={false} />
          <Show when={header().hint}>{(hint) => <text flexShrink={0} fg={theme.textMuted} wrapMode="none" selectable={false}>{` ${hint()}`}</text>}</Show>
        </box>
        <Show when={form.collapsed()}><NeedsYou /></Show>
      </box>
      {/* A folded body stays mounted, so its picks, text, carets, and scroll
          place return with it. Hidden, it takes no rows, keys, or clicks. */}
      <scrollbox ref={scroll.attach} visible={!form.collapsed()}
        minHeight={1} flexBasis={0} flexGrow={1} scrollY={true} scrollX={false} verticalScrollbarOptions={{ visible: overflowing() }}>
        {content()}
      </scrollbox>
    </OpaqueBox>
  )
}
