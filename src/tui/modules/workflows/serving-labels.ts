import { createMemo, createSignal, type Accessor } from "solid-js"
import type { WorkflowOutline } from "../../../protocol/client/work/workflow/workflow-outline.js"
import { createWorkflowModelSettingsCache, type WorkflowModelSettingsCache, type WorkflowModelSettingsReader, type WorkflowModelSettingsRun } from "../../../protocol/client/work/workflow/workflow-model-settings.js"
import { createAgentModelLabels } from "../../../protocol/client/work/workflow/workflow-agent-labels.js"
import { READING } from "../../../protocol/runtime/reading.js"
import type { RuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import type { RoleAssignmentView } from "../../../protocol/auth/role-protocol-types.js"

/** The role readings that a workflow card reads its agents' models from. The
 *  card preparation starts the reading of each agent's session. */
export interface WorkflowRoleReadings {
  readonly roleView: (sessionId: string) => RoleAssignmentView | undefined
}

/** The terminal's one cache of run model settings, which its reads track. */
export function createReactiveWorkflowModelSettings(client: Pick<RuntimeClient, "query">): WorkflowModelSettingsReader {
  const [version, setVersion] = createSignal(0)
  // The read can start inside a memo, so it changes the signal only once it lands.
  return createWorkflowModelSettingsCache(client, { track: () => { version() }, changed: () => setVersion((current) => current + 1) })
}

/** The model and effort of each agent of a workflow, by agent node id: the
 *  serving reading of the agent's current session, which updates the moment
 *  the runtime publishes a change, or, for an agent whose line `configures`
 *  because it has not started, the pair its record resolves to in the run's
 *  settings, which `pending.run` holds the detail of. */
export function createWorkflowServingLabels(outline: Accessor<WorkflowOutline | undefined>, roles: WorkflowRoleReadings, pending?: { readonly run: Accessor<WorkflowModelSettingsRun | null | undefined>; readonly settings: WorkflowModelSettingsCache }): (agentNodeId: string, configures: boolean) => string | undefined {
  const agents = createMemo(() => new Map(outline()?.phases.flatMap((phase) => phase.agents.map((agent) => [agent.agentNodeId, agent] as const))))
  const labels = createAgentModelLabels()
  function modelLabel(agentNodeId: string, configures: boolean): string | undefined {
    const agent = agents().get(agentNodeId)
    return labels(agentNodeId, {
      sessionId: agent?.sessionId, roles: roles.roleView,
      pending: () => configures && pending ? pending.settings.pendingLabel(pending.run(), agent?.definitionId) : READING,
    })
  }
  return modelLabel
}
