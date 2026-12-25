import { parseSchema } from "../../../helpers/schema-assertions.js";
import { describe, expect, it } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig } from "../../../../src/orchestration/config/loader.js";
import { listEffortOptionsForSlot, listModelAssignments, listModelOptionsForSlot } from "../../../../src/orchestration/config/models/model-assignments.js";
import { defaultRoleSlots, resolveWorkflowAgentRole, resolveSubagentRole, roleSlot } from "../../../../src/orchestration/config/models/role-selection.js";
import { DEFAULT_ROLES } from "../../../../src/orchestration/config/roles.js";
import { roleModelDefault } from "../../../../src/orchestration/config/models/role-model-defaults.js";
import { resolveRoles as resolveProfileRoles } from "../../../../src/orchestration/config/models/role-resolution.js";
import { installedConfigSchema } from "../../../../src/orchestration/config/schema/schema.js";
import { updateModelAssignments } from "../../../../src/orchestration/config/writer.js";
import { effectiveRoleAssignments } from "../../../../src/orchestration/config/models/session-role-resolver.js";
import { fakeModelInfos, fakeModelsClient, tierAvailableModels } from "../../../helpers/model-tier-fixtures.js";
import { step, tierOptions as baseTierOptions, USER_DATA_ROOT, withTempDir, NO_CREDENTIALS } from "./_config-models-fixtures.js";
import { fakeListingClient } from "../../../helpers/fake-listing-client.js";
import { installCustomProviders } from "../../../helpers/custom-providers.js";
import { composeFirstPartyModules } from "../../../../src/orchestration/module-contract/module-composition.js";
import { loadStandalonePersonaRegistry } from "../../../../src/workflows/agents/registry.js";
import { repoDefinitions } from "../../../helpers/project-definitions.js";

const tierOptions = { ...baseTierOptions, authDirectory: () => NO_CREDENTIALS, moduleSelection: () => composeFirstPartyModules() };
const resolveRoles = (config: Parameters<typeof resolveProfileRoles>[0], models: Parameters<typeof resolveProfileRoles>[1], options: Parameters<typeof resolveProfileRoles>[2], profileId = "personal", additional: Iterable<string> = []) =>
  resolveProfileRoles(config, models, options, profileId, additional);
