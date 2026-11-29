/** @jsxImportSource @opentui/solid */

import { useTheme } from "@tui/context/theme"
import { Match, Show, Switch } from "solid-js"
import { LOCAL_SERVER_COPY } from "../../../protocol/client/auth/local-server-copy.js"
import { Button } from "../../components/controls/button.js"
import { ControlledTextField } from "../../components/controls/controlled-text-field.js"
import { AUTH_CONTROL_COPY } from "../../components/modal/modal-copy.js"
import { ModalFooter } from "../../components/modal/modal-footer.js"
import type { LocalServerDialog } from "./auth-modal-options.js"
import type { TextEditorPresentation } from "../../terminal/keymap/text-entry.js"
import { BOLD } from "../../terminal/text-attributes.js"

/** The Add local server field, or the question before a local server's entry is removed. */
export function LocalServerDialogView(props: { dialog: LocalServerDialog; presentation: TextEditorPresentation; width: number; onConfirmRemove: () => void; onCancel: () => void }) {
  const { theme } = useTheme()
  return (
    <Switch>
      <Match when={props.dialog.kind === "add" ? props.dialog : undefined}>
        {(add) => {
          const status = () => add().error ?? (add().phase === "checking" ? LOCAL_SERVER_COPY.checking : add().phase === "searching" ? LOCAL_SERVER_COPY.searching : add().found ? LOCAL_SERVER_COPY.found : undefined)
          return (
            <box flexDirection="column" gap={1}>
              <text fg={theme.textMuted} wrapMode="word">{LOCAL_SERVER_COPY.lead}</text>
              <box border={["top", "bottom", "left", "right"]} borderStyle="rounded" borderColor={theme.primary} paddingLeft={1} paddingRight={1} onMouseDown={(event) => event.stopPropagation()}>
                <ControlledTextField presentation={props.presentation} focused selectionForeground={theme.selectionForeground} selectionBackground={theme.selectionBackground} placeholder={LOCAL_SERVER_COPY.placeholder} width={props.width} textColor={theme.text} placeholderColor={theme.textMuted} />
              </box>
              <Show when={status()}>{(text) => <text fg={add().error === undefined ? theme.textMuted : theme.error} wrapMode="word">{text()}</text>}</Show>
              <Show when={add().phase !== "checking"}><ModalFooter rows={[AUTH_CONTROL_COPY.add]} align="left" /></Show>
            </box>
          )
        }}
      </Match>
      <Match when={props.dialog.kind === "remove" ? props.dialog : undefined}>
        {(remove) => (
          <box flexDirection="column" gap={1}>
            <text fg={theme.warning} attributes={BOLD} wrapMode="word">{LOCAL_SERVER_COPY.removeTitle(remove().label)}</text>
            <text fg={theme.text} wrapMode="word">{LOCAL_SERVER_COPY.removeDetail(remove().id)}</text>
            <Show when={remove().error}>{(error) => <text fg={theme.error} wrapMode="word">{error()}</text>}</Show>
            <box flexDirection="row" gap={1}>
              <Button label={remove().removing ? "Removing..." : LOCAL_SERVER_COPY.removeConfirm} hotkey="y" onPress={props.onConfirmRemove} />
              <Button label="Cancel" hotkey="esc" muted onPress={props.onCancel} />
            </box>
          </box>
        )}
      </Match>
    </Switch>
  )
}
