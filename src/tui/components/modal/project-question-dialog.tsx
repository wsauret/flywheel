/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { BOLD } from "@tui/terminal/text-attributes"
import { batch, createSignal, Show, type Accessor } from "solid-js"

import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { ProjectAnswers } from "../../../protocol/client/projects/project-data-copy.js"
import { Button } from "../controls/button.js"
import { ModalFooter } from "./modal-footer.js"
import { ModalFrame } from "./modal-frame.js"
import type { ModalContext, ModalHandle } from "../modal-stack.js"

const DIALOG_WIDTH = 72

type Asked = "waits" | "sent" | { readonly problem: string }

/** Asks a question about a project with the two answers that `question` names.
 *  `answer` does what the person said and answers why it was refused, which the
 *  dialog then says. The dialog closes once it is done, and on Escape. */
export function askAboutProject(dialog: Pick<ModalContext, "push">, question: ProjectAnswers, answer: (yes: boolean) => Promise<string | undefined>): ModalHandle {
  const [yes, setYes] = createSignal(question.first === "yes")
  const [asked, setAsked] = createSignal<Asked>("waits")
  async function send(word: boolean): Promise<void> {
    if (asked() === "sent") return
    batch(() => { setYes(word); setAsked("sent") })
    const problem = await answer(word).catch(errorMessage)
    if (problem === undefined) handle.close()
    else setAsked({ problem })
  }
  const handle = dialog.push(() => <ProjectQuestionDialog question={question} yes={yes} asked={asked} onAnswer={(word) => { void send(word) }} onClose={() => { handle.close() }} />, {
    onKey(event) {
      event.preventDefault?.()
      switch (event.name) {
        case "escape": handle.close(); return
        case "return":
        case "enter": void send(yes()); return
        case "up":
        case "down":
        case "left":
        case "right":
        case "tab": if (asked() !== "sent") setYes((word) => !word)
      }
    },
  })
  return handle
}

function ProjectQuestionDialog(props: { readonly question: ProjectAnswers; readonly yes: Accessor<boolean>; readonly asked: Accessor<Asked>; readonly onAnswer: (yes: boolean) => void; readonly onClose: () => void }) {
  const { theme } = useTheme()
  const { modalWidth } = useModalDimensions(DIALOG_WIDTH)
  const sent = () => props.asked() === "sent"
  const problem = () => { const asked = props.asked(); return typeof asked === "object" ? asked.problem : undefined }
  return (
    <ModalFrame title="Project sessions" width={modalWidth()} onClose={() => props.onClose()} gap={1}>
      <box flexDirection="column">
        {/* The frame cuts its title at one line, and the question can name a long folder. */}
        <text fg={theme.text} attributes={BOLD} wrapMode="word">{props.question.title}</text>
        <text fg={theme.text} wrapMode="word">{props.question.detail}</text>
      </box>
      <Show when={problem()}>{(text) => <text fg={theme.error} wrapMode="word">{text()}</text>}</Show>
      <box flexDirection="column">
        <Button label={props.question.yes} focused={props.yes()} disabled={sent()} onPress={() => props.onAnswer(true)} />
        <Button label={props.question.no} focused={!props.yes()} disabled={sent()} onPress={() => props.onAnswer(false)} />
      </box>
      <ModalFooter rows={[sent() && props.yes() ? props.question.sending : `↑↓ choose · enter select · esc ${props.question.escape}`]} />
    </ModalFrame>
  )
}
