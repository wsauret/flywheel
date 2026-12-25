/** @jsxImportSource @opentui/solid */

import type { TuiFaultNotice } from "../../tui-module.js"
import { Show } from "solid-js"
import { Button } from "../controls/button.js"
import { useKeymap } from "../../context/keymap.js"
import { useTheme } from "../../context/theme.js"
import { BOLD } from "../../terminal/text-attributes.js"

/** The runtime's one notice. Before the first session it takes the viewport;
 *  after, it sits above the composer and the transcript stays readable. A
 *  fault reads in the error color and a warning, which asks nothing of the
 *  person, in the warning color. An act that ends the fault comes with what
 *  it risks. */
export function RuntimeNotice(props: { readonly notice: TuiFaultNotice; readonly placement: "viewport" | "composer" }) {
  const { theme } = useTheme()
  const { keymap } = useKeymap()
  return <box flexDirection="column" {...(props.placement === "viewport"
    ? { flexGrow: 1, justifyContent: "center", alignItems: "center", gap: 1 } as const
    : { paddingLeft: 2, paddingRight: 1, paddingBottom: 1 } as const)}>
    <text fg={props.notice.tone === "fault" ? theme.error : theme.warning} attributes={BOLD}>{props.notice.title}</text>
    <text fg={theme.textMuted}>{props.notice.remedy}</text>
    <Show when={props.notice.detail}>{(detail) => <text fg={theme.textMuted}>{detail()}</text>}</Show>
    <Show when={props.notice.action}>{(action) => <>
      <text fg={theme.warning}>{action().risk}</text>
      {/* A row of its own takes the placement's alignment, which a Button does not. */}
      <box flexDirection="row"><Button label={action().label} hotkey={keymap.chordFor("resume")} disabled={action().busy()} onPress={action().run} /></box>
    </>}</Show>
    <Show when={props.notice.copyReport}>{(copy) => <Button label="Copy report" onPress={copy()} />}</Show>
  </box>
}
