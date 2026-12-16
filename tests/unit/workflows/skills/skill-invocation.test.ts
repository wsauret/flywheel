import { describe, it, expect } from "bun:test";
import { assembleSkillInvocation } from "../../../../src/workflows/skills/skill-invocation.js";
import { renderSkillContext } from "../../../../src/workflows/skills/skill-render.js";
import type { SkillDefinition } from "../../../../src/workflows/skills/skill-schema.js";
import { repoDefinitions } from "../../../helpers/project-definitions.js";
import { testSkill, testSkillRevision } from "../../../helpers/skill-fixtures.js";

const skills = repoDefinitions().skills();
const agents = repoDefinitions().personas();

function installed(id: string): SkillDefinition {
  const skill = skills.skills.get(id);
  if (!skill) throw new Error(`skill package not installed: ${id}`);
  return skill;
}

function invoke(skill: SkillDefinition, args?: string): string {
  return assembleSkillInvocation(skill, args, { skills, agents, capabilities: () => true });
}

describe("assembleSkillInvocation", () => {
  it("renders the canonical context of the package, dependencies first", () => {
    const dependency = testSkill("dependency", { body: "Dependency procedure." });
    const consumer = testSkill("consumer", { body: "Consumer procedure.", dependencies: ["dependency"] });
    const revision = testSkillRevision([dependency, consumer]);

    const prompt = assembleSkillInvocation(consumer, undefined, { skills: revision, agents, capabilities: () => true });

    expect(prompt).toBe(`${renderSkillContext(dependency)}\n\n${renderSkillContext(consumer)}`);
  });

  it("expands the reviewer protocol, including parallel dispatch and stall recovery", () => {
    const prompt = invoke(installed("code-review"));

    expect(prompt).toContain("Reviewer Protocol");
    expect(prompt).toContain("Never union reviewer fixes or count reviewer agreement");
    expect(prompt).toContain("## Remedy arbitration");
    expect(prompt).toContain("Do not union reviewer fixes or count votes");
    expect(prompt).not.toContain("{{ref:");
    expect(prompt).toContain("Default: dispatch every chosen reviewer in parallel");
    expect(prompt).toContain("If the runtime continuation says the previous response stalled");
    expect(prompt).toContain("one remaining reviewer per parent turn");
    expect(prompt).toContain("do not split a healthy dispatch in advance");
  });

  it("names each declared persona only by the name that dispatch accepts", () => {
    const skill = installed("code-review");
    const section = invoke(skill).split("## Available Agents\n\n")[1] ?? "";

    expect(section).toStartWith(`Dispatch these personas where the skill body calls for agent dispatch: ${skill.agents.join(", ")}`);
    const roles = new Set(skill.agents.flatMap((name) => { const agent = agents.get(name); return agent?.kind === "persona" ? [agent.role] : []; }));
    for (const role of roles) {
      if (!skill.agents.includes(role)) expect(section).not.toMatch(new RegExp(`(^|[^\\w-])${role}([^\\w-]|$)`));
    }
  });

  it("renders a package's direct-output contract as its direct result", () => {
    const custom = invoke(testSkill("custom", {
      body: "Do the fixture work.",
      directOutput: "Write the plan to docs/plans/<slug>.md and report the path.",
    }));

    expect(custom).toContain("## Direct Result");
    expect(custom).toContain("Write the plan to docs/plans/<slug>.md and report the path.");
  });

  it("renders a plain skill without a roster or direct result and appends supplied arguments", () => {
    const skill = installed("implementation");
    const withArgs = invoke(skill, "focus on src/auth");
    const withoutArgs = invoke(skill);

    expect(withArgs).toBe(`${withoutArgs}\n\nARGUMENTS: focus on src/auth`);
    expect(withoutArgs).not.toContain("ARGUMENTS:");
    expect(withoutArgs).not.toContain("## Available Agents");
    expect(withoutArgs).not.toContain("## Direct Result");
  });
});
