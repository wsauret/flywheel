/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { useModalDimensions } from "@tui/components/modal/use-modal-dimensions"
import { Button } from "../components/controls/button.js"
import { ModalFrame } from "../components/modal/modal-frame.js"
import type { ModalContext } from "../components/modal-stack.js"
import { childCancelConfirmation, type ChildCancelOptions } from "../../protocol/client/work/session-controls.js"

const DIALOG_WIDTH = 64

/** The answer that the key `name` gives to a child-Cancel question: `y`
 *  confirms, Escape or `n` declines, and any other key answers nothing. */
export function childCancelKeyAnswer(name: string): boolean | undefined {
  if (name === "y") return true
  return name === "escape" || name === "n" ? false : undefined
}

/** Asks the person to confirm the Cancel of the child `name` names over
 *  every other overlay, and answers true only when the person confirms it.
 *  Every terminal surface that cancels a child asks through this dialog, or
 *  through `ChildCancelQuestion` inside a list that must stay mounted
 *  (PI-INTERACTION-095). Keep, the close control, or anything that closes
 *  the dialog declines, so a caller dispatches the Cancel only on true. */
export function confirmChildCancel(dialog: Pick<ModalContext, "push">, name: string, options?: ChildCancelOptions): Promise<boolean> {
  return new Promise((resolve) => {
    let confirmed = false
    const settle = (answer: boolean) => {
      confirmed = answer
      handle.close()
    }
    const handle = dialog.push(() => <ChildCancelDialog name={name} options={options} onAnswer={settle} />, {
      onKey: (event) => {
        const answer = childCancelKeyAnswer(event.name)
        if (answer === undefined) return
        event.preventDefault?.()
        settle(answer)
      },
      onClose: () => resolve(confirmed),
    })
  })
}

function ChildCancelDialog(props: { name: string; options?: ChildCancelOptions | undefined; onAnswer: (confirmed: boolean) => void }) {
  const { modalWidth } = useModalDimensions(DIALOG_WIDTH)
  return (
    <ModalFrame title={childCancelConfirmation(props.name, props.options).title} width={modalWidth()} onClose={() => props.onAnswer(false)}>
      <ChildCancelQuestion name={props.name} options={props.options} onAnswer={props.onAnswer} />
    </ModalFrame>
  )
}

/** The body of the child-Cancel question for the child `name` names: why
 *  Cancel is final, then the confirming and the keeping buttons. */
export function ChildCancelQuestion(props: { name: string; options?: ChildCancelOptions | undefined; onAnswer: (confirmed: boolean) => void }) {
  const { theme } = useTheme()
  const copy = () => childCancelConfirmation(props.name, props.options)
  return (
    <box flexDirection="column" gap={1}>
      <text fg={theme.text} wrapMode="word">{copy().detail}</text>
      <box flexDirection="row" flexWrap="wrap" columnGap={1}>
        <Button label={copy().confirmLabel} hotkey="y" onPress={() => props.onAnswer(true)} />
        <Button label={copy().keepLabel} hotkey="esc" muted onPress={() => props.onAnswer(false)} />
      </box>
    </box>
  )
}
