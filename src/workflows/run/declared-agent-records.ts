import { briefAtRoleId } from "../../protocol/auth/brief-role-id.js"
import { recordedWorkflow } from "../definitions/loader.js"
import type { DefinitionLineageView } from "./definition-provenance-projection.js"
import { agentRecords } from "../schema/workflow-schema.js"

/** One agent record that a run declares: the phase that declares it and the
 *  record seat that every agent of the record reads first (refer to
 *  `activeServingSeat`). */
export interface DeclaredAgentRecord {
  readonly phaseId: string
  readonly section?: string
  readonly definitionId: string
  readonly roleId: string
}

/** Each agent record of a run once, in run order, from the definition that
 *  its launch recorded (ARCH-WORKFLOWS-013). A phase inside a repeat
 *  declares its records once for every round. A run whose recorded
 *  definition no longer runs declares none, because none of its agents can
 *  start again. */
export function declaredAgentRecords(lineage: Pick<DefinitionLineageView, "definitions">, workflowDefinitionId: string): readonly DeclaredAgentRecord[] {
  const recorded = lineage.definitions[`workflow:${workflowDefinitionId}`]
  if (recorded?.kind !== "workflow" || recorded.provenance?.layer !== "session") return []
  let workflow: ReturnType<typeof recordedWorkflow>
  try {
    workflow = recordedWorkflow(recorded.definition, recorded.provenance)
  } catch {
    // A later grammar can refuse a definition that an earlier binary
    // recorded; the run then cannot start an agent again.
    return []
  }
  return [...agentRecords(workflow).values()].flatMap((record) => {
    const agent = lineage.definitions[`agent:${record.definitionId}`]
    if (agent?.kind !== "agent") return []
    const { phase: phaseId, section } = record.phase
    return [{
      phaseId,
      ...(section === undefined ? {} : { section }),
      definitionId: record.definitionId,
      roleId: briefAtRoleId(agent.definition.briefId, record.definitionId),
    }]
  })
}
