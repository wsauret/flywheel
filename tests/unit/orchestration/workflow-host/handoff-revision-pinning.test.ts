import { describe, expect, it } from "bun:test";
import { handoffToolSchemaFromOutput } from "../../../../src/orchestration/agent-runtime/tools/sessions/handoff-tool-schema.js";
import { assembleAgentPrompt } from "../../../../src/workflows/context-bundle/prompt-assembly.js";
import type { AttemptRow } from "../../../../src/workflows/view/types.js";
import { testResolvedAgent, testSkill, testSkillRevision } from "../../../helpers/skill-fixtures.js";

const skill = testSkill("pinned-worker", { body: "Perform pinned work." });
const skills = testSkillRevision([skill]);
const step: AttemptRow = {
  id: "step",
  definitionId: "work",
  briefId: skill.id,
  workflowDefinitionId: "workflow",
  name: "Work",
  status: "pending",
  writes: [],
  resumeRevertCount: 0,
};

describe("workflow output contracts", () => {
  it("describes and accepts the same required field in the prompt and the handoff tool", async () => {
    const agent = testResolvedAgent("work", skill, {
      output: { fields: { finding: { type: "string", description: "State the finding." } } },
    });
    const tool = handoffToolSchemaFromOutput(agent.output);

    const prompt = assembleAgentPrompt({
      capabilities: () => true,
      attempt: step,
      agent,
      contextBundle: "",
      skills,
    });

    expect(prompt.task).toContain("State the finding.");
    expect(tool.input.properties).toHaveProperty("finding");
    const context = { executionCwd: "/scratch/work" };
    const payload = { summary: "done", finding: "proof" };
    expect(await tool.accept?.(payload, context)).toEqual({ ok: true, payload, repairs: [], notes: [] });
    expect(await tool.accept?.({ summary: "done" }, context)).toMatchObject({ ok: false, problems: [expect.objectContaining({ path: "finding" })] });
  });
});
