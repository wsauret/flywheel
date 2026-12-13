import { parseSchema } from "../../../../helpers/schema-assertions.js";
import { describe, expect, it } from "bun:test";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { modelsSnapshotFile } from "../../../../../src/infra/platform/files/paths.js";
import type { ModelFamily } from "../../../../../src/infra/providers/llm/models/model-family.js";
import { codedRolePreference, reachableRoleModelDefaults, roleModelDefault, selectRoleModelDefault } from "../../../../../src/orchestration/config/models/role-model-defaults.js";
import { resolveCapturedRole, resolveRoles } from "../../../../../src/orchestration/config/models/role-resolution.js";
import { installedConfigSchema } from "../../../../../src/orchestration/config/schema/schema.js";
import { tierOptions, withTempDir } from "../_config-models-fixtures.js";
import { combinedModelsDevProviders, modelsDevDocument } from "../../../../helpers/model-catalog-fixtures.js";
import { roleCapture } from "../../../../helpers/role-capture.js";

const allProviders = new Map<ModelFamily, ReadonlySet<string>>([
  ["openai", new Set(["gpt-6.2-sol", "gpt-6.3-astra", "gpt-6-luna"])],
  ["anthropic", new Set(["claude-fable-5.2", "claude-opus-5.5", "claude-sonnet-4-6", "claude-haiku-5-5"])],
  ["google", new Set(["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen"])],
]);

const sonnetOnly = new Map<ModelFamily, ReadonlySet<string>>([
  ["anthropic", new Set(["claude-sonnet-5"])],
]);

