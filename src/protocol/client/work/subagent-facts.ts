import { modelSeatLabel } from "../../auth/role-protocol-types.js"
import type { SessionRow } from "../../runtime/app-service-types.js"
import type { BackgroundWorkStatus } from "../../session/background-index-protocol-types.js"
import { formatElapsed } from "../format.js"
import { agentState, type BackgroundMark } from "./background-index.js"
import { sessionControls } from "./session-controls.js"

type SubagentRow = Extract<SessionRow, { kind: "subagent" }>

/** What the facts read of a child's row, which the session summary of a client also holds. */
interface OpenedChild extends Pick<SessionRow, "kind" | "admittedActions" | "totalsLoading" | "durationMs">, Pick<SubagentRow, "runOutcome" | "agent"> {}

/** What an opened subagent says of itself, before its conversation: its persona, its state, how long it ran, and the
 *  model and effort (PI-INTERACTION-151). */
export interface SubagentFacts {
  readonly mark: BackgroundMark
  readonly parts: readonly string[]
}

/** What an opened subagent does now: whether it has something to interrupt, and the reply that it waits on. */
interface LiveAgent {
  readonly interruptible: boolean
  readonly waitingOn: string | undefined
}

/** `serving` labels the model that serves the agent now. Undefined for a row of any other kind. */
export function subagentFacts(row: OpenedChild | null | undefined, live: LiveAgent, serving: string | undefined): SubagentFacts | undefined {
  if (row?.kind !== "subagent") return undefined
  const { mark, word } = agentState({ status: openedStatus(row, live) })
  const { durationMs = 0 } = row
  const ran = row.runOutcome !== undefined && !live.interruptible && !row.totalsLoading && durationMs > 0 ? formatElapsed(durationMs) : undefined
  const launched = row.agent?.model === undefined ? undefined : modelSeatLabel({ model: row.agent.model, effort: row.agent.effort })
  return { mark, parts: ["Subagent", row.agent?.persona, live.waitingOn ?? word, ran, serving ?? launched].filter((part) => part !== undefined) }
}

/** The agent's state from its own session. What it does now comes first, because a resumed agent keeps the outcome of its earlier run. */
function openedStatus(row: OpenedChild, live: LiveAgent): BackgroundWorkStatus {
  if (live.waitingOn !== undefined) return "waiting_on_parent"
  if (live.interruptible) return "running"
  return row.runOutcome ?? (sessionControls(row).resume ? "interrupted" : "running")
}
