import type { BackgroundMark } from "../../../../src/protocol/client/work/background-index.js"
import { Icon, ICONS } from "../controls/icons.js"

const RING = "M8 2.5a5.5 5.5 0 1 1 0 11a5.5 5.5 0 0 1 0-11z"

const PATHS = {
  running: RING, waiting: RING, idle: ICONS.agents, done: ICONS.check, failed: ICONS.close, held: ICONS.pause, ended: "M4.5 8h7",
} as const satisfies { readonly [Mark in BackgroundMark | "idle"]: string }

/** The mark of an agent or a command, or `idle` for the list of a session's agents while none works. One node changes
 *  its shape with the state, and `label` says what no words beside it say. */
export function WorkMark(props: { readonly mark: BackgroundMark | "idle"; readonly label?: string | undefined }) {
  return <span class="work-mark" data-mark={props.mark} role={props.label === undefined ? undefined : "img"} aria-label={props.label} aria-hidden={props.label === undefined || undefined}>
    <Icon path={PATHS[props.mark]} size={16} />
  </span>
}