describe("role model defaults", () => {
  it("orders all reachable models with each role's effort, including two OpenAI choices", () => {
    const astra = { family: "openai", model: "gpt-6.3-astra", effort: "medium" } as const;
    const sol = { family: "openai", model: "gpt-6.2-sol", effort: "xhigh" } as const;
    const opus = { family: "anthropic", model: "claude-opus-5.5", effort: "high" } as const;
    const fable = { family: "anthropic", model: "claude-fable-5.2", effort: "high" } as const;
    const haiku = { family: "anthropic", model: "claude-haiku-5.5", effort: "high" } as const;
    const neon = { family: "google", model: "gemini-4-neon", effort: "high" } as const;
    const carbon = { family: "google", model: "gemini-4-carbon", effort: "high" } as const;
    const hydrogen = { family: "google", model: "gemini-4-hydrogen", effort: "high" } as const;
    const reachable = (role: string) => reachableRoleModelDefaults(roleModelDefault(role).preferences, allProviders);
    expect(reachable("chat")).toEqual([astra, neon, opus, sol]);
    expect(reachable("advisor")).toEqual([carbon, fable, { ...astra, effort: "high" }]);
    expect(reachable("reviewer-design")).toEqual([{ ...fable, effort: "medium" }, carbon, { ...astra, effort: "high" }]);
    for (const role of ["workflow-agent", "implementer"]) {
      expect(reachable(role)).toEqual([astra, opus, sol, neon]);
    }
    for (const role of ["explorer", "ship"]) {
      expect(reachable(role)).toEqual([{ ...sol, effort: "low" }, haiku, hydrogen]);
    }
    for (const role of [
      "reviewer", "reviewer-quality", "reviewer-elegance", "reviewer-mechanism", "reviewer-data-integrity",
      "reviewer-performance", "reviewer-security", "reviewer-uat", "learning-review", "memory-curation", "benchmark-judge",
    ]) {
      expect(reachable(role)).toEqual([sol, opus, neon]);
    }
    expect(reachable("title-generation")).toEqual([
      { family: "openai", model: "gpt-6-luna", effort: "low" }, { ...haiku, effort: "low" }, { ...hydrogen, effort: "low" },
    ]);
  });

  it("selects the first preference in the requested family even when it is third overall", () => {
    expect(codedRolePreference("chat", "openai")).toEqual({ model: "gpt-6.3-astra", effort: "medium" });
    expect(codedRolePreference("chat", "anthropic")).toEqual({ model: "claude-opus-5.5", effort: "high" });
    expect(codedRolePreference("advisor", "openai")).toEqual({ model: "gpt-6.3-astra", effort: "high" });
  });

  it("returns undefined without a listed preference", () => {
    expect(selectRoleModelDefault("reviewer", undefined)).toBeUndefined();
    expect(selectRoleModelDefault("reviewer", new Map())).toBeUndefined();
    expect(selectRoleModelDefault("reviewer-design", sonnetOnly)).toBeUndefined();
  });

  it("selects the canonical default from a dated provider snapshot", () => {
    const dated = new Map<ModelFamily, ReadonlySet<string>>([
      ["openai", new Set(["gpt-6-luna-20261001"])],
    ]);
    expect(selectRoleModelDefault("title-generation", dated)).toEqual({
      model: "gpt-6-luna",
      effort: "low",
      family: "openai",
    });
    expect(selectRoleModelDefault("reviewer-quality", new Map([["openai", new Set(["claude-opus-5.5"])]]))).toEqual({
      model: "claude-opus-5.5", effort: "high", family: "openai",
    });
  });

  it("keeps the last choice in a repeated family when earlier choices are absent", () => {
    const solOnly = new Map<ModelFamily, ReadonlySet<string>>([["openai", new Set(["gpt-6.2-sol"])]]);
    expect(selectRoleModelDefault("chat", solOnly)).toEqual({ model: "gpt-6.2-sol", effort: "xhigh", family: "openai" });
  });

  it("resolveRoles falls back to each role's tier and effort", async () => {
    const config = parseSchema(installedConfigSchema(), {});
    const noCandidates = new Map<ModelFamily, ReadonlySet<string>>([
      ["openai", new Set(["gpt-5.5", "gpt-5.4", "gpt-5-mini"])],
    ]);
    await withTempDir(async (userDataRoot) => {
      // tierOptions prices the reachable models. The account catalog prices each unavailable first preference.
      const snapshot = combinedModelsDevProviders({
        ...modelsDevDocument(),
        openai: {
          name: "OpenAI",
          models: {
            "gpt-6.3-astra": { id: "gpt-6.3-astra", cost: { input: 5, output: 30 } },
            "gpt-6.2-sol": { id: "gpt-6.2-sol", cost: { input: 2, output: 10 } },
            "gpt-6-luna": { id: "gpt-6-luna", cost: { input: 0.5, output: 2 } },
          },
        },
        anthropic: {
          name: "Anthropic",
          models: { "claude-fable-5.2": { id: "claude-fable-5.2", cost: { input: 5, output: 25 } } },
        },
        google: {
          name: "Google",
          models: { "gemini-4-carbon": { id: "gemini-4-carbon", cost: { input: 2, output: 10 } } },
        },
      });
      await Bun.write(modelsSnapshotFile(userDataRoot), JSON.stringify(snapshot));

      const roles = await resolveRoles(config, noCandidates, { ...tierOptions, userDataRoot });
      expect(roles.get("explorer")).toMatchObject({ model: "gpt-5.4", effort: "medium" });
      expect(roles.get("reviewer")).toMatchObject({ model: "gpt-5.4", effort: "high" });
      // Quality stores the mid tier at xhigh; the fixture tier model supports at most high, so the effort clamps.
      expect(roles.get("reviewer-quality")).toMatchObject({ model: "gpt-5.4", effort: "high" });
      expect(roles.get("reviewer-elegance")).toMatchObject({ model: "gpt-5.4", effort: "medium" });
      expect(roles.get("reviewer-mechanism")).toMatchObject({ model: "gpt-5.4", effort: "medium" });
      expect(roles.get("implementer")).toMatchObject({ model: "gpt-5.4", effort: "high" });
      expect(roles.get("ship")).toMatchObject({ model: "gpt-5.4", effort: "low" });
      expect(roles.get("reviewer-design")).toMatchObject({ model: "gpt-5.5", effort: "medium" });
      expect(roles.get("workflow-agent")).toMatchObject({ model: "gpt-5.5", effort: "medium" });
      expect(roles.get("chat")).toMatchObject({ model: "gpt-5.5", effort: "medium" });
      expect(roles.get("advisor")).toMatchObject({ model: "gpt-5.4", effort: "high" });
      expect(roles.get("learning-review")).toMatchObject({ model: "gpt-5.4", effort: "high" });
    });
  });

  it("prices a coded model from the bundled document when the admitted archive has no row for it", async () => {
    await withTempDir(async (userDataRoot) => {
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: each JSON value that JSON.parse visits
      const withoutLuna: unknown = JSON.parse(await Bun.file("src/infra/providers/llm/models/models-bundled.txt").text(), (key, value: unknown) => key === "gpt-6-luna" ? undefined : value);
      await mkdir(dirname(modelsSnapshotFile(userDataRoot)), { recursive: true });
      await Bun.write(modelsSnapshotFile(userDataRoot), JSON.stringify(withoutLuna));

      const roles = await resolveRoles(parseSchema(installedConfigSchema(), {}), new Map<ModelFamily, ReadonlySet<string>>([
        ["openai", new Set(["gpt-5.5", "gpt-5.4", "gpt-5-mini"])],
      ]), { ...tierOptions, userDataRoot });
      expect(roles.get("title-generation")).toMatchObject({ model: "gpt-5-mini", effort: "low" });
    });
  });

  it("uses reachable saved models, clamps unsupported effort, keeps an unreachable saved pair, and lets only a background role skip one whole (PI-MODEL-087, PI-MODEL-019)", async () => {
    const config = parseSchema(installedConfigSchema(), {
      profiles: { personal: { roles: {
        reviewer: { model: "claude-sonnet-4-6", effort: "max" },
        explorer: { effort: "low" },
        advisor: { model: "lost-model", effort: "low", provider_options: { openai: { text_verbosity: "high" } } },
        "title-generation": { model: "lost-model", effort: "low" },
      } } },
    });
    const roles = await resolveRoles(config, allProviders, tierOptions, "personal");
    const defaults = await resolveRoles(parseSchema(installedConfigSchema(), {}), allProviders, tierOptions, "personal");
    expect(roles.get("reviewer")).toMatchObject({ model: "claude-sonnet-4.6", effort: "high" });
    expect(roles.get("explorer")).toMatchObject({ model: "gpt-6.2-sol", effort: "low" });
    expect(roles.get("advisor")).toMatchObject({
      model: "lost-model", effort: "low", providerOptions: { openai: { text_verbosity: "high" } },
    });
    expect(roles.get("title-generation")).toMatchObject({ model: defaults.get("title-generation")?.model, effort: defaults.get("title-generation")?.effort });
  });

  it("resolves a persona from a person's parent setting before the persona's shipped default", async () => {
    const config = parseSchema(installedConfigSchema(), { profiles: { personal: { roles: { reviewer: { model: "claude-sonnet-4-6", effort: "low" } } } } });
    const roles = await resolveRoles(config, allProviders, tierOptions, "personal");

    expect(roles.get("reviewer-quality")).toMatchObject({ model: "claude-sonnet-4.6", effort: "low" });
    expect(roles.get("reviewer-design")).toMatchObject({ model: "claude-sonnet-4.6", effort: "low" });
  });

  it.each([
    { models: ["gpt-6.2-sol"], kind: "selected", model: "gpt-6.2-sol" },
    { models: ["gpt-6.2-sol", "gpt-6.3-sol", "gpt-7-sol", "gpt-6.4-luna"], kind: "selected", model: "gpt-6.3-sol" },
    { models: ["gpt-6.1-sol", "gpt-6.2-sol"], kind: "selected", model: "gpt-6.1-sol" },
    { models: ["gpt-6-sol", "gpt-7-sol", "gpt-6.2-luna"], kind: "unserved", model: "gpt-6.1-sol" },
  ])("resolves saved gpt-6.1-sol to $model on $models (PI-MODEL-087)", async ({ models, kind, model }) => {
    const capture = roleCapture(models);
    expect(await resolveCapturedRole("chat", { model: "gpt-6.1-sol", effort: "max" }, {
      selection: capture.providers.selection,
      connection: capture.connection,
      eligibility: capture.eligibility,
      allowTrainingRoutes: false,
    }, "/scratch")).toMatchObject({ kind, role: { model, effort: "high" } });
  });

});
