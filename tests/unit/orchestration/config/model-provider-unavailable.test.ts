import { parseSchema } from "../../../helpers/schema-assertions.js";
import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { RuntimeModelOptionRowSchema } from "../../../../src/protocol/auth/model-assignment-protocol-schemas.js";
import type { AuthContext } from "../../../../src/infra/providers/auth/auth-context.js";
import type { AccessProviderId } from "../../../../src/infra/providers/llm/access/access-provider.js";
import { listModelOptionsForSlot } from "../../../../src/orchestration/config/models/model-assignments.js";
import { installedConfigSchema, type FlywheelConfig } from "../../../../src/orchestration/config/schema/schema.js";
import { fakeModelsClient } from "../../../helpers/model-tier-fixtures.js";
import { USER_DATA_ROOT, NO_CREDENTIALS } from "./_config-models-fixtures.js";
import { testCapabilityModules } from "../../../helpers/provider-authority.js";

import { roleSlot } from "../../../../src/orchestration/config/models/role-selection.js";
import { authProviders } from "../../../helpers/auth-context.js";
import { accessProviderAccountKey } from "../../../../src/infra/providers/auth/provider-account.js";
const resolveKey = async () => undefined;
const profileConfig = (roles: FlywheelConfig["profiles"][string]["roles"]) => parseSchema(installedConfigSchema(), { profiles: { personal: { roles } } });

const OPENAI_WITHOUT_COPILOT: AuthContext = {
  providers: authProviders({ apiKeys: { openai_api: "sk-test" } }),
  credentialLineages: {}, droppedCredentials: [],
};

const openAiEligibility = () => new Map([["gpt-5.5", { explicitlyEnabled: false, transport: "openai-responses" as const }]]);