const profileConfig = (roles: Parameters<typeof resolveProfileRoles>[0]["profiles"][string]["roles"]) => parseSchema(installedConfigSchema(), { profiles: { personal: { roles } } });
describe("roles config parsing and resolution", () => {
  it("resolves unlisted project persona roles and brief seats through their coded parent policy", async () => {
    await withTempDir(async (dir) => {
      await writeFile(join(dir, "auditor.md"), "---\nname: auditor\ndescription: Audits changes.\nrole: custom-auditor\ntools: [read]\n---\nCheck the changes.\n");
      await writeFile(join(dir, "reviewer-custom.md"), "---\nname: reviewer-custom\ndescription: Reviews changes.\nrole: reviewer-custom\ntools: [read]\n---\nReview the changes.\n");
      const registry = loadStandalonePersonaRegistry("/scratch/no-bundled-personas", repoDefinitions().skills(), undefined, undefined, dir);
      const personaRoles = [...registry.values()].flatMap((persona) => persona.kind === "persona" ? [persona.role] : []);
      expect(personaRoles).toEqual(expect.arrayContaining(["custom-auditor", "reviewer-custom"]));
      const additional = [...personaRoles, "brief.custom-step", "brief.custom-step.persona.reviewer-custom"];
      const available = new Map([["openai", new Set(["gpt-6.2-sol", "gpt-6.3-astra"])] as const]);
      const config = parseSchema(installedConfigSchema(), {});
      const roles = await resolveRoles(config, available, tierOptions, undefined, additional);
      expect(roles.get("custom-auditor")).toMatchObject({ model: "gpt-6.3-astra", effort: "medium" });
      expect(roles.get("reviewer-custom")).toMatchObject({ model: "gpt-6.2-sol", effort: "high" });
      expect(roles.get("brief.custom-step")).toMatchObject({ model: "gpt-6.3-astra", effort: "medium" });
      expect(roles.get("brief.custom-step.persona.reviewer-custom")).toMatchObject({ model: "gpt-6.3-astra", effort: "medium" });
      expect(roles.get("reviewer-elegance")).toMatchObject({ model: "gpt-6.2-sol", effort: "high" });

      const tierFallback = await resolveRoles(config, tierAvailableModels, tierOptions, undefined, additional);
      expect(tierFallback.get("custom-auditor")).toMatchObject({ model: "gpt-5.5", effort: "medium" });
      expect(tierFallback.get("reviewer-custom")).toMatchObject({ model: "gpt-5.4", effort: "high" });
    });
  });
  it("defaults every unassigned role to an eligible custom provider model that carries no catalog metadata", async () => {
    const available = new Map([["openai", new Set(["fixture-model", "fixture-model-small"])] as const]);

    const roles = await resolveRoles(parseSchema(installedConfigSchema(), {}), available, tierOptions);

    for (const roleId of Object.keys(DEFAULT_ROLES)) expect(roles.get(roleId)?.model).toBe("fixture-model");
    expect(roles.get("advisor")?.effort).toBe(roleModelDefault("advisor").preferences[0].effort);
  });

  it("keeps tiered catalog models ahead of custom provider models without metadata", async () => {
    const available = new Map([["openai", new Set(["fixture-model", ...tierAvailableModels.get("openai")!])] as const]);

    const config = parseSchema(installedConfigSchema(), {});
    const withCustom = await resolveRoles(config, available, tierOptions);
    const catalogOnly = await resolveRoles(config, new Map([["openai", tierAvailableModels.get("openai")!]] as const), tierOptions);

    for (const roleId of Object.keys(DEFAULT_ROLES)) expect(withCustom.get(roleId)?.model).toBe(catalogOnly.get(roleId)?.model);
  });

  it("inherits an explicit Reviewer assignment for subtypes even with an obsolete Designer entry", async () => {
    const config = profileConfig({
        reviewer: { model: "gpt-5-mini", effort: "low" },
        designer: { model: "claude-opus-4-6", effort: "medium" },
    });

    const roles = await resolveRoles(config, tierAvailableModels, tierOptions);

    expect(roles.get("reviewer-design")).toMatchObject({ model: "gpt-5-mini", effort: "low" });
    expect(roles.get("reviewer-security")).toMatchObject({ model: "gpt-5-mini", effort: "low" });
  });

  it("selects model, effort, speed and provider options only from the active profile", async () => {
    const config = parseSchema(installedConfigSchema(), {
      profiles: {
        personal: {
          roles: {
            chat: { model: "gpt-5-mini", effort: "low", provider_options: { openai: { text_verbosity: "high" } } },
            advisor: { model: "claude-opus-4.6", effort: "medium", speed: "fast", provider_options: { anthropic: { thinking_display: "omitted" } } },
          },
        },
        work: {
          roles: {
            chat: { model: "gpt-5.4", effort: "high" },
            advisor: { model: "gpt-5-mini", effort: "low" },
          },
        },
      },
    });

    const shared = await resolveRoles(config, tierAvailableModels, tierOptions);
    const overlaid = await resolveRoles(config, tierAvailableModels, tierOptions, "work");

    expect(shared.get("chat")).toMatchObject({
      model: "gpt-5-mini",
      effort: "low",
      providerOptions: { openai: { text_verbosity: "high" } },
    });
    expect(shared.get("advisor")).toMatchObject({
      model: "claude-opus-4.6",
      effort: "medium",
      speed: "fast",
      providerOptions: { anthropic: { thinking_display: "omitted" } },
    });
    expect(overlaid.get("chat")).toMatchObject({ model: "gpt-5.4", effort: "high" });
    expect(overlaid.get("advisor")).toMatchObject({ model: "gpt-5-mini", effort: "low" });
    expect(overlaid.get("advisor")?.speed).toBeUndefined();
  });

  it("applies environment role overrides after the active profile overlay", async () => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, "flywheel.toml");
      await writeFile(configPath, `[profiles.work.roles.chat]\nmodel = "claude-opus-4-6"\neffort = "high"\n`);
      const previous = process.env.FLYWHEEL_CHAT_MODEL;
      process.env.FLYWHEEL_CHAT_MODEL = "gpt-5.4";
      try {
        const { config } = loadConfig(configPath);
        expect((await resolveRoles(config, tierAvailableModels, tierOptions, "work")).get("chat"))
          .toMatchObject({ model: "gpt-5.4", effort: "high" });
        expect(await readFile(configPath, "utf8")).not.toContain("gpt-5.4");
      } finally {
        if (previous === undefined) delete process.env.FLYWHEEL_CHAT_MODEL;
        else process.env.FLYWHEEL_CHAT_MODEL = previous;
      }
    });
  });

  it("resolves partial Learning Review assignments against its own defaults", async () => {
    const effortOnly = profileConfig({
        "learning-review": { effort: "low" },
    });
    const modelOnly = profileConfig({
        "learning-review": { model: "gpt-5-mini" },
    });

    // No benchmarked candidate is listed in the fixture catalog, so the
    // missing half falls back to Learning Review's own tier defaults.
    expect((await resolveRoles(effortOnly, tierAvailableModels, tierOptions)).get("learning-review")).toMatchObject({ model: "gpt-5.4", effort: "low" });
    expect((await resolveRoles(modelOnly, tierAvailableModels, tierOptions)).get("learning-review")).toMatchObject({ model: "gpt-5-mini", effort: "high" });
  });

  it("ignores a retired summary model in saved session overrides without losing other settings", () => {
    const chat = { model: "gpt-5-mini", effort: "low" };
    const overrides = { chat, "subagent-summary": { model: "gpt-5.4", effort: "high" } };
    expect(effectiveRoleAssignments({ defaults: {}, overrides })).toEqual({ chat });
  });

  it("warns and prunes unknown roles while retaining valid roles on a deleted profile", async () => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, "flywheel.toml");
      await writeFile(configPath, `[profiles.deleted-profile.roles.worker]\nmodel = "gpt-5.4"\n\n[profiles.deleted-profile.roles.chat]\nmodel = "gpt-5-mini"\n`);
      const result = loadConfig(configPath, {});
      expect(result.warnings).toContainEqual(expect.stringContaining("Pruned unknown role id(s) from [profiles.deleted-profile.roles]: worker"));
      expect(result.config.profiles["deleted-profile"]?.roles.worker).toBeUndefined();
      expect(result.config.profiles["deleted-profile"]?.roles.chat?.model).toBe("gpt-5-mini");
    });
  });

  it("warns and ignores a legacy roles.*.provider key, resolving the role without a pin", async () => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, "flywheel.toml");
      await writeFile(configPath, `[profiles.personal.roles.implementer]\nmodel = "gpt-5.4"\nprovider = "anthropic_api"\n`);
      const result = loadConfig(configPath, {});
      expect(result.warnings).toEqual([
        expect.stringContaining('Unrecognized config key "profiles.personal.roles.implementer.provider"'),
      ]);
      const roles = await resolveRoles(result.config, tierAvailableModels, tierOptions);
      expect(roles.get("implementer")).toMatchObject({ model: "gpt-5.4" });
      expect(Object.keys(roles.get("implementer") ?? {})).not.toContain("provider");
    });
  });

  it("ignores profile brief settings for workflow agents and their subagents", async () => {
    const config = profileConfig({
        "workflow-agent": { model: "gpt-5-mini", effort: "low" },
        reviewer: { model: "gpt-5.4", effort: "high" },
        "brief.runtime-plan": { model: "gpt-5.4", effort: "high" },
        "brief.plan": { model: "gpt-5-mini", effort: "low" },
        "brief.fly.spec-create": { model: "gpt-4.1", effort: "medium" },
        "brief.runtime-plan.persona.reviewer": { model: "gpt-5.4", effort: "high" },
        "brief.plan.persona.reviewer": { model: "gpt-5-mini", effort: "low" },
        "brief.fly.spec-create.persona.reviewer": { model: "gpt-4.1", effort: "medium" },
    });
    const available = new Map([["openai", new Set(["gpt-4.1", "gpt-5.4", "gpt-5-mini"])] as const]);
    const roles = await resolveRoles(config, available, tierOptions);
    const workflowStep = step({ briefId: "fly.spec-create" });

    expect(resolveWorkflowAgentRole(workflowStep, roles)).toMatchObject({ model: "gpt-5-mini", effort: "low" });
    expect(resolveSubagentRole("reviewer", { briefId: workflowStep.briefId }, roles)).toMatchObject({ model: "gpt-5.4", effort: "high" });
  });

  it("leaves workflow model selection empty when the profile has no selected roles", () => {
    expect(resolveWorkflowAgentRole(step({ briefId: "fly.spec-create" }), new Map())).toBeUndefined();
  });

  it("shows the persona policy for a brief seat without an authored setting", async () => {
    const config = parseSchema(installedConfigSchema(), {});
    const availableModels = new Map(tierAvailableModels);
    availableModels.set("openai", new Set([
      ...(availableModels.get("openai") ?? []),
      "gpt-6-astra",
      "gpt-6-luna",
      "gpt-6.2-sol",
    ]));
    const slot = roleSlot("brief.fly.code-review.persona.reviewer-quality");
    const deps = {
      userDataRoot: USER_DATA_ROOT,
      authDirectory: () => NO_CREDENTIALS,
      resolveKey: async () => undefined,
      config,
      availableModels,
      modelsClient: fakeModelsClient,
      moduleSelection: () => composeFirstPartyModules(),
      listingClient: fakeListingClient(availableModels),
      providerModelEligibility: () => new Map([...availableModels.values()].flatMap((models) => [...models].map((model) => [model, { explicitlyEnabled: false }] as const))),
      slots: [slot],
    };

    const [assignment] = await listModelAssignments(deps);
    expect(assignment).toMatchObject({
      model: "gpt-6.2-sol",
      effort: "high",
      modelSource: "inherited",
    });

    const options = await listModelOptionsForSlot(slot, deps);
    expect(options.find((option) => option.inherit)).toMatchObject({
      label: "Inherit Reviewer",
      inheritModel: "gpt-6.2-sol",
      effort: "high",
      efforts: ["low", "medium", "high"],
      current: true,
    });

    const efforts = await listEffortOptionsForSlot(slot, null, deps);
    expect(efforts.find((option) => option.inherit)).toMatchObject({
      label: "Inherit Reviewer: high",
      current: true,
    });
  });

  it("offers only the efforts that the entry of a declared model states before its key is stored (PI-MODEL-044)", async () => {
    installCustomProviders([{
      id: "corp", section: "custom_providers", displayName: "Corp", baseUrl: "https://llm.corp.example/v1", api: "chat-completions", catalogId: undefined,
      modelIds: new Set(["corp-alias", "corp-thinker"]), sharedFacts: {}, modelFacts: new Map([["corp-thinker", { efforts: ["low", "max"] }]]),
    }]);
    try {
      const efforts = async (model: string) => (await listEffortOptionsForSlot(roleSlot("chat"), model, {
        ...tierOptions,
        resolveKey: async () => undefined,
        config: profileConfig({ chat: { model } }),
        authProfileId: () => "personal",
        availableModels: tierAvailableModels,
        // A model that no connected account offers has no route.
        selectedModelRoutes: new Map(),
        providerModelEligibility: () => new Map(),
      })).map((option) => option.effort);
      expect(await efforts("corp-alias")).toEqual([]);
      expect(await efforts("corp-thinker")).toEqual(["low", "max"]);
    } finally {
      installCustomProviders([]);
    }
  });

  it("lists default roles without per-brief defaults", async () => {
    const slots = defaultRoleSlots();
    expect(slots.map((slot) => slot.roleId)).toContain("chat");
    expect(slots.map((slot) => slot.roleId)).toContain("implementer");
    expect(slots.some((slot) => slot.roleId.startsWith("brief."))).toBe(false);
    expect(slots.map((slot) => slot.roleId)).toContain("learning-review");
    expect(slots.map((slot) => slot.roleId)).not.toContain("subagent-summary");
    expect(slots.map((slot) => slot.roleId)).toContain("benchmark-judge");
    const deps = {
      userDataRoot: USER_DATA_ROOT,
      authDirectory: () => NO_CREDENTIALS,
      resolveKey: async () => undefined,
      config: loadConfig(undefined, {}).config,
      availableModels: tierAvailableModels,
      modelInfos: fakeModelInfos,
      modelsClient: fakeModelsClient,
      moduleSelection: () => composeFirstPartyModules(),
    };
    const rows = await listModelAssignments({ ...deps, slots });
    expect(rows.some((row) => row.slot.roleId === "implementer" && row.label === "Implementer")).toBe(true);
    expect(rows.find((row) => row.slot.roleId === "learning-review")).toMatchObject({
      label: "Learning Review",
      modelSource: "default",
    });

    const options = await listModelOptionsForSlot(roleSlot("learning-review"), {
      ...deps,
      listingClient: fakeListingClient(tierAvailableModels),
      providerModelEligibility: () => new Map([...tierAvailableModels.values()].flatMap((models) => [...models].map((model) => [model, { explicitlyEnabled: false }] as const))),
    });
    // Learning Review has its own default, so it offers no inherit row.
    expect(options.some((option) => option.inherit)).toBe(false);
    expect(options.some((option) => option.current)).toBe(true);
  });
});

