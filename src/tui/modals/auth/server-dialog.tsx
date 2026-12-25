/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { For, Match, Show, Switch } from "solid-js"
import { SERVER_COPY } from "../../../protocol/client/auth/server-copy.js"
import { Button } from "../../components/controls/button.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import { AUTH_CONTROL_COPY } from "../../components/modal/modal-copy.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import type { ServerDialog } from "./auth-modal-options.js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"
import { BOLD } from "../../terminal/text-attributes.js"

/** The rows of the result step around its list of models: the result line, the button, and the gaps. */
const RESULT_CHROME_ROWS = 4

/** The steps of Add server, or the question before a server's entry is removed. */
export function ServerDialogView(props: { dialog: ServerDialog; presentation: TextEditorPresentation; width: number; maxHeight: number; onConfirmRemove: () => void; onLeave: () => void }) {
  const { theme } = useTheme()
  return (
    <Switch>
      <Match when={props.dialog.kind === "address" ? props.dialog : undefined}>
        {(step) => {
          const status = () => step().phase === "checking" ? SERVER_COPY.checking : step().error ?? (step().phase === "searching" ? SERVER_COPY.searching : step().found ? SERVER_COPY.found : undefined)
          return <ServerForm lead={SERVER_COPY.lead} placeholder={SERVER_COPY.placeholder} presentation={props.presentation} width={props.width}
            status={status()} problem={step().phase !== "checking" && step().error !== undefined} checking={step().phase === "checking"} footer={AUTH_CONTROL_COPY.add} />
        }}
      </Match>
      <Match when={props.dialog.kind === "key" ? props.dialog : undefined}>
        {(step) => <ServerForm lead={SERVER_COPY.keyLead(step().address, step().profile.displayName)} placeholder={SERVER_COPY.keyPlaceholder} presentation={props.presentation} width={props.width} countCharacters
          status={step().checking ? SERVER_COPY.checking : step().answer?.text} problem={!step().checking && step().answer?.problem === true} checking={step().checking} footer={AUTH_CONTROL_COPY.addKey} />}
      </Match>
      <Match when={props.dialog.kind === "added" ? props.dialog : undefined}>
        {(added) => <ServerResult added={added()} maxHeight={props.maxHeight} onDone={props.onLeave} />}
      </Match>
      <Match when={props.dialog.kind === "remove" ? props.dialog : undefined}>
        {(remove) => (
          <box flexDirection="column" gap={1}>
            <text fg={theme.warning} attributes={BOLD} wrapMode="word">{SERVER_COPY.removeTitle(remove().label)}</text>
            <text fg={theme.text} wrapMode="word">{SERVER_COPY.removeDetail(remove().server)}</text>
            <Show when={remove().error}>{(error) => <text fg={theme.error} wrapMode="word">{error()}</text>}</Show>
            <box flexDirection="row" gap={1}>
              <Button label={remove().removing ? "Removing..." : SERVER_COPY.removeConfirm} hotkey="y" onPress={props.onConfirmRemove} />
              <Button label="Cancel" hotkey="esc" muted onPress={props.onLeave} />
            </box>
          </box>
        )}
      </Match>
    </Switch>
  )
}

/** One step of Add server: what to type, its field, and what the runtime says about it. */
function ServerForm(props: { lead: string; placeholder: string; presentation: TextEditorPresentation; width: number; countCharacters?: boolean; status: string | undefined; problem: boolean; checking: boolean; footer: string }) {
  const { theme } = useTheme()
  const length = () => props.presentation.value.length
  return (
    <box flexDirection="column" gap={1}>
      <text fg={theme.textMuted} wrapMode="word">{props.lead}</text>
      <box flexDirection="column">
        <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary} paddingLeft={1} paddingRight={1} onMouseDown={(event) => event.stopPropagation()}>
          <ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder={props.placeholder} width={props.width} textColor={theme.text} placeholderColor={theme.textMuted} />
        </box>
        <Show when={props.countCharacters && length() > 0}><text fg={theme.textMuted}>{`${length()} ${length() === 1 ? "character" : "characters"}`}</text></Show>
      </box>
      <Show when={props.status}>{(text) => <text fg={props.problem ? theme.error : theme.textMuted} wrapMode="word">{text()}</text>}</Show>
      <Show when={!props.checking}><ModalFooter rows={[props.footer]} align="left" /></Show>
    </box>
  )
}

/** The server that was added, with as many of its models as the screen takes. */
function ServerResult(props: { added: Extract<ServerDialog, { kind: "added" }>; maxHeight: number; onDone: () => void }) {
  const { theme } = useTheme()
  const rows = () => Math.max(2, props.maxHeight - RESULT_CHROME_ROWS)
  const shown = () => props.added.models.length <= rows() ? props.added.models : props.added.models.slice(0, rows() - 1)
  const hidden = () => props.added.models.length - shown().length
  return (
    <box flexDirection="column" gap={1}>
      <text fg={theme.success} wrapMode="word">{`${SERVER_COPY.added(props.added.id, props.added.models.length)} at ${props.added.baseUrl}`}</text>
      <Show when={props.added.models.length > 0}>
        <box flexDirection="column">
          <For each={shown()}>{(model) => <text fg={theme.text} wrapMode="none" truncate>{`  ${model}`}</text>}</For>
          <Show when={hidden() > 0}><text fg={theme.textMuted}>{`  and ${hidden()} more`}</text></Show>
        </box>
      </Show>
      <Button label="Done" hotkey="enter" focused onPress={props.onDone} />
    </box>
  )
}
