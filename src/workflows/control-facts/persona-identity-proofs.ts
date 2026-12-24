import type { AgentDefinition } from "../../infra/definitions/agent-definition.js"
import {
  DEFINITION_IDENTITY_UAT_AGENT_RUNS_MIGRATION_ID,
  DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID,
  personaIdentitySha256,
  type DefinitionIdentity,
  type DefinitionIdentityMigrationId,
} from "./definition-identity.js"

const EDITED_PERSONA = "reviewer-uat"

/** Each edit of one sentence in the bundled reviewer-uat persona whose earlier hash a paused run can still hold, oldest
 *  first, in the order of the migration chain. */
const PERSONA_EDITS = [
  // 2026-12-19: the description took the trigger that the `code-review` skill states, in place of one that the skill
  // contradicts.
  {
    migrationId: DEFINITION_IDENTITY_UAT_REVIEW_TRIGGER_MIGRATION_ID,
    field: "description",
    current: "Use it when an acceptance requirement needs direct observation or a user-facing behavior stays unproven, not for a changed surface alone.",
    retired: "Use it when the change touches an exercisable surface (CLI, UI, HTTP, file output), not for internal refactors.",
  },
  // 2026-12-24: the live scenario budget stopped naming workflows, which a reader can have turned off.
  {
    migrationId: DEFINITION_IDENTITY_UAT_AGENT_RUNS_MIGRATION_ID,
    field: "systemPrompt",
    current: "Long model responses or agent runs do not justify a blind end-to-end script.",
    retired: "Long model responses or agents of a workflow do not justify a blind end-to-end script.",
  },
] as const satisfies readonly { readonly migrationId: DefinitionIdentityMigrationId; readonly field: "description" | "systemPrompt"; readonly current: string; readonly retired: string }[]

type BundledPersona = Extract<AgentDefinition, { kind: "persona" }>

/** The persona as it read before one edit, or undefined when it does not hold the edited sentence. */
function beforeEdit(persona: BundledPersona, { field, current, retired }: (typeof PERSONA_EDITS)[number]): BundledPersona | undefined {
  return persona[field].includes(current) ? { ...persona, [field]: persona[field].replace(current, retired) } : undefined
}

/** The adoptions, oldest first, that bring the recorded reviewer-uat hash to the hash of the current bundled persona:
 *  one for each edit made after the recorded text. A recorded hash qualifies only when it equals the current persona with
 *  exactly the later edits undone, so any other change still reports as drift. Empty when no edit applies.
 *  Compatibility: last written by v0.1.7. */
export function personaEditAdoptions(
  identity: DefinitionIdentity,
  personas: ReadonlyMap<string, AgentDefinition>,
): readonly { readonly migrationId: DefinitionIdentityMigrationId; readonly adopted: DefinitionIdentity }[] {
  const persona = personas.get(EDITED_PERSONA)
  if (persona?.kind !== "persona" || persona.bundled !== true) return []
  let version: BundledPersona | undefined = persona
  const hashes = [personaIdentitySha256(version)]
  for (const edit of PERSONA_EDITS.toReversed()) {
    version = beforeEdit(version, edit)
    if (version === undefined) return []
    hashes.unshift(personaIdentitySha256(version))
  }
  const recorded = hashes.findIndex((hash) => identity.personas.some(({ personaName, sha256 }) => personaName === EDITED_PERSONA && sha256 === hash))
  if (recorded < 0) return []
  return PERSONA_EDITS.slice(recorded).map(({ migrationId }, index) => {
    const sha256 = hashes[recorded + index + 1]
    if (sha256 === undefined) throw new Error(`No ${EDITED_PERSONA} hash follows migration "${migrationId}"`)
    return { migrationId, adopted: { ...identity, personas: identity.personas.map((entry) => entry.personaName === EDITED_PERSONA ? { ...entry, sha256 } : entry) } }
  })
}
