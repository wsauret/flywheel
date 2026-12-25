import { afterEach, describe, expect, it } from "bun:test";
import { buildCustomProviderSlice, customProviderById, customProviderIds, customProviderModelUnavailableReason, customProviderDeclaring, publishCustomProviderSlice, subscribeCustomProviderRetirement } from "../../../../../src/infra/providers/llm/custom-provider-registry.js";
import { installCustomProviders } from "../../../../helpers/custom-providers.js";
import { detectModelFamily } from "../../../../../src/infra/providers/llm/models/model-family.js";

// The registry is the process projection of [custom_providers] config. These
// tests cover its replace semantics and how family detection and the
// custom-only rejection consult it.

const LOCAL_LLAMA = {
  id: "local_llama",
  displayName: "Local Llama",
  section: "custom_providers" as const,
  baseUrl: "http://localhost:8080/v1",
  modelIds: new Set(["llama-3.3-70b", "gpt-4o"]),
  catalogId: undefined,
  api: "chat-completions" as const,
  sharedFacts: { contextLimit: 128_000 },
  modelFacts: new Map(),
};

afterEach(() => {
  installCustomProviders([]);
});

describe("custom provider registry", () => {
  it("rejects duplicate provider ids", () => {
    expect(() => installCustomProviders([LOCAL_LLAMA, LOCAL_LLAMA])).toThrow("Duplicate custom provider id: local_llama");
  });

  it("retires the previous generation only when a changed definition is published", () => {
    installCustomProviders([]);
    const retired: number[] = [];
    const unsubscribe = subscribeCustomProviderRetirement((generation) => retired.push(generation));
    try {
      const candidate = buildCustomProviderSlice([LOCAL_LLAMA]);
      expect(customProviderIds()).toEqual([]);
      expect(retired).toEqual([]);
      publishCustomProviderSlice(candidate);
      const installed = customProviderById("local_llama");
      expect(customProviderIds()).toEqual(["local_llama"]);
      expect(retired).toHaveLength(1);

      publishCustomProviderSlice(buildCustomProviderSlice([{ ...LOCAL_LLAMA, modelIds: new Set(LOCAL_LLAMA.modelIds) }]));
      expect(customProviderById("local_llama")).toBe(installed);
      expect(retired).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });

  it("uses declared membership for availability and as a fallback for unknown model families", () => {
    installCustomProviders([LOCAL_LLAMA]);
    expect(customProviderDeclaring("llama-3.3-70b")?.id).toBe("local_llama");
    expect(customProviderDeclaring("claude-opus-4")).toBeUndefined();
    expect(customProviderModelUnavailableReason("local_llama", "llama-3.3-70b")).toBeUndefined();
    expect(customProviderModelUnavailableReason("local_llama", "claude-opus-4")).toContain("[custom_providers.local_llama]");
    expect(detectModelFamily("llama-3.3-70b")).toBe("chat-completions");
    expect(detectModelFamily("mystery-model")).toBeNull();
    expect(detectModelFamily("gpt-4o")).toBe("openai");
  });
});
