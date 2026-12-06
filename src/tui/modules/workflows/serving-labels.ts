import { createEffect, createMemo, createSignal, untrack, type Accessor } from "solid-js"
import type { WorkflowOutline } from "../../../protocol/client/work/workflow/workflow-outline.js"
import { createWorkflowModelSettingsCache, type WorkflowModelSettingsCache, type WorkflowModelSettingsRun } from "../../../protocol/client/work/workflow/workflow-model-settings.js"
import type { RuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import { sessionServingLabel, type RoleAssignmentView } from "../../../protocol/auth/role-protocol-types.js"

/** The role readings that a workflow card reads its agents' models from. */
export interface WorkflowRoleReadings {
  readonly roleView: (sessionId: string) => RoleAssignmentView | undefined
  readonly ensureRoleViews: (sessionIds: readonly string[]) => void
}

/** The terminal's one cache of run model settings, which its reads track. */
export function createReactiveWorkflowModelSettings(client: Pick<RuntimeClient, "query">): WorkflowModelSettingsCache {
  const [version, setVersion] = createSignal(0)
  // The read can start inside a memo, so it changes the signal only once it lands.
  return createWorkflowModelSettingsCache(client, { track: () => { version() }, changed: () => setVersion((current) => current + 1) })
}

/** The model and effort of each agent of a workflow, by agent node id: the
 *  serving reading of the agent's current session, which updates the moment
 *  the runtime publishes a change, or, for an agent whose line `configures`
 *  because it has not started, the pair its record resolves to in the run's
 *  settings, which `pending.run` holds the detail of. The role cache reads
 *  only sessions that it has not read yet, so a change to the outline costs
 *  no durable read. */
export function createWorkflowServingLabels(outline: Accessor<WorkflowOutline | undefined>, roles: WorkflowRoleReadings, pending?: { readonly run: Accessor<WorkflowModelSettingsRun | null | undefined>; readonly settings: WorkflowModelSettingsCache }): (agentNodeId: string, configures: boolean) => string | undefined {
  const agents = createMemo(() => new Map(outline()?.phases.flatMap((phase) => phase.agents.map((agent) => [agent.agentNodeId, agent] as const))))
  const sessions = createMemo(() => [...agents().values()].flatMap(({ sessionId }) => sessionId === undefined ? [] : [sessionId]))
  createEffect(() => {
    const ids = sessions()
    untrack(() => roles.ensureRoleViews(ids))
  })
  function modelLabel(agentNodeId: string, configures: boolean): string | undefined {
    const agent = agents().get(agentNodeId)
    if (agent?.sessionId !== undefined) return sessionServingLabel(roles.roleView(agent.sessionId))
    return configures ? pending?.settings.pendingLabel(pending.run(), agent?.definitionId) : undefined
  }
  return modelLabel
}
