import { afterEach, describe, expect, it } from "bun:test";

import * as os from "node:os";
import * as path from "node:path";
import { rmSync } from "node:fs";

import { createSubagentDispatch } from "../../../../../src/orchestration/modules/subagents/execution/tool.js";
import { Schema } from "effect";
import { RoleSettingsSchema } from "../../../../../src/infra/providers/role-settings.js";
import { DEFAULT_ROLES, type ResolvedRole } from "../../../../../src/orchestration/config/roles.js";
import type { RuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-types.js";
import { buildRegistry, makeContext, makeDeps, settleDispatchedWork, makeMockRunnerFactory, runnerEffort, TEST_RATIONALE } from "./_fixtures.js";

function selectedModelLabels(events: readonly RuntimeEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.type !== "agent.subagent_model.selected") return [];
    const model = event.data["model"];
    return typeof model === "string" ? [model] : [];
  });
}

describe("subagent tool — execute role resolution", () => {
    afterEach(settleDispatchedWork);

    it.each([
      { model: "claude-sonnet-4-6", effort: "medium" },
      { model: "claude-sonnet-4-6" },
    ])("publishes a session-scoped persona setting without provider options: %j", async (setting) => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const deps = makeDeps({
        resolveRoles: async () => new Map([
          ["explorer", {
            roleId: "explorer", model: "claude-sonnet-4-6", effort: "medium",
            setting: { ...setting, defaultEffort: "medium" }, settingScope: "session",
          }],
        ]),
        createRunner: factory,
      });
      const publish = deps.subagentSessions.publish;
      let published = false;
      deps.subagentSessions.publish = async (input) => {
        const roles = Schema.decodeUnknownSync(RoleSettingsSchema, { onExcessProperty: "error" })(input.initialRoles);
        expect(roles).toEqual({ explorer: setting });
        const child = await publish(input);
        published = true;
        return child;
      };

      const result = await createSubagentDispatch(deps).execute(
        { persona: "explorer", rationale: TEST_RATIONALE, prompt: "find stuff" }, makeContext(),
      );

      expect(result.outcome).toBe("ok");
      expect(published).toBe(true);
      expect(calls).toHaveLength(1);
    });

    it("resolves the current global persona role at each dispatch when the brief has no assignment", async () => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const roles = new Map<string, ResolvedRole>([
        ["explorer", { roleId: "explorer", model: "claude-sonnet-4-6", effort: "high", speed: "fast", providerOptions: { anthropic: { thinking_display: "omitted" } } }],
      ]);
      const deps = makeDeps({
        sessionDir,
        briefScope: { briefId: "code-review" },
        resolveRoles: async () => roles,
        createRunner: factory,
      });
      const tool = createSubagentDispatch(deps);

      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find stuff" }, makeContext());
      expect(calls[0]?.options.model).toBe("claude-sonnet-4-6");
      expect(await runnerEffort(calls[0]?.options)).toBe("high");
      expect(calls[0]?.options.speed).toBe("fast");
      expect(calls[0]?.options.providerOptions).toEqual({ anthropic: { thinking_display: "omitted" } });

      roles.set("explorer", { roleId: "explorer", model: "claude-haiku-4-5", effort: "low" });
      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find newer stuff" }, makeContext());

      expect(calls[1]?.options.model).toBe("claude-haiku-4-5");
      expect(await runnerEffort(calls[1]?.options)).toBe("low");
      expect(calls[1]?.options.speed).toBeUndefined();

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("inherits the live parent reviewer assignment", async () => {
      const emitted: RuntimeEvent[] = [];
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const agentRegistry = buildRegistry();
      agentRegistry.set("reviewer-code-data-integrity", {
        kind: "persona",
        name: "reviewer-code-data-integrity",
        description: DEFAULT_ROLES["reviewer-data-integrity"].description,
        role: "reviewer-data-integrity",
        tools: ["read", "search", "list"],
        maxTurns: 50,
        systemPrompt: "Review durable data behavior.",
      });
      const roles = new Map([
        ["reviewer", { roleId: "reviewer", model: "gpt-6.1-sol", effort: "low" }],
      ]);
      const deps = makeDeps({
        agentRegistry,
        sessionDir,
        resolveRoles: async () => roles,
        onRenderEvent: (event) => emitted.push(event),
        createRunner: factory,
      });
      const tool = createSubagentDispatch(deps);

      await tool.execute({ persona: "reviewer-code-data-integrity", rationale: TEST_RATIONALE, prompt: "review it" }, makeContext({ toolUseId: "review-one" }));
      roles.set("reviewer", { roleId: "reviewer", model: "gpt-6-astra", effort: "high" });
      await tool.execute({ persona: "reviewer-code-data-integrity", rationale: TEST_RATIONALE, prompt: "review it again" }, makeContext({ toolUseId: "review-two" }));

      expect(await Promise.all(calls.map(async ({ options }) => [options.model, await runnerEffort(options)]))).toEqual([
        ["gpt-6.1-sol", "low"],
        ["gpt-6-astra", "high"],
      ]);
      expect(selectedModelLabels(emitted)).toEqual([
        "gpt-6.1-sol low",
        "gpt-6-astra high",
      ]);

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("starts request admission when no persona role can currently resolve", async () => {
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const deps = makeDeps({
        sessionDir,
        resolveRoles: async () => new Map(),
        createRunner: factory,
      });
      const tool = createSubagentDispatch(deps);
      const result = await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find stuff" }, makeContext());

      expect(result.outcome).toBe("ok");
      expect(calls.length).toBe(1);
      expect(calls[0]?.options.model).toBeUndefined();
      expect(await calls[0]?.options.requestSelection?.(new Map())).toEqual({ roleId: "explorer" });

      rmSync(sessionDir, { recursive: true, force: true });
    });

    it("uses the brief role over global and runtime roles for the runner and its displayed model", async () => {
      const emitted: RuntimeEvent[] = [];
      const { factory, calls } = makeMockRunnerFactory({ finalText: "done" });
      const sessionDir = path.join(os.tmpdir(), `subagent-test-${Date.now()}`);
      const roles = new Map([
        ["explorer", { roleId: "explorer", model: "claude-haiku-4-5", effort: "low" }],
        ["brief.runtime-plan-review.persona.explorer", { roleId: "brief.runtime-plan-review.persona.explorer", model: "claude-sonnet-4-6", effort: "medium" }],
        ["brief.plan-review.persona.explorer", { roleId: "brief.plan-review.persona.explorer", model: "claude-opus-4-6", effort: "xhigh" }],
      ]);
      const deps = makeDeps({
        sessionDir,
        resolveRoles: async () => roles,
        briefScope: { briefId: "plan-review" },
        onRenderEvent: (event) => emitted.push(event),
        createRunner: factory,
      });
      const tool = createSubagentDispatch(deps);
      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "find stuff", description: "Find" }, makeContext({ toolUseId: "tc_model_emit" }));

      expect(calls[0]?.options.model).toBe("claude-opus-4-6");
      expect(await runnerEffort(calls[0]?.options)).toBe("xhigh");
      expect(selectedModelLabels(emitted)).toEqual(["claude-opus-4-6 xhigh"]);
      expect(deps.backgroundTasks.activeBackgroundCommands()).toEqual([expect.objectContaining({
        description: "Find",
        model: "claude-opus-4-6",
        effort: "xhigh",
      })]);

      rmSync(sessionDir, { recursive: true, force: true });
    });

});
