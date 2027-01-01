import { describe, expect, test } from "bun:test";
import { composeFirstPartyModules } from "../../../src/orchestration/module-contract/module-composition.js";

import { accessProviderRegistry } from "../../../src/orchestration/config/models/access-provider-registry.js";


describe("subscription usage provider contributions", () => {
  test("the enabled provider registry exposes every proven provider-owned reader", () => {
    const registry = accessProviderRegistry(composeFirstPartyModules());

    expect([...registry.usageReaders.keys()].toSorted()).toEqual(["chatgpt", "claude_agent_sdk", "deepseek", "fireworks_nexus", "github_copilot", "omp_pass", "opencode_go", "supergrok"]);
    expect([...registry.resetConsumers.keys()]).toEqual(["chatgpt"]);
    expect(registry.resetConsumers.has("supergrok")).toBe(false);
  });

  test("disabled provider modules contribute no usage reader", () => {
    const registry = accessProviderRegistry(composeFirstPartyModules(undefined, ["provider-github-copilot"]));

    expect(registry.usageReaders.has("github_copilot")).toBe(false);
  });

});
