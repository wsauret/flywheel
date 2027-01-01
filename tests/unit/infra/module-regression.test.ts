import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { composeFirstPartyModules } from "../../../src/orchestration/module-contract/module-composition.js";
import { SHIPPED_MODULES } from "../../../scripts/shipped-modules.js";
import { MODULE_IDS } from "../../../src/protocol/runtime/module-ids.js";
import { createObserverChain } from "../../../src/orchestration/agent-runtime/loop/batch-observers.js";
import { accessProviderRegistry } from "../../../src/orchestration/config/models/access-provider-registry.js";
import { generateCapabilityModuleBaseline } from "./module-baseline-generator.js";

const fixturePath = resolve(import.meta.dir, "../../fixtures/modules/baseline.json");

describe("capability module regression baseline", () => {
  test("matches the committed current-production manifest", async () => {
    // Module commands appear only when the runtime catalog supplies them. The
    // byte comparison also holds every unrelated registration and prompt stable.
    // After an intended change, rewrite the fixture with `bun run fixtures:module-baseline`.
    expect(await generateCapabilityModuleBaseline()).toBe(await readFile(fixturePath, "utf8"));
  });

  test("derives identical default ids from reordered catalogs and recruits every default provider", () => {
    const canonicalOutput = composeFirstPartyModules(SHIPPED_MODULES).enabledModuleIds;
    const reorderedOutput = composeFirstPartyModules(SHIPPED_MODULES.toReversed()).enabledModuleIds;
    // The vocabulary also names the development module, which only the source entry installs.
    expect(canonicalOutput).toEqual(MODULE_IDS.filter((id) => id !== "development"));
    expect(reorderedOutput).toEqual(canonicalOutput);
    const providers = accessProviderRegistry(composeFirstPartyModules()).selection.definitions;
    expect(providers.map(({ id }) => id).sort()).toEqual([
      "anthropic_api", "chatgpt", "claude_agent_sdk", "deepseek", "fireworks_nexus", "github_copilot", "google_antigravity",
      "google_api", "google_vertex", "omp_pass", "openai_api", "opencode_go", "openrouter", "supergrok",
    ]);
  });

  test("characterizes the production workflow observer chain", async () => {
    const context = { getBudgetInfo: async () => ({ remainingCalls: 4, remainingTokens: 9_999 }), getContextUse: async () => ({ promptTokens: 61_000, contextWindow: 200_000, compactionTriggerTokens: 100_000, resets: 0 }), capabilities: () => true };
    const chain = createObserverChain(composeFirstPartyModules().observers.flatMap((declaration) =>
      declaration.seam === "workflow" ? [declaration.observer(context)] : []));
    const budget = expect.stringContaining("Workflow budget running low: 4 attempts and 9999 tokens remain. This agent can finish, but no attempt starts after the budget runs out. Prioritize completing your brief efficiently.");
    const pressure = expect.stringContaining("Your context holds about 61,000 tokens and resets at about 100,000.");
    expect(await chain.onBatchSettled()).toEqual([budget, pressure]);
    expect(await chain.onBatchSettled()).toEqual([]);
    chain.reset();
    expect(await chain.onBatchSettled()).toEqual([budget, pressure]);
  });
});
