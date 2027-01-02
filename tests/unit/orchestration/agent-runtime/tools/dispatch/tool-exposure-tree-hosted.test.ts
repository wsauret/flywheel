import { describe, expect, it } from "bun:test";
import type { HandoffToolSchema } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/handoff-tool-schema.js";
import type { ConversationCheckpointOwner } from "../../../../../../src/orchestration/session/conversation-records/conversation-checkpoint.js";
import type { RuntimeTool } from "../../../../../../src/orchestration/agent-runtime/tools/types.js";
import { testSkill } from "../../../../../helpers/skill-fixtures.js";
import { composeModuleRuntimes } from "../../../../../../src/infra/definitions/modules/module-runtime.js";
import { callerToolGrant, planToolExposure } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js";
import { testKernelToolDeps } from "../../../../../helpers/request-tool-surface.js";
import { makeContext } from "../_fixtures.js";
import { ALL_CAPABILITIES, askUserController, plan, skillRevision, subagentsRuntime, userDataRoot } from "./_planner-fixtures.js";

/** A definition override service with something to review. A resolution
 *  would fail, which no exposure test performs. */
function definitionOverridesService() {
  return {
    available: () => true,
    subscribe: () => () => {},
    list: async () => ({ overrides: [], diagnostics: [] }),
    diff: async () => { throw new Error("unused in this test"); },
    prepare: async () => { throw new Error("unused in this test"); },
    apply: async () => {},
    refresh: async () => {},
    proposal: () => undefined,
    finalizeSkillPublication: async () => {},
  };
}

