import { createMemo, Show, untrack } from "solid-js"

import { sessionServingLabel } from "../../../../src/protocol/auth/role-protocol-types.js"
import { subagentFacts } from "../../../../src/protocol/client/work/subagent-facts.js"
import { createSessionReading } from "../../client/reading/session-reading.js"
import { summaryOf } from "../../client/session/view-state.js"
import { useClient } from "../client-context.js"
import { WorkMark } from "./work-mark.js"

/** What an opened subagent is, over its conversation (PI-INTERACTION-151). Any other session shows nothing here.
 *  A view whose prompt can leave under the keyboard takes the line as the place for the focus. */
export function AgentFacts(props: { readonly hidden?: boolean | undefined; readonly ref?: ((line: HTMLElement) => void) | undefined }) {
  const { state } = useClient()
  const row = createMemo(() => summaryOf(state(), state().sessionId))
  const roles = createSessionReading(() => row()?.kind === "subagent" ? row()?.id : undefined, untrack(() => ({ get: state().roleAssignments, subscribe: state().subscribeRoleAssignments })))
  const facts = createMemo(() => subagentFacts(row(), { interruptible: state().interruptible, waitingOn: state().waitingOn }, sessionServingLabel(roles())))
  // A link knows the way back before the unlisted child's detail arrives.
  const visible = () => facts() !== undefined || (row() === undefined && state().parentSessionId !== undefined)
  const words = () => facts()?.parts.join(" · ") ?? "Subagent"
  return <Show when={visible()}>
    <div class="agent-facts" tabindex="-1" hidden={props.hidden} ref={line => props.ref?.(line)}><WorkMark mark={facts()?.mark ?? "idle"} /><span title={words()}>{words()}</span></div>
  </Show>
}
