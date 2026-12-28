/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { BOLD } from "@tui/terminal/text-attributes.js"
import { createMemo, Index, Match, Show, Switch, type JSX } from "solid-js"
import { Button } from "../../components/controls/button.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import { useWrappedLineCount } from "../../terminal/text.js"
import { factToWidth, projectFacts, type ProjectWords } from "./project-words.js"
import type { ProjectsFolderField, ProjectsQuestion, ProjectsView } from "./projects-modal-types.js"

/** The pane beside the list: the facts of the selected project, or the act
 *  that the person is about to do on it. Below the list it has only a rule
 *  above it, because a small terminal needs the lines of a border for text. */
export function ProjectPane(props: { readonly view: ProjectsView; readonly beside: boolean; readonly width: number; readonly height: number }): JSX.Element {
  const { theme } = useTheme()
  const textWidth = () => Math.max(1, props.beside ? props.width - 4 : props.width)
  const lines = () => Math.max(1, props.height - (props.beside ? 2 : 1))
  const question = () => { const pane = props.view.pane(); return pane?.kind === "question" ? pane : undefined }
  const field = () => { const pane = props.view.pane(); return pane?.kind === "folder" ? pane : undefined }
  return (
    <box width={props.width} height={props.height} flexShrink={0} flexDirection="column" overflow="hidden" borderStyle="rounded"
      border={props.beside ? ["top", "bottom", "left", "right"] : ["top"]} borderColor={props.view.pane() ? theme.primary : theme.borderSubtle}
      paddingLeft={props.beside ? 1 : 0} paddingRight={props.beside ? 1 : 0}>
      <Switch fallback={<Facts view={props.view} width={textWidth()} lines={lines()} />}>
        <Match when={question()}>{(asked) => <Question question={asked()} onAnswer={props.view.answer} />}</Match>
        <Match when={field()}>{(shown) => <FolderField field={shown()} view={props.view} width={textWidth()} />}</Match>
      </Switch>
    </box>
  )
}

/** The groups of facts, with a blank line between them where they all fit. */
function Facts(props: { readonly view: ProjectsView; readonly width: number; readonly lines: number }): JSX.Element {
  const { theme } = useTheme()
  const wrappedLines = useWrappedLineCount()
  const groups = createMemo((): readonly (readonly ProjectWords[])[] => {
    const { view } = props
    const row = view.rows()[view.cursor()]
    return row ? projectFacts(row, { deleting: view.deleting().has(row.id), now: view.now(), shownPath: view.shownPath }) : []
  })
  const whole = ({ text, path = "" }: ProjectWords): string => text + path
  const spaced = createMemo(() => {
    const { width, lines } = props
    return groups().flat().reduce((sum, fact) => sum + wrappedLines(whole(fact), width), groups().length - 1) <= lines
  })
  return (
    <Index each={groups()}>{(group, index) => (
      <box flexShrink={0} flexDirection="column" paddingTop={spaced() && index > 0 ? 1 : 0}>
        <Index each={group()}>{(fact, line) => (
          <text flexShrink={0} fg={theme[fact().tone]} attributes={index === 0 && line === 0 ? BOLD : undefined} wrapMode="word">
            {index > 0 || spaced() ? whole(fact()) : factToWidth(fact(), props.width)}
          </text>
        )}</Index>
      </box>
    )}</Index>
  )
}

/** A question before an act that cannot be undone. Cancel is in front, so
 *  Enter alone does nothing. */
function Question(props: { readonly question: ProjectsQuestion; readonly onAnswer: (confirmed: boolean) => void }): JSX.Element {
  const { theme } = useTheme()
  return (
    <box flexDirection="column" flexGrow={1} gap={1}>
      <box flexShrink={1} flexDirection="column" overflow="hidden">
        <text flexShrink={0} fg={theme.text} attributes={BOLD} wrapMode="word">{props.question.title}</text>
        <text flexShrink={0} fg={theme.text} wrapMode="word">{props.question.detail}</text>
      </box>
      <box flexShrink={0} flexDirection="row" gap={1}>
        <Button label="Cancel" focused={props.question.choice === "cancel"} onPress={() => props.onAnswer(false)} />
        <Button label={props.question.action} disabled={props.question.waits === true} focused={props.question.choice === "confirm"} onPress={() => props.onAnswer(true)} />
      </box>
    </box>
  )
}

/** The field for a path, and under it one text that says what to type, that the
 *  path was sent, or why it was not taken. */
function FolderField(props: { readonly field: ProjectsFolderField; readonly view: ProjectsView; readonly width: number }): JSX.Element {
  const { theme } = useTheme()
  return (
    <box flexDirection="column" flexGrow={1}>
      <text flexShrink={0} fg={theme.text} attributes={BOLD} wrapMode="word">{`Give ${props.field.label} another folder`}</text>
      <box flexShrink={0} paddingTop={1} paddingBottom={1}>
        <ControlledTextField presentation={props.view.folderPresentation()} focused={!props.field.sending} placeholder="~/code/app" width={props.width} textColor={theme.text} placeholderColor={theme.textMuted}
          selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} />
      </box>
      <Show when={props.field.problem} fallback={<text flexShrink={0} fg={theme.textMuted} wrapMode="word">{props.field.sending ? "Connecting the folder…" : "Type the path of a folder on this computer, or drop the folder here."}</text>}>
        {(problem) => <text flexShrink={0} fg={theme.error} wrapMode="word">{problem()}</text>}
      </Show>
    </box>
  )
}