describe("tool exposure of a tree-hosted agent", () => {
  it("advertises a tree-hosted agent's surface-less tools with a surfaced agent's bytes and refuses their calls", async () => {
    const unused = async (): Promise<never> => { throw new Error("Unused checkpoint write"); };
    const checkpoint: ConversationCheckpointOwner = { read: async () => undefined, save: unused, replace: unused, decide: unused };
    const schema: HandoffToolSchema = { input: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] } };
    const advertised = (tool: RuntimeTool | undefined) => tool && JSON.stringify({
      name: tool.name, description: tool.description, inputSchema: tool.inputSchema, promptGuidelines: tool.promptGuidelines,
    });
    const surfaced = await plan({ checkpoint, handoff: { schema } });
    const hosted = await plan({ treeHosted: true });
    const chat = await plan();
    const names = ["checkpoint_read", "checkpoint_save", "checkpoint_replace", "checkpoint_decide", "handoff"];
    for (const name of names) {
      expect(advertised(hosted.tools.get(name)), name).toBe(advertised(surfaced.tools.get(name)));
      expect(surfaced.usable.has(name), name).toBe(true);
      expect(hosted.usable.has(name), name).toBe(false);
      expect(chat.tools.has(name), name).toBe(false);
    }
    expect(await hosted.tools.get("checkpoint_read")?.execute({}, makeContext())).toEqual({
      content: "The checkpoint_read tool is unavailable to this agent now: no owning conversation checkpoint available. Do not call checkpoint_read again.",
      outcome: "error",
    });
    expect(hosted.omitted.map(({ name }) => name)).not.toContain("handoff");
    expect(chat.omitted).toContainEqual({ name: "checkpoint_read", reason: "no owning conversation checkpoint available" });
    expect(chat.omitted).toContainEqual({ name: "handoff", reason: "no handoff capture configured" });
  });

  it("advertises a tree-hosted agent's surface-less module tools with a surfaced agent's bytes and refuses their calls", async () => {
    const advertised = (tool: RuntimeTool | undefined, withGuidelines = true) => tool && JSON.stringify({
      name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
      ...(withGuidelines ? { promptGuidelines: tool.promptGuidelines } : {}),
    });
    const webSearch = { available: () => true, run: async () => { throw new Error("unused in this test"); } };
    const overrides = definitionOverridesService();
    // Both agents are below the root, whose tools take the same form (ARCH-CONTEXT-038).
    const surfaced = await plan(
      { capabilities: ALL_CAPABILITIES, treeHosted: true, skills: skillRevision([testSkill("demo")]) },
      [["web", () => webSearch], ["subagents", subagentsRuntime()], ["definition-overrides", overrides]],
    );
    const asking = await plan({ capabilities: ALL_CAPABILITIES, askUser: askUserController() }, [["definition-overrides", overrides]]);
    const hosted = await plan({ capabilities: ALL_CAPABILITIES, treeHosted: true }, [["definition-overrides", { ...overrides, available: () => false }]]);
    const chat = await plan({ capabilities: ALL_CAPABILITIES }, [["definition-overrides", { ...overrides, available: () => false }]]);

    const reasons = {
      web: "no web search provider available (connect ChatGPT or Exa in /auth)",
      subagent: "no subagent registry available",
      definition_overrides: "no definition override projection available",
      skill: "no skill registry available",
    };
    for (const name of ["web", "subagent", "definition_overrides"]) expect(advertised(hosted.tools.get(name)), name).toBe(advertised(surfaced.tools.get(name)));
    // Whether the agent can ask the person never changes the override tool's bytes.
    expect(advertised(asking.tools.get("definition_overrides"))).toBe(advertised(surfaced.tools.get("definition_overrides")));
    // The catalog guidelines render the skill revision, which the system prompt carries.
    expect(advertised(hosted.tools.get("skill"), false)).toBe(advertised(surfaced.tools.get("skill"), false));
    const context = makeContext();
    for (const [name, reason] of Object.entries(reasons)) {
      expect(hosted.usable.has(name), name).toBe(false);
      expect(await hosted.tools.get(name)?.execute({}, context), name).toEqual({
        content: `The ${name} tool is unavailable to this agent now: ${reason}. Do not call ${name} again.`,
        outcome: "error",
      });
      expect(chat.tools.has(name), name).toBe(false);
      expect(chat.omitted, name).toContainEqual({ name, reason });
    }
  });

  it("reports the tools that an agent holds without their surface, and none that it was not granted", async () => {
    const granted = (tools: readonly string[], treeHosted: boolean) => plan({ capabilities: ALL_CAPABILITIES, treeHosted }, [], { granted: callerToolGrant(tools) });
    const refusal = async (tools: readonly string[]) => (await (await granted(tools, true)).tools.get("web")?.execute({}, makeContext()))?.content;

    // The root omits the tool and a hosted agent advertises it. A clone of either inherits the same cause.
    expect((await plan({ capabilities: ALL_CAPABILITIES })).unavailable.has("web")).toBe(true);
    expect((await granted(["read", "web"], true)).unavailable.has("web")).toBe(true);
    expect((await granted(["read"], true)).unavailable.has("web")).toBe(false);
    expect(await refusal(["read", "web"])).toContain("no web search provider available");
    expect(await refusal(["read"])).toContain("The web tool is not granted to this agent.");
  });

  // ARCH-CONTEXT-049: no agent below the root can ask the person or recall recorded history (PI-AGENT-145), so no
  // tree-hosted agent advertises ask_user or recall.
  it("leaves ask_user and recall, which only a root chat may call, out of a tree-hosted agent's tools", async () => {
    const root = await plan({ capabilities: ALL_CAPABILITIES, askUser: askUserController(), recall: async () => { throw new Error("unused in this test"); } });
    const hosted = await plan({ capabilities: ALL_CAPABILITIES, treeHosted: true });

    for (const [name, reason] of [["ask_user", "no ask-user controller available"], ["recall", "no conversation history available"]] as const) {
      expect(root.usable.has(name), name).toBe(true);
      expect(hosted.tools.has(name), name).toBe(false);
      expect(hosted.omitted, name).toContainEqual({ name, reason });
    }
  });

  it("advertises bash to a tree-hosted agent without a shell runtime with a runner's bytes and refuses its calls", async () => {
    const advertised = (tool: RuntimeTool | undefined) => tool && JSON.stringify({
      name: tool.name, description: tool.description, inputSchema: tool.inputSchema, promptGuidelines: tool.promptGuidelines,
    });
    // `plan` gives its kernel a shell runtime and a hold, as a runner's kernel has; a side call's kernel has neither.
    const shellless = (treeHosted: boolean) => planToolExposure({ kernel: testKernelToolDeps({ userDataRoot, treeHosted }), modules: composeModuleRuntimes([]) });
    const runner = await plan({ treeHosted: true });
    const hosted = await shellless(true);
    const chat = await shellless(false);
    const reason = "no session shell runtime available";

    expect(advertised(hosted.tools.get("bash"))).toBe(advertised(runner.tools.get("bash")));
    expect(runner.usable.has("bash")).toBe(true);
    expect(hosted.usable.has("bash")).toBe(false);
    expect(await hosted.tools.get("bash")?.execute({ command: "true" }, makeContext())).toEqual({
      content: `The bash tool is unavailable to this agent now: ${reason}. Do not call bash again.`,
      outcome: "error",
    });
    expect(chat.tools.has("bash")).toBe(false);
    expect(chat.omitted).toContainEqual({ name: "bash", reason });
  });

  it("settles a tree-hosted agent's refinements against the tools it can call, not the ones it only advertises", async () => {
    let preparations = 0;
    const overrides = { ...definitionOverridesService(), prepare: async () => { preparations += 1; throw new Error("must not prepare"); } };
    const hosted = await plan({ capabilities: ALL_CAPABILITIES, treeHosted: true }, [["definition-overrides", overrides]]);

    expect(hosted.tools.has("message_session")).toBe(true);
    const refused = await hosted.tools.get("definition_overrides")?.execute({ action: "keep-mine", path: "/project/demo.md" }, makeContext());
    expect(refused?.outcome).toBe("error");
    expect(refused?.content).toContain("Resolving an override requires the Ask User capability");
    expect(refused?.content).toContain("no parent can answer during this run");
    expect(preparations).toBe(0);
  });
});
