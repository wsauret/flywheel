import type { AgentDefinition } from "../../infra/definitions/agent-definition.js"
import { personaIdentitySha256, type DefinitionIdentity } from "./definition-identity.js"

/** 2026-12-19: the description of the bundled reviewer-uat persona took the trigger that the `code-review` skill
 *  states, in place of one that the skill contradicts. */
const UAT_REVIEW_TRIGGER = {
  persona: "reviewer-uat",
  current: "Use it when an acceptance requirement needs direct observation or a user-facing behavior stays unproven, not for a changed surface alone.",
  retired: "Use it when the change touches an exercisable surface (CLI, UI, HTTP, file output), not for internal refactors.",
}

/** The recorded identity with the reviewer-uat hash that the earlier trigger produced replaced by the current hash.
 *  The recorded hash qualifies only when it equals the current bundled persona with exactly that sentence restored, so
 *  any other change still reports as drift. Returns the same identity when no hash changes.
 *  Compatibility: last written by v0.1.7. */
export function withUatReviewTrigger(identity: DefinitionIdentity, personas: ReadonlyMap<string, AgentDefinition>): DefinitionIdentity {
  const { persona: name, current, retired } = UAT_REVIEW_TRIGGER
  const persona = personas.get(name)
  if (persona?.kind !== "persona" || persona.bundled !== true || !persona.description.includes(current)) return identity
  const before = personaIdentitySha256({ ...persona, description: persona.description.replace(current, retired) })
  const recorded = identity.personas.find(({ personaName, sha256 }) => personaName === name && sha256 === before)
  if (recorded === undefined) return identity
  return { ...identity, personas: identity.personas.map((entry) => entry === recorded ? { ...entry, sha256: personaIdentitySha256(persona) } : entry) }
}
