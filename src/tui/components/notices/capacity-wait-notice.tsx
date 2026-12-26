/** @jsxImportSource @opentui/solid */

import { BOLD } from "@tui/terminal/text-attributes"
import { Show } from "solid-js"
import type { SessionNotice } from "../../../infra/substrate/events/session-notice.js"
import { formatMoment } from "../../../protocol/client/format.js"
import { capacityWaitText } from "../../../protocol/client/session/capacity-wait-text.js"
import { useTheme } from "../../context/theme.js"
import { wrapHints } from "../../terminal/hint-lines.js"

const PADDING_LEFT = 2
const PADDING_RIGHT = 1

/** Says above the prompt that the session waits for model capacity, for which
 *  model, why, and when it tries again (PI-MODEL-063). `own` is true in the
 *  person's own session and false in a child's view. It wraps
 *  within `width` columns, because the one-line prompt border cannot hold
 *  these facts at ordinary widths, and only at spaces, because the renderer's
 *  own word wrap also breaks a time after its colon. It draws nothing while no notice is a capacity wait. */
export function CapacityWaitNotice(props: { readonly notices: readonly SessionNotice[]; readonly own: boolean; readonly width: number }) {
  const { theme } = useTheme()
  const wait = () => props.notices.find((notice) => notice.wait !== undefined)
  const lines = ({ title, wait: waited }: SessionNotice): string =>
    wrapHints([`${title}. ${waited === undefined ? "" : capacityWaitText(waited, props.own, formatMoment)}`], props.width - PADDING_LEFT - PADDING_RIGHT, " ").join("\n")
  return <Show when={wait()}>
    {(notice) => {
      // A line break takes the place of one space, so the title keeps its length.
      const titleEnd = () => notice().title.length + 1
      return <box flexShrink={0} paddingLeft={PADDING_LEFT} paddingRight={PADDING_RIGHT}>
        <text fg={theme.textMuted} wrapMode="word"><span style={{ fg: theme.warning, attributes: BOLD }}>{lines(notice()).slice(0, titleEnd())}</span>{lines(notice()).slice(titleEnd())}</text>
      </box>
    }}
  </Show>
}
