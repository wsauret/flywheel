import { afterEach, describe, expect, it } from "bun:test";

import { createSubagentDispatch } from "../../../../../src/orchestration/modules/subagents/execution/tool.js";
import { createSubagentTool } from "../../../../../src/orchestration/modules/subagents/tool.js";
import { grantOf, makeCapabilityAccess, makeContext, makeDeps, settleDispatchedWork, refusedAdmission, TEST_RATIONALE } from "./_fixtures.js";
import type { AgentOptions } from "../../../../../src/orchestration/agent-runtime/types.js";
import { validateToolInput } from "../../../../../src/orchestration/agent-runtime/tools/input/validate-input.js";
import { fixedAvailability, repoDefinitions } from "../../../../helpers/project-definitions.js";
import { agentCapabilityCheck } from "../../../../../src/orchestration/agent-runtime/request/prompt/capability-checks.js";

describe("subagent tool — execute validation", () => {
    afterEach(settleDispatchedWork);

    it("does not advertise a per-dispatch model tier", () => {
      const tool = createSubagentTool(makeDeps(), () => true, false);
      const schema = tool.inputSchema;
      // Providers require an object root; a bare union is rejected at request time.
      expect(schema.type).toBe("object");
      const properties = typeof schema.properties === "object" && schema.properties !== null ? Object.keys(schema.properties) : [];

      expect(properties).toEqual(expect.arrayContaining(["persona", "prompt"]));
      // The subagent tool only dispatches: `process` resumes a child.
      expect(properties).not.toContain("kind");
      expect(properties).not.toContain("session_id");
      expect(properties).not.toContain("message");
      expect(properties).not.toContain("tier");
      expect(tool.promptGuidelines?.join("\n")).not.toContain("tier");
      expect(tool.description).not.toContain("tier");
      expect(JSON.stringify(schema.properties)).toContain("fork only when the task needs that context");
      expect(JSON.stringify(schema.properties)).not.toContain("works with any agent type");
      // Agent selection and fork rules live in the description and the fork
      // field, not in a guideline that restates them.
      expect(JSON.stringify(schema.properties)).toContain("Put first. One agent type from the Subagents catalog");
      expect(tool.promptGuidelines?.join("\n")).not.toContain("Choosing an agent type");
      expect(JSON.stringify(schema.properties)).not.toContain("FIRST decision");
    });

    it("lets the dispatcher's central validator refuse a dispatch without its rationale and prompt", () => {
      const tool = createSubagentTool(makeDeps(), () => true, false);
      expect(validateToolInput({ persona: "explorer" }, tool.inputSchema)).toEqual([
        "The required parameter `rationale` is missing",
        "The required parameter `prompt` is missing",
      ]);
    });

    it("refuses a retired resume or retry call and names process resume", async () => {
      const tool = createSubagentDispatch(makeDeps());
      for (const kind of ["resume", "retry"]) {
        expect(await tool.execute({ kind, session_id: "child-session" }, makeContext())).toEqual({
          outcome: "error",
          content: "The subagent tool only dispatches. Use process(action='resume') with the child's session_id on an interrupted, partial, or failed child, never on a completed or canceled one.",
        });
      }
    });

    it("refuses a dispatch without a prompt, and names forking only while the general type is offered", async () => {
      const personas = repoDefinitions().personas();
      const refusal = async (off: readonly string[]) => {
        const definitionAvailability = fixedAvailability({ personas }, undefined, off);
        const capabilities = agentCapabilityCheck(new Set(["subagent"]), definitionAvailability, undefined);
        return (await createSubagentDispatch(makeDeps({ agentRegistry: personas, definitionAvailability }))
          .execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "" }, makeContext({ capabilities }))).content;
      };
      expect(await refusal([])).toContain("subagent was called without a 'prompt' string. Unless you fork, the subagent has no access to your conversation; the 'prompt' must be");
      const generalOff = await refusal(["general"]);
      expect(generalOff).toContain("subagent was called without a 'prompt' string. The 'prompt' must be");
      expect(generalOff).not.toContain("fork");
    });

    it("rejects a rationale just below the trimmed minimum", async () => {
      const deps = makeDeps();
      const tool = createSubagentDispatch(deps);
      const ctx = makeContext();

      const result = await tool.execute({ persona: "explorer", rationale: "x".repeat(29) + " ", prompt: "do stuff" }, ctx);
      expect(result.outcome).toBe("error");
      expect(result.content).toContain("'rationale' string (minimum 30 characters)");
    });

  it("rejects forked history for a persona that requires isolated dispatch", async () => {
    const deps = makeDeps();
    const registry = new Map(deps.agentRegistry);
    const explorer = registry.get("explorer");
    if (!explorer || explorer.kind !== "persona") throw new Error("explorer persona fixture missing");
    registry.set("ship", { ...explorer, name: "ship", role: "ship", allowFork: false });
    const tool = createSubagentDispatch({ ...deps, agentRegistry: registry });

    const result = await tool.execute(
      { persona: "ship", rationale: TEST_RATIONALE, prompt: "publish", fork: true },
      makeContext(),
    );

    expect(result.outcome).toBe("error");
    expect(result.content).toContain("subagent failed due to the following issue:");
    expect(result.content).toContain("Subagent 'ship' does not accept forked conversation history. Send a self-contained prompt instead.");
  });

  it("refuses a dispatch the selection disabled, before model resolution or runner construction", async () => {
    let resolvedRoles = false;
    const deps = makeDeps({
      resolveRoles: async () => { resolvedRoles = true; return new Map(); },
      createRunner: () => { throw new Error("runner construction must not be reached"); },
    });
    const capabilityAccess = makeCapabilityAccess({
      admit: () => refusedAdmission("dispatching a subagent is unavailable: subagents is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml"),
    });
    const tool = createSubagentDispatch(deps);

    const result = await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "do stuff" }, makeContext({ capabilityAccess }));

    expect(result.outcome).toBe("error");
    expect(result.content).toContain("subagents is turned off. Turn it on in Settings, or remove it from disabled_modules in flywheel.toml");
    expect(capabilityAccess.requests).toEqual([{ operation: "the subagent tool", required: ["subagents"] }]);
    expect(resolvedRoles).toBe(false);
    expect(deps.backgroundTasks.activeSubagentCount()).toBe(0);
  });

  it("rejects an invalid fork source before child publication or runner construction", async () => {
    let resolvedRoles = false;
    const deps = makeDeps({
      resolveRoles: async () => { resolvedRoles = true; return new Map(); },
      createChildConversation: () => { throw new Error("child conversation must not be created"); },
      createRunner: () => { throw new Error("runner construction must not be reached"); },
    });
    const tool = createSubagentDispatch(deps);

    const result = await tool.execute(
      { persona: "explorer", rationale: TEST_RATIONALE, prompt: "do stuff", fork: true },
      makeContext({ snapshotConversation: async () => { throw new Error("invalid retained history"); } }),
    );

    expect(result).toEqual({
      content: "Fork source could not be captured: invalid retained history",
      outcome: "error",
    });
    expect(resolvedRoles).toBe(false);
    expect(deps.backgroundTasks.activeSubagentCount()).toBe(0);
  });

  it("dispatches a nested subagent after Subagents was disabled under the admitted operation", async () => {
    // The grant authorizes Subagents; nothing is selected any more. The
    // dispatch continues, and admits nothing.
    const capabilityAccess = makeCapabilityAccess({ grant: grantOf([]) });
    const deps = makeDeps({
      createRunner: () => ({ send: () => {}, abort: () => {}, done: Promise.resolve({ servedRequests: 0, durationMs: 0, terminal: { kind: "completed" as const } }) }),
    });
    const tool = createSubagentDispatch(deps);

    const result = await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "do stuff" }, makeContext({ capabilityAccess }));

    expect(result.outcome).toBe("ok");
    expect(capabilityAccess.requests).toEqual([]);
  });

  it("refuses a dispatch with no capability boundary at all, before model resolution or runner construction", async () => {
    let resolvedRoles = false;
    const deps = makeDeps({
      resolveRoles: async () => { resolvedRoles = true; return new Map(); },
      createRunner: () => { throw new Error("runner construction must not be reached"); },
    });
    const tool = createSubagentDispatch(deps);

    const result = await tool.execute(
      { persona: "explorer", rationale: TEST_RATIONALE, prompt: "do stuff" },
      makeContext({ capabilityAccess: undefined }),
    );

    expect(result.outcome).toBe("error");
    expect(result.content).toContain("holds no capability policy");
    expect(resolvedRoles).toBe(false);
    expect(deps.backgroundTasks.activeSubagentCount()).toBe(0);
  });

  it("forwards the root grant to the child runner without admitting the dispatch again", async () => {
    const capabilityAccess = makeCapabilityAccess({ grant: grantOf(["subagents"]) });
    const runners: AgentOptions[] = [];
    const deps = makeDeps({
      createRunner: (options) => {
        runners.push(options);
        return { send: () => {}, abort: () => {}, done: Promise.resolve({ servedRequests: 0, durationMs: 0, terminal: { kind: "completed" as const } }) };
      },
    });
    const tool = createSubagentDispatch(deps);

    const result = await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "do stuff" }, makeContext({ capabilityAccess }));

    expect(result.outcome).toBe("ok");
    expect(capabilityAccess.requests).toEqual([]);
    expect(runners.map((runner) => runner.model)).toEqual(["claude-sonnet-4-6"]);
    const childAccess = runners[0]?.capabilityAccess;
    expect(childAccess?.grant).toEqual(grantOf(["subagents"]));
    expect(childAccess?.available("subagents")).toBe(true);
    // Evidence of the parent's selection is not authority: the child holds only
    // what the grant authorizes.
    expect(childAccess?.available("learning")).toBe(false);
  });
});
