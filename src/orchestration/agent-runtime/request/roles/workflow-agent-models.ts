import { type BriefDefaultFields, briefDefaultRoleId, briefPersonaRoleId, briefRoleId } from "../../../../protocol/auth/brief-role-id.js"
import type { AgentDefinition } from "../../../../infra/definitions/agent-definition.js"
import type { ResolvedAgent } from "../../../../workflows/definitions/agent-resolution.js"
import { agentRecords, type AgentRecordKeys, type WorkflowDefinition } from "../../../../workflows/schema/workflow-schema.js"
import type { ProviderConnectionCapture } from "../model-runtime-capture.js"
import type { RoleSettings } from "../../../session/metadata/schemas.js"
import type { ModelPair, WorkflowAgentModels } from "../../tools/definitions/workflow-launch.js"
import { resolveSessionRoles } from "./session-roles.js"
import { captureRoleCatalog } from "../../../config/models/role-resolution.js"
import { personaRoleChain, resolveWorkflowAgentRole } from "../../../config/models/role-selection.js"

interface BindWorkflowAgentModelsInput {
  readonly workflow: WorkflowDefinition
  readonly resolvedAgents: ReadonlyMap<string, ResolvedAgent>
  readonly userDataRoot: string
  readonly capture: ProviderConnectionCapture
  readonly personas: ReadonlyMap<string, AgentDefinition>
}

function defaultFields(keys: Pick<AgentRecordKeys, "model" | "effort">): BriefDefaultFields | undefined {
  if (keys.model !== undefined) return keys.effort === undefined ? "model" : "both"
  return keys.effort === undefined ? undefined : "effort"
}

/** Retains only file-authored fields. Unreachable choices never refuse launch.
 * The preview uses current availability; every later request resolves the stored intent again. */
export async function bindWorkflowAgentModels(input: BindWorkflowAgentModelsInput): Promise<{ readonly roles: RoleSettings; readonly models: WorkflowAgentModels }> {
  const ordered = [...input.resolvedAgents.values()].sort((left, right) => left.definitionId.localeCompare(right.definitionId))
  const records = agentRecords(input.workflow)
  const roles: { [roleId: string]: RoleSettings[string] } = {}
  const roleIds = new Set<string>()
  const agentPersonas = new Map<string, { readonly roles: readonly string[] }>()
  for (const agent of ordered) {
    roleIds.add(briefRoleId(agent.briefId))
    const persona = agent.persona === undefined ? undefined : input.personas.get(agent.persona)
    if (persona?.kind === "persona") {
      agentPersonas.set(agent.definitionId, { roles: personaRoleChain(persona.role) })
      roleIds.add(persona.role)
      roleIds.add(briefPersonaRoleId(agent.briefId, persona.role))
    }
    const keys = records.get(agent.definitionId)?.keys ?? {}
    const fields = defaultFields(keys)
    if (fields !== undefined) roles[briefDefaultRoleId(agent.briefId, agent.definitionId, fields)] = {
      ...(keys.model === undefined ? {} : { model: keys.model }),
      ...(keys.effort === undefined ? {} : { effort: keys.effort }),
    }
  }
  const resolved = await resolveSessionRoles({ defaults: roles, overrides: {} }, input.capture, input.userDataRoot, roleIds, undefined, agentPersonas)
  const { plans } = captureRoleCatalog({
    selection: input.capture.providers.selection, connection: input.capture.connection, eligibility: input.capture.eligibility, allowTrainingRoutes: input.capture.runtimeConfig.allowTrainingRoutes,
  }, input.userDataRoot)
  const groups = new Map<string, ModelPair & { definitionIds: string[] }>()
  const unavailable: NonNullable<WorkflowAgentModels["unavailable"]>[number][] = []
  const withoutImageInput: string[] = []
  const personas = new Map<string, string[]>()
  for (const agent of ordered) {
    const persona = agent.persona === undefined ? undefined : input.personas.get(agent.persona)
    const selected = resolveWorkflowAgentRole(agent, resolved, persona?.kind === "persona" ? persona.role : undefined)
    if (selected) {
      const key = JSON.stringify([selected.model, selected.effort])
      const group: ModelPair & { definitionIds: string[] } = groups.get(key) ?? { model: selected.model, effort: selected.effort, definitionIds: [] }
      group.definitionIds.push(agent.definitionId)
      groups.set(key, group)
      const metadata = plans.get(selected.model)?.candidateAttributions[0]?.resolvedModelMetadata
      if (metadata && !metadata.modalities.input.includes("image")) withoutImageInput.push(agent.definitionId)
    } else {
      unavailable.push({ definitionId: agent.definitionId, reason: input.capture.eligibility?.accessPending(input.capture.runtimeConfig.allowTrainingRoutes) ? "access-pending" : "no-selection" })
    }
    if (agent.persona !== undefined) personas.set(agent.persona, [...personas.get(agent.persona) ?? [], agent.definitionId])
  }
  return {
    roles,
    models: {
      pairs: [...groups.values()], personas: [...personas].map(([persona, agentIds]) => ({ persona, agentIds })),
      ...(unavailable.length === 0 ? {} : { unavailable }),
      ...(withoutImageInput.length === 0 ? {} : { withoutImageInput }),
    },
  }
}