describe("provider-unavailable model rows", () => {
  test("encodes an inheritance row whose parent model is not in the picker catalog", async () => {
    const rows = await listModelOptionsForSlot(roleSlot("reviewer-quality"), {
      userDataRoot: USER_DATA_ROOT,
      moduleSelection: testCapabilityModules,
      authDirectory: () => NO_CREDENTIALS,
      resolveKey,
      config: profileConfig({ reviewer: { model: "unlisted-parent-model", effort: "medium" } }),
      authProfileId: () => "personal",
      auth: OPENAI_WITHOUT_COPILOT,
      availableModels: new Map([["openai", new Set(["gpt-5.5"])]]),
      modelInfos: fakeModelsClient.modelInfos,
      modelsClient: fakeModelsClient,
      providerModelEligibility: openAiEligibility,
    });
    expect(rows[0]?.inherit).toBe(true);
    expect(Schema.decodeUnknownSync(Schema.Array(RuntimeModelOptionRowSchema))(rows)).toHaveLength(rows.length);
  });


  test("resolves one composed catalog for picker eligibility and tiers", async () => {
    const providerModels = new Map<AccessProviderId, ReadonlySet<string>>([
      ["openai_api", new Set(["gpt-5.5"])],
    ]);
    let catalogResolutions = 0;
    const candidate = { kind: "singleton", providerId: "openai_api", spendMode: "direct_api" } as const;
    const config = profileConfig({ chat: { model: "gpt-5.5", effort: "medium" } });

    const rows = await listModelOptionsForSlot(roleSlot("chat"), {
      userDataRoot: USER_DATA_ROOT,
      moduleSelection: testCapabilityModules,
      authDirectory: () => NO_CREDENTIALS,
      resolveKey,
      config,
      authProfileId: () => "personal",
      auth: OPENAI_WITHOUT_COPILOT,
      listingClient: {
        recordModelRefusal: async () => false,
        getModelCatalogs: async () => {
          catalogResolutions += 1;
          return {
            providers: providerModels,
            candidates: new Map([[accessProviderAccountKey(candidate), {
              candidate,
              models: new Map([["gpt-5.5", [{
                wireModelId: "gpt-5.5", metadata: null, dataUse: "standard",
                transport: "openai-responses", resolvedMetadata: fakeModelsClient.modelInfos.get("gpt-5.5"),
              }]]]),
            }]]),
          };
        },
      },
      modelInfos: fakeModelsClient.modelInfos,
      modelsClient: fakeModelsClient,
      providerModelEligibility: openAiEligibility,
    });

    expect(catalogResolutions).toBe(1);
    expect(rows.find((row) => row.model === "gpt-5.5")).toMatchObject({ selectable: true });
  });

  test("groups equivalent wire ids across families and marks the dated selection by its canonical id", async () => {
    const rows = await listModelOptionsForSlot(roleSlot("chat"), {
      userDataRoot: USER_DATA_ROOT,
      moduleSelection: testCapabilityModules,
      authDirectory: () => NO_CREDENTIALS,
      resolveKey,
      config: profileConfig({ chat: { model: "claude-opus-4-6-20260201", effort: "medium" } }),
      authProfileId: () => "personal",
      auth: { ...OPENAI_WITHOUT_COPILOT, providers: authProviders({ apiKeys: { anthropic_api: "test", openrouter: "test" } }) },
      availableModels: new Map([
        ["anthropic", new Set(["claude-fable-5-1", "claude-opus-4-6-20260201"])],
        ["chat-completions", new Set(["claude-fable-5.1"])],
      ]),
      modelInfos: fakeModelsClient.modelInfos,
      modelsClient: fakeModelsClient,
      providerModelEligibility: () => new Map([
        ["claude-fable-5.1", { explicitlyEnabled: false, transport: "chat-completions" }],
        ["claude-opus-4.6", { explicitlyEnabled: false, transport: "anthropic-messages" }],
      ]),
    });

    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.model === "claude-fable-5.1")).toMatchObject({ label: "claude-fable-5.1", selectable: true, current: false });
    const current = rows.find((row) => row.current);
    expect(current).toMatchObject({ model: "claude-opus-4.6", selectable: true });
    expect(current).not.toHaveProperty("accessProvider");
    expect(current).not.toHaveProperty("accessProviderLabel");
  });

  test("keeps a current raw-catalog model unavailable when picker eligibility excludes it", async () => {
    const catalogs = new Map<AccessProviderId, import("../../../../src/infra/providers/auth/provider-models/provider-model-preferences.js").ResolvedProviderModels>([["openai_api", {
      catalog: new Set(["gpt-5.5"]),
      curatedDefault: new Set(["gpt-5.5"]),
      effective: new Set(),
      enabled: new Set(),
      disabled: new Set(["gpt-5.5"]),
    }]]);
    const rows = await listModelOptionsForSlot(roleSlot("chat"), {
      userDataRoot: USER_DATA_ROOT,
      moduleSelection: testCapabilityModules,
      authDirectory: () => NO_CREDENTIALS,
      resolveKey,
      config: profileConfig({ chat: { model: "gpt-5.5", effort: "medium" } }),
      authProfileId: () => "personal",
      providerModelCatalogs: () => catalogs,
      providerModelEligibility: () => new Map(),
      modelsClient: fakeModelsClient,
    });

    expect(rows).toEqual([]);
  });

  test("carries serving catalog provenance into selectable picker rows", async () => {
    const catalogs = new Map<AccessProviderId, import("../../../../src/infra/providers/auth/provider-models/provider-model-preferences.js").ResolvedProviderModels>([["chatgpt", {
      catalog: new Set(["gpt-5.5"]), curatedDefault: new Set(["gpt-5.5"]),
      effective: new Set(["gpt-5.5"]), enabled: new Set(), disabled: new Set(),
    }]]);
    const rows = await listModelOptionsForSlot(roleSlot("chat"), {
      userDataRoot: USER_DATA_ROOT, moduleSelection: testCapabilityModules,
      authDirectory: () => NO_CREDENTIALS,
      resolveKey,
      config: parseSchema(installedConfigSchema(), {}),
      providerModelCatalogs: () => catalogs,
      providerModelEligibility: () => new Map([["gpt-5.5", {
        explicitlyEnabled: false,
        transport: "openai-responses",
        offering: { candidate: { kind: "subscription", providerId: "chatgpt", instanceId: "account", spendMode: "included" }, wireModelId: "gpt-5.5", dataUse: "standard" },
        catalog: { kind: "available", provenance: "models-dev-archive", liveOutcome: "discovery-failed" },
      }]]),
      modelInfos: fakeModelsClient.modelInfos,
      modelsClient: fakeModelsClient,
    });

    expect(rows.find((row) => row.model === "gpt-5.5")).toMatchObject({
      selectable: true,
      catalogProvenance: "models-dev-archive",
    });
  });
});
