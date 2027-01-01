import { describe, expect, test } from "bun:test";

import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js";
import { FUNCTION_TOOL_PRESENTATION, type LLMClient, type ProviderStreamEvent } from "../../../../../src/orchestration/agent-runtime/llm/types.js";
import { asModelClient, ownHistoryTarget } from "../_model-client.js";
import { createRequestToolSurface } from "../../../../../src/orchestration/agent-runtime/request/request-tool-surface.js";
import { testCapabilityModules, testKernelToolDeps, testRuntimeConfigCapture } from "../../../../helpers/request-tool-surface.js";
import { DEFAULT_MODEL_INTERACTION_PROFILE } from "../../../../../src/orchestration/agent-runtime/request/prompt/model-interaction-profile.js";
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { withSessionNotes } from "./_loop-fixtures.js";
import type { RuntimeTool } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { projectFolders } from "../../../../helpers/directories.js";

describe("agent loop live model reassignment", () => {
  test.each([false, true])("uses the next request's model and effort without ending the loop (smaller window: %s)", async (smaller) => {
    const { tools: checkpointTools, checkpoint } = withSessionNotes();
    const enabled = smaller ? checkpointTools : new Map<string, RuntimeTool>();
    const registrations = new Map([...enabled.keys()].map((name) => [name, name]));
    let resets = 0;
    const requests: Array<{ model: string; effort: unknown }> = [];
    let selection = { model: "old-model", effort: "low" };
    const client: LLMClient = { historyTarget: ownHistoryTarget,
      accessProvider: "anthropic_api",
      modelFamily: "anthropic",
      model: "old-model",
      contextLimit: 100_000,
      outputLimit: 8_000,
      supportsReasoning: true,
      toolPresentation: FUNCTION_TOOL_PRESENTATION,
      async *streamWithTools(options): AsyncGenerator<ProviderStreamEvent> {
        requests.push({ model: this.model, effort: options.reasoningEffort });
        if (requests.length === 1) {
          selection = { model: "new-model", effort: "high" };
          yield { kind: "tool_use", toolCall: { id: "tc_1", name: "missing_tool", input: {} } };
          yield { kind: "done", stopReason: "tool_use" };
        } else {
          yield { kind: "done", stopReason: "end_turn" };
        }
      },
      priceFor() {
        return { status: "unavailable", reason: "missing-rate-card" };
      },
    };

    const tools = await createRequestToolSurface(
      () => ({
        eligibleTools: enabled, tools: enabled, omitted: [], usable: new Set(enabled.keys()), unavailable: new Set(), turnedOff: [],
        registrationIds: registrations, registrationIdentities: registrations, kernel: testKernelToolDeps(),
      }),
      testCapabilityModules,
      testRuntimeConfigCapture,
      async () => {
        const role = selection;
        const selected = asModelClient({ ...client, model: role.model,
          ...(smaller && role.model === "new-model" ? { accessProvider: "openai_api", modelFamily: "openai", contextLimit: 20_000, totalContextLimit: 20_000 } : {}),
        });
        return {
          mainRoute: { client: selected },
          plannedAttempt: await selected.plannedAttempt(),
          interactionProfile: DEFAULT_MODEL_INTERACTION_PROFILE,
          role,
        };
      },
    );
    const result = await runAgentLoop({
      client: asModelClient(client),
      tools,
      ...(smaller ? { checkpoint } : {}),
      systemPrompt: stableSystemPrompt("test"),
      instruction: "work",
      executionCwd: "/scratch",
      userDataRoot: "/scratch/.test-account", ...projectFolders("/scratch"),
      providerSessionKey: "live-model", promptCacheKey: "live-model", artifactScopeId: "live-model", retrievalSessionId: "live-model",
      onEvent: (event) => { if (event.kind === "compaction_done" && event.success) resets++; },
      persistence: { history: { append: () => {} } },
      seed: smaller ? { kind: "resume", priorMessages: [
        { kind: "user", content: "read files" },
        ...Array.from({ length: 5 }, (_, i) => [
          { kind: "assistant" as const, content: [{ type: "tool_use" as const, name: "read", id: `r${i}`, input: { path: `${i}` } }] },
          { kind: "toolResult" as const, toolUseId: `r${i}`, content: [{ type: "text" as const, text: "word ".repeat(4000) }] },
        ]).flat(),
      ] } : { kind: "fresh" },
    });

    expect(result.kind).toBe("completed");
    expect(resets).toBe(smaller ? 1 : 0);
    expect(requests).toEqual([
      { model: "old-model", effort: "low" },
      { model: "new-model", effort: "high" },
    ]);
  });
});
