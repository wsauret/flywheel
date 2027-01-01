import { createSkillTool, SKILL_TOOL_DEFINITION } from "../agent-runtime/tools/definitions/skill.js"
import type { ToolDeclaration } from "../module-contract/module-seams.js"
import type { FirstPartyModule } from "../module-contract/module-catalog.js"

const skill = {
  category: "ambient",
  action: "ui_meta",
  cloneInheritance: "inherit",
  learningReviewExecutable: true,
  semanticBundle: null,
  personaBaseline: true,
  personaOrder: 8,
  registryOrder: 12,
  registrations: {
    skill: {
      capabilities: ["skills"],
      create: ({ kernel, modules }) => {
        // The kernel of every agent of an unattended chat's tree already leaves out the methods that a person answers
        // or approves (PI-AGENT-121).
        const revision = kernel.skills
        if (!revision) return { unusable: { tool: SKILL_TOOL_DEFINITION, reason: "no skill registry available" } }
        if (revision.modelInvocable.length === 0) return { unusable: { tool: SKILL_TOOL_DEFINITION, reason: "no model-invocable skills installed" } }
        // A workflow attempt's captured external grant is the narrower
        // authority, so it wins over the session's experiment finalizer.
        const childGrant = kernel.externalSkillChildGrant ?? kernel.moduleSnapshot.contributions
          .filter((contribution) => contribution.domain === "skillChildGrants")
          .toSorted((left, right) => left.value.order - right.value.order)
          .map((contribution) => contribution.value.create({ modules, revision }))
          .find((grant) => grant !== undefined)
        return { tool: createSkillTool({
          revision,
          treeCapabilities: kernel.treeCapabilities,
          availability: kernel.definitionAvailability.live,
          ...(kernel.onSkillLoad ? { onLoad: kernel.onSkillLoad } : {}),
          ...(childGrant ? { childGrant } : {}),
        }) }
      },
    },
  },
} as const satisfies ToolDeclaration<"skills">


export const skillsModule = {
  id: "skills",
  dependencies: [],
  contributions: [
    { domain: "tools", id: "skill", value: { kind: "tool", name: "skill", declaration: skill, associatedPromptRosterIds: ["skills"] } },
    { domain: "promptSections", id: "skill-catalog", value: { name: "Skill list", description: "The installed skills, each with when to use it.", because: "It goes away with the Skills switch in Agents & workflows." } },
    { domain: "promptRosters", id: "skills", value: { definition: "skills", visibility: "model-invocable" } },
    { domain: "definitions", id: "skills", value: { kind: "skill", retainInstalled: true } },
    { domain: "settings", id: "skills", value: { control: "binary", topic: "Agents & workflows", heading: "Memory and skills", shortcutRank: 160, label: "Skills", description: "Let agents use skills, which are saved instructions for one kind of work." } },
    { domain: "health", id: "skills", value: {
      title: "Skill library",
      check: async (host) => {
        // Loaded on use: the check builds a definition registry, which is
        // startup weight the catalog's import closure must not carry.
        const { summariseSkillHealth } = await import("./skills/health.js")
        return summariseSkillHealth(host.directories)
      },
    } },
  ],
} as const satisfies FirstPartyModule