describe("model assignment writer", () => {
  it("ignores a retired summary model and keeps edits to active roles", async () => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, "flywheel.toml");
      const retired = '[profiles.personal.roles.subagent-summary]\nmodel = "gpt-6-luna" # old choice\neffort = "low"\n';
      const source = `${retired}\n[profiles.personal.roles.chat]\nmodel = "gpt-5-mini"\n`;
      await writeFile(configPath, source);
      const loaded = loadConfig(configPath, {});
      expect(loaded.warnings).toEqual([]);
      expect(loaded.config.profiles.personal?.roles).toEqual({ chat: { model: "gpt-5-mini" } });
      await updateModelAssignments({ mutations: [{ slot: roleSlot("chat"), patch: { model: "gpt-5.4" } }] }, { configPath, authProfileId: () => "personal" });
      expect(await readFile(configPath, "utf8")).toContain(retired);
      await updateModelAssignments({ validity: { roleIds: new Set(["chat"]) } }, { configPath, authProfileId: () => "personal" });
      expect(await readFile(configPath, "utf8")).not.toContain("subagent-summary");
      const reloaded = loadConfig(configPath, {});
      expect(reloaded.warnings).toEqual([]);
      expect(reloaded.config.profiles.personal?.roles).toEqual({ chat: { model: "gpt-5.4" } });
    });
  });

  it("writes and clears assignments in batches without removing a sibling", async () => {
    await withTempDir(async (dir) => {
      const configPath = join(dir, "flywheel.toml");
      const options = { configPath, authProfileId: () => "personal" };
      updateModelAssignments({
        mutations: [
          { slot: roleSlot("chat"), patch: { model: "gpt-5-mini", effort: "low" } },
          { slot: roleSlot("reviewer"), patch: { model: "gpt-5.4", effort: "high" } },
          { slot: roleSlot("learning-review"), patch: { model: "gpt-5-mini", effort: "low" } },
        ],
      }, options);
      const text = await readFile(configPath, "utf8");
      expect(text).toContain("[profiles.personal.roles.chat]");
      expect(text).toContain("[profiles.personal.roles.reviewer]");
      expect(text).toContain("[profiles.personal.roles.learning-review]");

      updateModelAssignments({
        mutations: [
          { slot: roleSlot("reviewer"), patch: { model: null, effort: null } },
          { slot: roleSlot("learning-review"), patch: { model: null, effort: null } },
        ],
      }, options);
      expect(Bun.TOML.parse(await readFile(configPath, "utf8"))).toEqual({
        profiles: { personal: { roles: { chat: { model: "gpt-5-mini", effort: "low" } } } },
      });
    });
  });
});
