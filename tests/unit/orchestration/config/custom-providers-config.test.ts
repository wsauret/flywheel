import { afterEach, describe, expect, it } from "bun:test";
import { publishCustomProvidersFromConfig, type ConfigProviderSections } from "../../../../src/orchestration/config/custom-providers.js";
import { customProviderById, customProviderIds, customProviderModelUnavailableReason, customProviderRejections, customProviderDeclaring } from "../../../../src/infra/providers/llm/custom-provider-registry.js";
import { installCustomProviders } from "../../../helpers/custom-providers.js";
import { staticOfferingMap } from "../../../../src/infra/providers/llm/access/model-listing-rows.js";

// Validation of the [custom_providers] and [local_providers] config sections:
// an invalid entry is warned about and dropped, never fatal, and valid entries
// land in the registry with their declared wire spellings and defaults applied.

afterEach(() => {
  installCustomProviders([]);
});

function install(custom: ConfigProviderSections["custom_providers"], local: ConfigProviderSections["local_providers"] = {}): readonly string[] {
  return publishCustomProvidersFromConfig({ custom_providers: custom, local_providers: local }).warnings;
}

describe("publishCustomProvidersFromConfig", () => {
  it("keeps what each entry states, for all its models and for one, and assumes only Chat Completions", () => {
    const warnings = install({
      local_llama: { base_url: "http://localhost:8080/v1/", models: ["Llama-3.3-70B"] },
      proxy: { base_url: "https://proxy.example/v1", models: ["m1"], display_name: "My Proxy", catalog_id: "groq", context_limit: 32_000 },
      gateway: { base_url: "https://gateway.example/v1", api: "responses", output_limit: 16_000, efforts: ["low", "high"], models: ["plain", { id: "Corp-Alias-4-1", context_limit: 64_000, efforts: [] }] },
    });
    expect(warnings).toEqual([]);
    const entry = customProviderById("local_llama");
    expect(entry?.displayName).toBe("local_llama");
    expect(entry?.baseUrl).toBe("http://localhost:8080/v1");
    expect([...entry?.modelIds ?? []]).toEqual(["Llama-3.3-70B"]);
    expect(customProviderModelUnavailableReason("local_llama", "llama-3.3-70b")).toBeUndefined();
    expect(entry).toMatchObject({ api: "chat-completions", catalogId: undefined, sharedFacts: {}, modelFacts: new Map() });
    expect(customProviderById("proxy")).toMatchObject({ displayName: "My Proxy", catalogId: "groq", sharedFacts: { contextLimit: 32_000 } });
    expect(customProviderById("gateway")).toMatchObject({
      api: "responses", sharedFacts: { outputLimit: 16_000, efforts: ["low", "high"] },
      modelIds: new Set(["plain", "Corp-Alias-4-1"]), modelFacts: new Map([["corp-alias-4.1", { contextLimit: 64_000, efforts: [] }]]),
    });
  });

  it("classifies a mixed-case contributor spelling as the contributor offering of its lowercase model", () => {
    install({ hosted: { base_url: "https://hosted.example/v1", models: ["Vendor/Model-Contributor"] } });
    const entry = customProviderById("hosted");

    expect(customProviderDeclaring("vendor/model")?.id).toBe("hosted");
    expect(customProviderModelUnavailableReason("hosted", "vendor/model")).toBeUndefined();
    expect(staticOfferingMap(entry?.modelIds ?? [], "chat-completions", [])).toEqual(new Map([
      ["vendor/model", [{ wireModelId: "Vendor/Model-Contributor", metadata: null, dataUse: "contributor", transport: "chat-completions" }]],
    ]));
  });

  it("publishes valid siblings and reports each rejected entry without exposing credentials or terminal controls", () => {
    const base_url = "http://localhost:8080/v1";
    const warnings = install({
      "Bad Id": { base_url, models: ["m"] },
      openrouter: { base_url, models: ["m"] },
      bad: { base_url: "ftp://user:secret-token@host/v1", models: ["m"] },
      empty: { base_url, models: [] },
      unsafe: { base_url, models: ["gpt-5\u001b[2J"] },
      valid: { base_url, models: ["m"] },
    });
    expect(customProviderIds()).toEqual(["valid"]);
    expect(warnings).toHaveLength(5);
    expect(warnings).toContainEqual(expect.stringContaining("[custom_providers.Bad Id]: provider ids must be lowercase"));
    expect(warnings).toContainEqual(expect.stringContaining('[custom_providers.openrouter]: "openrouter" is a first-party provider id'));
    expect(warnings).toContainEqual(expect.stringContaining("[custom_providers.bad]: base_url must be an http(s) URL"));
    expect(warnings).toContainEqual(expect.stringContaining("[custom_providers.empty]: it declares no models"));
    expect(warnings).toContainEqual(expect.stringContaining("[custom_providers.unsafe]: model ids must not contain terminal control characters"));
    expect(warnings.join("\n")).not.toContain("secret-token");
    expect(warnings.join("\n")).not.toContain("\u001b");
  });

  it("gives a model claimed by two entries to the first declaration", () => {
    const warnings = install({
      alpha: { base_url: "http://localhost:1/v1", models: ["shared-model"] },
      beta: { base_url: "http://localhost:2/v1", models: ["shared-model", "beta-model"] },
    });
    expect(customProviderById("alpha")?.modelIds?.has("shared-model")).toBe(true);
    expect(customProviderById("beta")?.modelIds?.has("shared-model")).toBe(false);
    expect(customProviderById("beta")?.modelIds?.has("beta-model")).toBe(true);
    expect(warnings.join("\n")).toContain("the first declaration wins");

    // An entry that keeps no model is refused for the claim, not for an empty list.
    install({
      alpha: { base_url: "http://localhost:1/v1", models: ["shared-model"] },
      beta: { base_url: "http://localhost:2/v1", models: ["other-model"] },
      gamma: { base_url: "http://localhost:3/v1", models: ["shared-model", "other-model"] },
      omega: { base_url: "http://localhost:4/v1", models: [] },
    });
    expect(customProviderRejections()).toEqual([
      { id: "gamma", section: "custom_providers", reason: 'other entries already declare all its models: "shared-model" in [custom_providers.alpha], "other-model" in [custom_providers.beta]. Remove each model from one of the entries.' },
      { id: "omega", section: "custom_providers", reason: expect.stringContaining("it declares no models") },
    ]);
  });

  it("accepts omitted models for both keyless and keyed endpoint catalogs", () => {
    const warnings = install({ groq: { base_url: "https://proxy.example/v1" } }, { ollama: { base_url: "http://localhost:11434/v1" } });
    expect(warnings).toEqual([]);
    expect(customProviderById("groq")).toMatchObject({ section: "custom_providers", modelIds: undefined });
    expect(customProviderById("ollama")).toMatchObject({ section: "local_providers", displayName: "ollama", baseUrl: "http://localhost:11434/v1", modelIds: undefined });
    expect(customProviderModelUnavailableReason("ollama", "inkling-2-mini:latest")).toBeUndefined();
  });

  it("drops a local entry whose id a custom entry or a first-party provider already uses", () => {
    const warnings = install({ shared: { base_url: "https://proxy.example/v1", models: ["m"] } }, {
      shared: { base_url: "http://localhost:11434/v1" },
      openrouter: { base_url: "http://localhost:8080/v1" },
    });
    expect(customProviderIds()).toEqual(["shared"]);
    expect(customProviderById("shared")?.section).toBe("custom_providers");
    expect(customProviderRejections()).toEqual([
      { id: "openrouter", section: "local_providers", reason: "\"openrouter\" is a first-party provider id." },
      { id: "shared", section: "local_providers", reason: "\"shared\" is already declared under [custom_providers]. Give each provider its own id." },
    ]);
    expect(warnings.join("\n")).toContain("[local_providers.shared]");
  });
});
