import { createMemo, type Accessor } from "solid-js"

import type { ClientViewState, SessionSummary } from "../session/view-state.js"
import { offeredSessionControls, sessionControls } from "../../../../src/protocol/client/work/session-controls.js"

interface RunControls {
  /** The agent whose own controls these are, or undefined for a chat's. */
  readonly agent: string | undefined
  /** Whether these stand in for those of the shown agent, so they keep their place and do nothing. */
  readonly held: boolean
  readonly message: boolean
  readonly interrupt: boolean
  readonly resume: boolean
  readonly stop: boolean
}
const NONE: RunControls = { agent: undefined, held: false, message: false, interrupt: false, resume: false, stop: false }

/** The run controls of the open session, from its row and its live status. On a move to an agent, the controls of the
 *  last agent, or of the chat that it opened from, stay as held until the new one's row, its status, and for Resume its
 *  transcript window have arrived, in whichever order. A chat takes no agent's controls. A row that cannot
 *  be read ends the hold, because nothing will replace those controls. `waits` is true while the new agent's row, or a
 *  new run of it, is still to come; the box then takes text as if the agent takes a message. `statusDue` says whether a
 *  runner holds the agent: the runtime answers no status for one that none holds, such as an agent that was interrupted
 *  before a restart, and its row then decides alone. Undefined leaves it to the row, as for a subagent, whose row admits
 *  Interrupt only while its run goes on. */
export function createRunControls(options: {
  readonly state: Accessor<ClientViewState>
  readonly row: Accessor<SessionSummary | undefined>
  readonly child: Accessor<boolean>
  readonly waits: Accessor<boolean>
  readonly statusDue: Accessor<boolean | undefined>
}): Accessor<RunControls> {
  return createMemo<RunControls>((last) => {
    const { sessionId, interruptible, processStatus, windowCurrent, unavailable, opening } = options.state()
    const row = options.row()
    const { message, interrupt, resume } = sessionControls(row)
    if (options.waits()) return { ...(row === undefined && opening?.failure !== undefined ? NONE : last), held: true, message: true }
    const statusUnread = processStatus === undefined && (interrupt || resume) && (options.statusDue() ?? interrupt)
    const windowUnread = !windowCurrent && unavailable === undefined && resume
    const replaces = last.agent === undefined ? last.held : last.agent !== sessionId
    if (options.child() && !interruptible && (statusUnread || windowUnread) && replaces) return { ...last, held: true, message }
    const { primary, stop } = offeredSessionControls(row, interruptible)
    return { agent: options.child() ? sessionId : undefined, held: false, message, interrupt: primary === "interrupt", resume: primary === "resume", stop }
  }, NONE)
}
