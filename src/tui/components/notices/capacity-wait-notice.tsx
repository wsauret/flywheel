/** @jsxImportSource @opentui/solid */

import { BOLD } from "@tui/terminal/text-attributes"
import { Show } from "solid-js"
import { capacityWaitReasonText, type SessionNotice } from "../../../infra/substrate/events/session-notice.js"
import { formatDateTime } from "../../../protocol/client/format.js"
import { useTheme } from "../../context/theme.js"

/** Says above the prompt that the session waits for model capacity, for which
 *  agent and model, why, and when it continues (PI-MODEL-063). It wraps,
 *  because the one-line prompt border cannot hold these facts at ordinary
 *  widths. It draws nothing while no notice is a capacity wait. */
export function CapacityWaitNotice(props: { readonly notices: readonly SessionNotice[] }) {
  const { theme } = useTheme()
  const wait = () => props.notices.find((notice) => notice.wait !== undefined)
  const details = (notice: SessionNotice): string => {
    if (notice.wait === undefined) return ""
    const { agentName, continuesAt, model, reason, answer } = notice.wait
    const cause = model !== undefined && reason !== undefined ? `${model}: ${capacityWaitReasonText(reason)}. ${answer === undefined ? "" : `${answer} `}` : ""
    return `${cause}${agentName} continues at ${formatDateTime(continuesAt)}.`
  }
  return <Show when={wait()}>
    {(notice) => <box flexShrink={0} paddingLeft={2} paddingRight={1}>
      <text fg={theme.textMuted} wrapMode="word"><span style={{ fg: theme.warning, attributes: BOLD }}>{`${notice().title}.`}</span>{` ${details(notice())}`}</text>
    </box>}
  </Show>
}
