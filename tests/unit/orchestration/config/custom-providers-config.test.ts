import { afterEach, describe, expect, it } from "bun:test";
import { publishCustomProvidersFromConfig, type ConfigProviderSections } from "../../../../src/orchestration/config/custom-providers.js";
import { customProviderById, customProviderIds, customProviderModelUnavailableReason, customProviderRejections, isCustomProviderModel } from "../../../../src/infra/providers/llm/custom-provider-registry.js";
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
  it("installs a valid entry with defaults applied", () => {
    const warnings = install({ local_llama: { base_url: "http://localhost:8080/v1/", models: ["Llama-3.3-70B"] } });
    expect(warnings).toEqual([]);
    const entry = customProviderById("local_llama");
    expect(entry?.displayName).toBe("local_llama");
    expect(entry?.baseUrl).toBe("http://localhost:8080/v1");
    expect([...entry?.modelIds ?? []]).toEqual(["Llama-3.3-70B"]);
    expect(customProviderModelUnavailableReason("local_llama", "llama-3.3-70b")).toBeUndefined();
    expect(entry?.contextLimit).toBe(128_000);
    expect(entry?.catalogId).toBeUndefined();
  });

  it("retains ownership of a contributor wire under its canonical model identity", () => {
    install({ local: { base_url: "http://localhost:8080/v1", models: ["local-contributor"] } });

    expect(isCustomProviderModel("local")).toBe(true);
    expect(customProviderModelUnavailableReason("local", "local")).toBeUndefined();
  });

  it("classifies a mixed-case contributor spelling as the contributor offering of its lowercase model", () => {
    install({ hosted: { base_url: "https://hosted.example/v1", models: ["Vendor/Model-Contributor"] } });
    const entry = customProviderById("hosted");

    expect(isCustomProviderModel("vendor/model")).toBe(true);
    expect(customProviderModelUnavailableReason("hosted", "vendor/model")).toBeUndefined();
    expect(staticOfferingMap(entry?.modelIds ?? [], "chat-completions", [])).toEqual(new Map([
      ["vendor/model", [{ wireModelId: "Vendor/Model-Contributor", metadata: null, dataUse: "contributor", transport: "chat-completions" }]],
    ]));
  });

  it("keeps declared display name, catalog id, and context limit", () => {
    install({ proxy: { base_url: "https://proxy.example/v1", models: ["m1"], display_name: "My Proxy", catalog_id: "groq", context_limit: 32_000 } });
    const entry = customProviderById("proxy");
    expect(entry?.displayName).toBe("My Proxy");
    expect(entry?.catalogId).toBe("groq");
    expect(entry?.contextLimit).toBe(32_000);
  });

  it("drops an entry whose id is malformed", () => {
    const warnings = install({ "Bad Id": { base_url: "http://localhost:1/v1", models: ["m"] } });
    expect(customProviderIds()).toEqual([]);
    expect(warnings.join("\n")).toContain("[custom_providers.Bad Id]");
  });

  it("drops an entry that shadows a first-party provider id", () => {
    const warnings = install({ openrouter: { base_url: "http://localhost:1/v1", models: ["m"] } });
    expect(customProviderIds()).toEqual([]);
    expect(warnings.join("\n")).toContain("first-party provider id");
  });

  it("drops an invalid base_url without exposing it in diagnostics", () => {
    const sentinel = "ftp://user:secret-token@host/v1";
    const warnings = install({ bad: { base_url: sentinel, models: ["m"] } });
    expect(customProviderIds()).toEqual([]);
    expect(warnings.join("\n")).toContain("base_url must be an http(s) URL");
    expect(warnings.join("\n")).not.toContain(sentinel);
  });

  it("drops an entry with no models", () => {
    const warnings = install({ empty: { base_url: "http://localhost:1/v1", models: [] } });
    expect(customProviderIds()).toEqual([]);
    expect(warnings.join("\n")).toContain("declares no models");
  });

  it("drops model ids with terminal control characters", () => {
    const warnings = install({ unsafe: { base_url: "http://localhost:1/v1", models: ["gpt-5\u001b[2J"] } });
    expect(customProviderIds()).toEqual([]);
    expect(warnings.join("\n")).toContain("must not contain terminal control characters");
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
  });

  it("installs a local provider from its address alone, taking its models from the endpoint", () => {
    const warnings = install({}, { ollama: { base_url: "http://localhost:11434/v1" } });
    expect(warnings).toEqual([]);
    expect(customProviderById("ollama")).toMatchObject({ section: "local_providers", displayName: "ollama", baseUrl: "http://localhost:11434/v1", modelIds: undefined, contextLimit: 128_000 });
    expect(customProviderModelUnavailableReason("ollama", "inkling-2-mini:latest")).toBeUndefined();
  });

  it("takes a custom provider's models from the endpoint when it declares none", () => {
    install({ groq: { base_url: "https://api.groq.com/openai/v1" } });
    expect(customProviderById("groq")).toMatchObject({ section: "custom_providers", modelIds: undefined });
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
