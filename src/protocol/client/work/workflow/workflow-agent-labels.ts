import { sessionServingLabel, type RoleAssignmentView } from "../../../auth/role-protocol-types.js"
import { hold, IDLE, READING, shownOf, type Held, type Reading } from "../../../runtime/reading.js"

/** What can name the model and effort of one agent now. */
interface AgentModelSources {
  /** The session of the agent's current attempt, once it has one. */
  readonly sessionId: string | undefined
  /** The role reading of `sessionId`, or undefined before its first answer. */
  readonly roles: (sessionId: string) => RoleAssignmentView | undefined
  /** The pair that the agent starts with, where a ready undefined means that
   *  it has none. An agent that has started without a session yet reads as
   *  unread, so it keeps its label. An agent that can no longer start has no
   *  label, so `workflowCardLines` asks for none. */
  readonly pending: () => Reading<string | undefined>
}

/** The model labels of one workflow card, in every client. An agent that
 *  starts, or that gets a new attempt, keeps the label that its line showed
 *  until the role reading of its new session answers, so no label blanks and
 *  no shared label of its phase splits (PI-INTERACTION-298). Each card keeps
 *  one for its own lifetime. */
export function createAgentModelLabels(): (agentNodeId: string, sources: AgentModelSources) => string | undefined {
  const labels = new Map<string, Held<string | undefined>>()
  return (agentNodeId, { sessionId, roles, pending }) => {
    const next = hold(labels.get(agentNodeId) ?? IDLE, sessionId ?? "pending", sessionId === undefined ? pending() : served(roles(sessionId)))
    labels.set(agentNodeId, next)
    return shownOf(next)
  }
}

function served(view: RoleAssignmentView | undefined): Reading<string | undefined> {
  return view === undefined ? READING : { kind: "ready", value: sessionServingLabel(view) }
}
