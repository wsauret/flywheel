import type { ModuleServices } from "../../../../infra/definitions/modules/module-service.js"
import type { StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { promptSectionsOff } from "../../../../protocol/settings/prompt-sections.js"
import { resolveSkillClosure } from "../../../../workflows/skills/skill-closure.js"
import { readSkillResource } from "../../../../workflows/skills/skill-context.js"
import { SKILL_LIMITS } from "../../../../workflows/skills/skill-schema.js"
import { renderSkillContext } from "../../../../workflows/skills/skill-render.js"
import type { DefinitionAvailabilitySnapshot } from "../../../config/policy/definition-availability.js"
import type { FirstPartyModuleComposition } from "../../../module-contract/module-catalog.js"
import type { ProjectGuidance } from "../../../module-contract/module-project-task.js"
import { skillCatalog } from "../../tools/definitions/skill.js"
import { contributedToolIdentities, treeCapabilityCheck } from "./capability-checks.js"
import { loadAgentInstructions } from "./instructions/project-instructions.js"
import { readModuleMemory } from "./request-system-prompt.js"

/** An executor's current request sources. No session, provider admission or runner is needed to read them. */
export interface ProjectGuidanceSources {
  readonly availability: DefinitionAvailabilitySnapshot
  readonly services: ModuleServices
  readonly disabledPromptSections: readonly string[]
}

/** A task sees evidence from the same sources as a new tree, but receives no tool, persona, service or skill script.
 *  A selected skill includes its dependencies from this exact revision. */
export function projectGuidance(directories: StartupDirectories, modules: FirstPartyModuleComposition, { availability, services, disabledPromptSections }: ProjectGuidanceSources, withhold: (path: string) => boolean): ProjectGuidance {
  const has = treeCapabilityCheck(modules, availability, contributedToolIdentities(modules), promptSectionsOff(disabledPromptSections))
  const revision = availability.skillRevision
  const { catalog, lines } = skillCatalog(revision, has)
  const packages = resolveSkillClosure(catalog.map(({ id }) => id), revision, "Project skills")
  return {
    instructions: loadAgentInstructions({ ...directories, withhold }),
    skills: lines,
    packages: packages.map(({ id, packageIdentity }) => [id, packageIdentity.sha256]),
    namespaces: modules.contributions.flatMap((entry) => entry.domain === "codeTools"
      ? (entry.value.projectNamespaces?.(services) ?? []).map(({ name, description }) => ({ name, description }))
      : []),
    memory: () => readModuleMemory(modules, directories, "project"),
    readSkill(id, path) {
      if (path !== undefined) {
        const skill = packages.find((item) => item.id === id)
        if (!skill || withhold(path)) return undefined
        try {
          // Read the bounded resource whole so the caller can mask secrets before paging.
          return readSkillResource(skill, path, 0, SKILL_LIMITS.packageBytes, has).content
        } catch {
          return undefined
        }
      }
      if (!catalog.some((skill) => skill.id === id)) return undefined
      return resolveSkillClosure([id], revision, "Project skill").map((skill) => renderSkillContext(skill, has)).join("\n\n")
    },
  }
}
