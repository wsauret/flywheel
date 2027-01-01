import { createEventProjection } from "../../../infra/substrate/projection/event-projection.js"
import type { AsyncEventReadSurface, AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { readWorkflowControls } from "../../../workflows/vm/recovery/recovery-fold.js"
import { workflowRunReader } from "../../module-contract/module-catalog.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import { reduceSessionMetadataEvent } from "./session-metadata-projection.js"
import type { WorkflowMembership } from "../../../infra/definitions/workflow/session-workflow-membership.js"

export interface WorkflowMember {
  readonly sessionId: string
  readonly conversationId: string
  readonly membership: WorkflowMembership
}

interface MembershipIndex {
  /** The workflow of each member, so that a deletion finds its workflow. */
  readonly workflows: Map<string, string>
  /** One workflow's members, in creation order. A membership fact of the
   *  workflow replaces the array, and nothing else does, so its identity
   *  names the membership. */
  readonly members: Map<string, readonly WorkflowMember[]>
}

const NO_MEMBERS: readonly WorkflowMember[] = []

/** The one held fold that every membership read of `reader` replays. Every
 *  build folds the same facts the same, so a new build reuses the saved fold:
 *  change `foldVersion` with any change to this fold or to how
 *  `reduceSessionMetadataEvent` decodes `session.created` or
 *  `session.deleted`. */
export function workflowMembershipProjection(reader: AsyncEventReadSurface) {
  return heldProjection(reader, "workflow-membership", () => createEventProjection(reader, {
    name: "workflow-membership",
    factTypes: ["session.created", "session.deleted"],
    foldVersion: 3,
    initialState: (): MembershipIndex => ({ workflows: new Map(), members: new Map() }),
    draft: (state) => ({ workflows: new Map(state.workflows), members: new Map(state.members) }),
    reduce: (state, event) => {
      const metadata = reduceSessionMetadataEvent({ sessions: {}, deleted: {}, errors: {} }, event)
      if (metadata.deleted[event.sessionId] || metadata.errors[event.sessionId]) remove(state, event.sessionId)
      const session = metadata.sessions[event.sessionId]
      if (session?.kind === "workflow-agent") {
        remove(state, event.sessionId)
        const member = { sessionId: event.sessionId, conversationId: session.conversationId, membership: session.workflowMembership }
        const { workflowId } = member.membership
        state.members.set(workflowId, [...(state.members.get(workflowId) ?? NO_MEMBERS), member])
        state.workflows.set(event.sessionId, workflowId)
      }
      return state
    },
    reduceCorruptRow: (state, corrupt) => remove(state, corrupt.sessionId),
  }))
}

/** Derived reverse membership, indexed by workflow: every card, total, and
 *  start reads one workflow's members after each change, so a read costs the
 *  members of that workflow, never a scan of the project's members.
 *  Tombstoning a session removes it from live lookup without changing its
 *  creation fact. */
export function workflowMembershipReader(reader: AsyncEventReadSurface) {
  const projection = workflowMembershipProjection(reader)
  return {
    /** The workflow's members. The same array answers until a membership fact of the workflow folds. */
    async list(workflowId: string): Promise<readonly WorkflowMember[]> {
      return (await projection.replay()).members.get(workflowId) ?? NO_MEMBERS
    },
    /** The member whose session holds the conversation. A reopened agent
     *  continues in the conversation of its failed attempt, so one member
     *  can serve several attempts of one agent. */
    async conversation(workflowId: string, conversationId: string): Promise<WorkflowMember | null> {
      const members = (await projection.replay()).members.get(workflowId) ?? NO_MEMBERS
      return members.find((member) => member.conversationId === conversationId) ?? null
    },
    /** The first member of the attempt, in creation order. */
    async attempt(workflowId: string, attemptId: string): Promise<WorkflowMember | null> {
      const members = (await projection.replay()).members.get(workflowId) ?? NO_MEMBERS
      return members.find(({ membership }) => membership.attemptId === attemptId) ?? null
    },
  }
}

/** Lists the launching chat's completed agents, or checks just one session for a new assignment.
 *  A reopen keeps the conversation but changes the attempt, so join on the conversation, not the original attempt. */
export async function completedWorkflowAgents(reader: AsyncEventStateReadSurface, parentSessionId: string, sessionId?: string) {
  const owned = await workflowRunReader(reader).listForParent(parentSessionId)
  if (!owned.length) return []
  const index = await workflowMembershipProjection(reader).replay()
  const runs = sessionId === undefined ? owned : owned.filter(({ workflowId }) => index.workflows.get(sessionId) === workflowId)
  const controls = await readWorkflowControls(reader, runs.map(({ workflowId }) => workflowId))
  return runs.flatMap(({ workflowId, run }) => {
    const control = controls.get(workflowId)?.control
    if (!control) return []
    const attempts = new Map(control.attempts.map((attempt) => [attempt.conversationId, attempt]))
    return (index.members.get(workflowId) ?? NO_MEMBERS).flatMap((member) => {
      if (sessionId !== undefined && member.sessionId !== sessionId) return []
      const attempt = attempts.get(member.conversationId)
      return attempt?.state._tag === "completed"
        ? [{ sessionId: member.sessionId, conversationId: member.conversationId, workflowId, attemptId: attempt.id, name: `${run.label}: ${attempt.logicalNodeId}` }]
        : []
    })
  })
}

function remove(state: MembershipIndex, sessionId: string): MembershipIndex {
  const workflowId = state.workflows.get(sessionId)
  if (workflowId === undefined) return state
  state.workflows.delete(sessionId)
  state.members.set(workflowId, (state.members.get(workflowId) ?? NO_MEMBERS).filter((member) => member.sessionId !== sessionId))
  return state
}
