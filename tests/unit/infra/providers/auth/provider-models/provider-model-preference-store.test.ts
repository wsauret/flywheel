import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuthProfileStore } from "../../../../../../src/infra/providers/auth/store/auth-profile-store.js";
import { deselectAllProviderModels, loadAndMigrateProviderModelPreferences, providerModelPreferencesRevision, readProviderModelPreferences, setProviderAutoEnableNewModels, setProviderFreeRoutePreference, setProviderModelPreference } from "../../../../../../src/infra/providers/auth/provider-models/provider-model-preference-store.js";
import { authStoreRevision } from "../../../../../../src/infra/providers/auth/store/auth-store.js";
import { authDir } from "../../../../../../src/infra/platform/files/paths.js";
import { accessProviderAccountKey } from "../../../../../../src/infra/providers/auth/provider-account.js";
import { groupedOfferingIndex } from "../../../../../../src/infra/providers/llm/catalog/model-catalog-resolution.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

const aliases = groupedOfferingIndex([{
  modelId: "claude-fable-5.1",
  offerings: [
    { wireModelId: "anthropic/claude-fable-5-1", metadata: null, dataUse: "standard" },
    { wireModelId: "claude-fable-5-1-contributor", metadata: null, dataUse: "contributor" },
  ],
}]);
const datedAliases = groupedOfferingIndex([{
  modelId: "claude-opus-4.6",
  offerings: [
    { wireModelId: "claude-opus-4-6-20260101", metadata: null, dataUse: "standard" },
    { wireModelId: "claude-opus-4-6-2026-02-01", metadata: null, dataUse: "standard" },
  ],
}]);

describe("provider model preference store", () => {
  test.each([4, 5])("imports the unversioned v%i file once and leaves the running build's choices intact", async (version) => {
    const access = await new AuthProfileStore(temporaryDirectory("model-preferences-overlap-")).create("work");
    const account = { kind: "singleton", providerId: "openrouter" } as const;
    const policy = version === 4 ? {} : { manualProviders: [] };
    const saved = `${JSON.stringify({ version, ...policy, accounts: [{ account, disabled: ["old"] }] }, null, 2)}\n`;
    const load = (mode: "read-only" | "persist") => loadAndMigrateProviderModelPreferences(access, "same", [account], () => "same", new Map(), mode);
    const revision = () => ({ auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });
    try {
      access.writeFile("model-preferences.json", saved);
      const initial = revision();
      const preview = await load("read-only");
      expect(preview?.accounts.get(accessProviderAccountKey(account))?.disabled).toEqual(new Set(["old"]));
      expect(access.readFile("model-preferences-v5.json", 4096)).toBeUndefined();
      expect(await load("persist")).toEqual(preview);
      expect(access.readFile("model-preferences.json", 4096)?.toString()).toBe(saved);
      const published = revision();
      expect(published.preferences).not.toBe(initial.preferences);
      await expect(setProviderModelPreference(access, account, "old", "default", [account], initial)).rejects.toThrow("inputs changed");
      access.writeFile("model-preferences.json", saved.replace('"old"', '"older-edit"'));
      expect(revision()).toEqual(published);
      expect(await load("persist")).toEqual(preview);

      await setProviderModelPreference(access, account, "old", "default", [account], published);
      expect((await load("persist"))?.accounts.size).toBe(0);
      expect(access.readFile("model-preferences.json", 4096)?.toString()).toBe(saved.replace('"old"', '"older-edit"'));
      access.writeFile("model-preferences-v5.json", "{");
      await expect(load("persist")).rejects.toThrow("model-preferences-v5.json is malformed");
      expect(access.readFile("model-preferences-v5.json", 4096)?.toString()).toBe("{");
    } finally {
      access.close();
    }
  });

  test("refuses malformed UTF-8 in an account id without importing older choices or rewriting the file", async () => {
    const access = await new AuthProfileStore(temporaryDirectory("invalid-preferences-")).create("work");
    const file = join(access.authDirectory, "model-preferences-v5.json");
    const account = { kind: "subscription", providerId: "chatgpt", instanceId: "primary" };
    const bytes = Buffer.from(JSON.stringify({ version: 5, manualProviders: [], accounts: [{ account, disabled: ["model"] }] }));
    bytes[bytes.indexOf("primary")] = 255;
    try {
      access.writeFile("model-preferences.json", JSON.stringify({ version: 4, accounts: [] }));
      writeFileSync(file, bytes);
      for (const mode of ["read-only", "persist"] as const) {
        await expect(loadAndMigrateProviderModelPreferences(access, "same", [], () => "same", new Map(), mode)).rejects.toThrow("model-preferences-v5.json is malformed");
        expect(readFileSync(file)).toEqual(bytes);
      }
    } finally {
      access.close();
    }
  });

  test("persists canonical deterministic deltas and an empty store after the last reset", async () => {
    const root = temporaryDirectory("model-preferences-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const accounts = [
      { kind: "singleton" as const, providerId: "openai_api" },
      { kind: "singleton" as const, providerId: "anthropic_api" },
    ];
    await setProviderModelPreference(access, accounts[0]!, " GPT-5 ", "enabled", accounts, { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });
    await setProviderModelPreference(access, accounts[1]!, "Claude-Opus-4-6", "disabled", accounts, { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });
    const path = join(authDir(root, "work"), "model-preferences-v5.json");
    expect(readFileSync(path, "utf8")).toBe('{\n  "version": 5,\n  "manualProviders": [],\n  "accounts": [\n    {\n      "account": {\n        "kind": "singleton",\n        "providerId": "anthropic_api"\n      },\n      "disabled": [\n        "claude-opus-4.6"\n      ]\n    },\n    {\n      "account": {\n        "kind": "singleton",\n        "providerId": "openai_api"\n      },\n      "enabled": [\n        "gpt-5"\n      ]\n    }\n  ]\n}\n');
    await setProviderModelPreference(access, accounts[0]!, "gpt-5", "default", accounts, { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });
    await setProviderModelPreference(access, accounts[1]!, "claude-opus-4-6", "default", accounts, { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ version: 5, manualProviders: [], accounts: [] });
    access.close();
  });

  test("migrates v2 with free routes off and persists the preference per exact account", async () => {
    const root = temporaryDirectory("model-preferences-free-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const path = join(authDir(root, "work"), "model-preferences.json");
    const openrouter = { kind: "singleton" as const, providerId: "openrouter" };
    const openai = { kind: "singleton" as const, providerId: "openai_api" };
    const accounts = [openrouter, openai];
    writeFileSync(path, '{"version":2,"accounts":[{"account":{"kind":"singleton","providerId":"openrouter"},"disabled":["model"]}]}');

    const migrated = await loadAndMigrateProviderModelPreferences(access, "same", accounts, () => "same", new Map());
    expect(migrated?.accounts.get(accessProviderAccountKey(openrouter))?.preferFreeRoutes).toBe(false);
    expect(readFileSync(join(access.authDirectory, "model-preferences-v5.json"), "utf8")).toContain('"version": 5');

    await setProviderFreeRoutePreference(access, openrouter, true, accounts, { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });
    const preferences = readProviderModelPreferences(access, new Map());
    expect(preferences.accounts.get(accessProviderAccountKey(openrouter))?.preferFreeRoutes).toBe(true);
    expect(preferences.accounts.get(accessProviderAccountKey(openai))).toBeUndefined();
    access.close();
  });

  test("migrates v3 with automatic additions on and preserves explicit deselections", async () => {
    const root = temporaryDirectory("model-preferences-v3-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const account = { kind: "singleton" as const, providerId: "openai_api" };
    const path = join(authDir(root, "work"), "model-preferences.json");
    writeFileSync(path, '{"version":3,"accounts":[{"account":{"kind":"singleton","providerId":"openai_api"},"disabled":["gpt-5-mini"]}]}');

    const migrated = await loadAndMigrateProviderModelPreferences(access, "same", [account], () => "same", new Map());

    expect(migrated?.accounts.get(accessProviderAccountKey(account))).toMatchObject({
      disabled: new Set(["gpt-5-mini"]),
    });
    expect(migrated?.manualProviders).toEqual(new Set());
    expect(readFileSync(join(access.authDirectory, "model-preferences-v5.json"), "utf8")).toContain('"version": 5');
    access.close();
  });

  test("round-trips a free-route preference without model deltas", async () => {
    const root = temporaryDirectory("model-preferences-free-only-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const account = { kind: "singleton" as const, providerId: "openrouter" };
    const accounts = [account];

    await setProviderFreeRoutePreference(access, account, true, accounts, { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });
    expect(readProviderModelPreferences(access, new Map()).accounts.get(accessProviderAccountKey(account))).toMatchObject({
      enabled: new Set(),
      disabled: new Set(),
      preferFreeRoutes: true,
    });
    await loadAndMigrateProviderModelPreferences(access, authStoreRevision(access), accounts, () => authStoreRevision(access), new Map());
    await setProviderFreeRoutePreference(access, account, false, accounts, { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });
    expect(readProviderModelPreferences(access, new Map()).accounts.size).toBe(0);
    access.close();
  });

  test("a write before v4 migration keeps Off for other providers and preserves choices outside the catalog", async () => {
    const access = await new AuthProfileStore(temporaryDirectory("model-preferences-v4-")).create("work");
    const account = { kind: "singleton", providerId: "openrouter" } as const;
    const other = { kind: "subscription", providerId: "chatgpt", instanceId: "primary" } as const;
    const accounts = [account, other];
    const bytes = JSON.stringify({ version: 4, autoEnableNewModels: false, accounts: [
      { account, enabled: ["away"], disabled: ["old"], preferFreeRoutes: true },
      { account: { kind: "singleton", providerId: "previous" }, disabled: ["model"] },
    ] });
    access.writeFile("model-preferences.json", bytes);
    const revision = providerModelPreferencesRevision(access);
    const preview = await loadAndMigrateProviderModelPreferences(access, "same", [...accounts, { kind: "singleton", providerId: "disabled" }], () => "same", new Map(), "read-only");
    expect(preview?.manualProviders).toEqual(new Set(["openrouter", "chatgpt", "previous", "disabled"]));
    const expected = { auth: authStoreRevision(access), preferences: revision, migration: preview };
    expect(providerModelPreferencesRevision(access)).toBe(expected.preferences);
    const catalogs = new Map(accounts.map((target) => [accessProviderAccountKey(target), { account: target, effectiveModelIds: [], catalogModelIds: ["current"] }]));
    await setProviderAutoEnableNewModels(access, "openrouter", true, catalogs, accounts, expected);
    await expect(setProviderAutoEnableNewModels(access, "openrouter", false, catalogs, accounts, expected)).rejects.toThrow("inputs changed");
    const preferences = readProviderModelPreferences(access, new Map());
    expect(preferences.manualProviders).toEqual(new Set(["chatgpt", "previous", "disabled"]));
    expect(preferences.accounts.has(accessProviderAccountKey(other))).toBe(false);
    expect(preferences.accounts.get(accessProviderAccountKey(account))).toEqual({
      account, enabled: new Set(["away"]), disabled: new Set(["old", "current"]), preferFreeRoutes: true,
    });
    access.close();
  });

  test("saves Off without model choices and removes the final override on returning to On", async () => {
    const access = await new AuthProfileStore(temporaryDirectory("model-preferences-sparse-")).create("work");
    const account = { kind: "singleton", providerId: "openrouter" } as const;
    const accounts = [account];
    const catalogs = new Map([[accessProviderAccountKey(account), { account, effectiveModelIds: [], catalogModelIds: [] }]]);
    const expected = () => ({ auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });
    const absent = expected();
    await setProviderAutoEnableNewModels(access, account.providerId, false, catalogs, accounts, absent);
    expect(readProviderModelPreferences(access, new Map()).manualProviders).toEqual(new Set(["openrouter"]));
    await setProviderAutoEnableNewModels(access, account.providerId, true, catalogs, accounts, expected());
    expect(readProviderModelPreferences(access, new Map())).toEqual({ manualProviders: new Set(), accounts: new Map() });
    access.close();
  });

  test("automatic additions preserve current checks when the policy changes", async () => {
    const root = temporaryDirectory("model-preferences-auto-enable-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const account = { kind: "singleton" as const, providerId: "openai_api" };
    const accounts = [account];

    await setProviderAutoEnableNewModels(
      access,
      account.providerId,
      false,
      new Map([[accessProviderAccountKey(account), { account, effectiveModelIds: ["gpt-5"], catalogModelIds: ["gpt-5", "gpt-5-mini"] }]]),
      accounts,
      { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) },
    );
    expect(readProviderModelPreferences(access, new Map()).accounts.get(accessProviderAccountKey(account))).toMatchObject({
      enabled: new Set(["gpt-5"]),
      disabled: new Set(["gpt-5-mini"]),
    });
    expect(readProviderModelPreferences(access, new Map()).manualProviders).toEqual(new Set([account.providerId]));

    await setProviderAutoEnableNewModels(
      access,
      account.providerId,
      true,
      new Map([[accessProviderAccountKey(account), { account, effectiveModelIds: ["gpt-5"], catalogModelIds: ["gpt-5", "gpt-5-mini"] }]]),
      accounts,
      { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) },
    );
    expect(readProviderModelPreferences(access, new Map()).accounts.get(accessProviderAccountKey(account))).toMatchObject({
      enabled: new Set(),
      disabled: new Set(["gpt-5-mini"]),
    });
    expect(readProviderModelPreferences(access, new Map()).manualProviders).toEqual(new Set());
    access.close();
  });

  test("normalizes persisted offering aliases with canonical then disabled conflict precedence", async () => {
    const root = temporaryDirectory("model-preferences-aliases-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const path = join(authDir(root, "work"), "model-preferences.json");
    writeFileSync(path, '{"version":2,"accounts":[{"account":{"kind":"singleton","providerId":"anthropic_api"},"disabled":["claude-fable-5-1"]}]}');
    expect(readProviderModelPreferences(access, new Map([[accessProviderAccountKey({ kind: "singleton", providerId: "anthropic_api" }), aliases]])).accounts.values().next().value?.disabled).toEqual(new Set(["claude-fable-5.1"]));
    const account = { kind: "singleton" as const, providerId: "anthropic_api" };
    const indexes = new Map([[accessProviderAccountKey(account), aliases]]);
    await loadAndMigrateProviderModelPreferences(access, "same", [account], () => "same", indexes);
    expect(readFileSync(join(access.authDirectory, "model-preferences-v5.json"), "utf8")).toContain('"claude-fable-5.1"');
    expect(readFileSync(join(access.authDirectory, "model-preferences-v5.json"), "utf8")).not.toContain('"claude-fable-5-1"');

    access.removeFile("model-preferences-v5.json");
    writeFileSync(path, '{"version":2,"accounts":[{"account":{"kind":"singleton","providerId":"anthropic_api"},"enabled":["claude-fable-5-1"],"disabled":["anthropic/claude-fable-5-1"]}]}');
    expect(readProviderModelPreferences(access, indexes).accounts.get(accessProviderAccountKey(account))).toMatchObject({
      enabled: new Set(),
      disabled: new Set(["claude-fable-5.1"]),
    });
    writeFileSync(path, '{"version":2,"accounts":[{"account":{"kind":"singleton","providerId":"anthropic_api"},"enabled":["claude-fable-5.1"],"disabled":["claude-fable-5-1-contributor"]}]}');
    expect(readProviderModelPreferences(access, indexes).accounts.get(accessProviderAccountKey(account))).toMatchObject({
      enabled: new Set(["claude-fable-5.1"]),
      disabled: new Set(),
    });
    access.close();
  });

  test("migrates OpenCode Go choices saved under a free wire so each keeps the route it chose", async () => {
    const root = temporaryDirectory("model-preferences-free-wire-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const account = { kind: "subscription" as const, providerId: "opencode_go", instanceId: "go" };
    const key = accessProviderAccountKey(account);
    const freeRouteModel = (modelId: string) => ({ modelId, offerings: [
      { wireModelId: modelId, metadata: null, dataUse: "standard" as const },
      { wireModelId: `${modelId}-free`, metadata: null, dataUse: "standard" as const, routeKind: "free" as const },
    ] });
    const indexes = new Map([[key, groupedOfferingIndex([
      { modelId: "beam-1.0-501b-a23b", offerings: [{ wireModelId: "beam-free", metadata: null, dataUse: "standard" }] },
      freeRouteModel("minimax-m3.1-flash"),
      freeRouteModel("glm-5.2"),
    ])]]);
    const path = join(authDir(root, "work"), "model-preferences.json");
    writeFileSync(path, '{"version":4,"accounts":[{"account":{"kind":"subscription","providerId":"opencode_go","instanceId":"go"},"enabled":["beam-free","minimax-m3.1-flash-free"],"disabled":["glm-5.2-free"]}]}');

    const migrated = await loadAndMigrateProviderModelPreferences(access, "same", [account], () => "same", indexes);

    // The free-only wire names its model, the enabled free route keeps serving free, and the disabled free route never disabled the paid wire.
    expect(migrated?.accounts.get(key)).toEqual({ account, enabled: new Set(["beam-1.0-501b-a23b", "minimax-m3.1-flash"]), disabled: new Set(), preferFreeRoutes: true });
    expect(readFileSync(join(access.authDirectory, "model-preferences-v5.json"), "utf8")).not.toMatch(/-free/);
    expect(readProviderModelPreferences(access, indexes).accounts.get(key)).toEqual(migrated?.accounts.get(key));
    access.close();
  });

  test("drops an account whose only saved choice disabled a free route", async () => {
    const root = temporaryDirectory("model-preferences-free-wire-only-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const account = { kind: "subscription" as const, providerId: "opencode_go", instanceId: "go" };
    const key = accessProviderAccountKey(account);
    const indexes = new Map([[key, groupedOfferingIndex([{ modelId: "minimax-m3.1-flash", offerings: [
      { wireModelId: "minimax-m3.1-flash", metadata: null, dataUse: "standard" },
      { wireModelId: "minimax-m3.1-flash-free", metadata: null, dataUse: "standard", routeKind: "free" },
    ] }])]]);
    const path = join(authDir(root, "work"), "model-preferences.json");
    writeFileSync(path, '{"version":4,"accounts":[{"account":{"kind":"subscription","providerId":"opencode_go","instanceId":"go"},"disabled":["minimax-m3.1-flash-free"]}]}');

    const migrated = await loadAndMigrateProviderModelPreferences(access, "same", [account], () => "same", indexes);

    expect(migrated?.accounts.has(key)).toBe(false);
    expect(readProviderModelPreferences(access, indexes).accounts.size).toBe(0);
    access.close();
  });

  test("migrates dated v2 preferences to the undated canonical identity", async () => {
    const root = temporaryDirectory("model-preferences-dated-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const account = { kind: "singleton" as const, providerId: "anthropic_api" };
    const key = accessProviderAccountKey(account);
    const indexes = new Map([[key, datedAliases]]);
    const path = join(authDir(root, "work"), "model-preferences.json");
    writeFileSync(path, '{"version":2,"accounts":[{"account":{"kind":"singleton","providerId":"anthropic_api"},"enabled":["claude-opus-4-6-20260101"],"disabled":["claude-opus-4-6-2026-02-01"]}]}');

    const migrated = await loadAndMigrateProviderModelPreferences(access, "same", [account], () => "same", indexes);

    expect(migrated?.accounts.get(key)).toMatchObject({ enabled: new Set(), disabled: new Set(["claude-opus-4.6"]) });
    expect(readFileSync(join(access.authDirectory, "model-preferences-v5.json"), "utf8")).toContain('"claude-opus-4.6"');
    expect(readFileSync(join(access.authDirectory, "model-preferences-v5.json"), "utf8")).not.toMatch(/20260101|2026-02-01/);

    access.removeFile("model-preferences-v5.json");
    const readOnlyBytes = '{"version":2,"accounts":[{"account":{"kind":"singleton","providerId":"anthropic_api"},"enabled":["claude-opus-4.6"],"disabled":["claude-opus-4-6-20260201"]}]}';
    writeFileSync(path, readOnlyBytes);
    const readOnly = await loadAndMigrateProviderModelPreferences(access, "same", [account], () => "same", indexes, "read-only");
    expect(readOnly?.accounts.get(key)).toMatchObject({ enabled: new Set(["claude-opus-4.6"]), disabled: new Set() });
    expect(readFileSync(path, "utf8")).toBe(readOnlyBytes);
    access.close();
  });

  test.each([
    '{"version":1,"providers":{"openai_api":{"enabled":["gpt-5"],"disabled":["gpt-5"]}}}',
    '{"version":4,"autoEnableNewModels":true,"accounts":[]}',
    '{"version":5,"manualProviders":["openrouter","openrouter"],"accounts":[]}',
    '{"version":5,"manualProviders":["bad id"],"accounts":[]}',
    '{"version":5,"manualProviders":[42],"accounts":[]}',
    '{"version":5,"autoEnableNewModels":false,"accounts":[]}',
    '{"version":5,"accounts":[]}',
  ])("rejects malformed state without changing its bytes: %s", async (malformed) => {
    const root = temporaryDirectory("model-preferences-malformed-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const path = join(authDir(root, "work"), "model-preferences.json");
    writeFileSync(path, malformed);
    expect(() => readProviderModelPreferences(access, new Map())).toThrow();
    await expect(setProviderModelPreference(access, "openai_api", "gpt-5", "default", [{ kind: "singleton", providerId: "openai_api" }], { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) })).rejects.toThrow();
    expect(readFileSync(path, "utf8")).toBe(malformed);
    expect(access.readFile("model-preferences-v5.json", 4096)).toBeUndefined();
    access.close();
  });

  test("rejects auth and preference races without changing preference bytes", async () => {
    const root = temporaryDirectory("model-preferences-race-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const account = { kind: "singleton" as const, providerId: "openai_api" };
    const expectedPreferenceRevision = providerModelPreferencesRevision(access);

    await expect(setProviderModelPreference(access, account, "gpt-5", "enabled", [account], { auth: "prepared-auth", preferences: expectedPreferenceRevision })).rejects.toThrow("changed during provider-model preference mutation");
    expect(providerModelPreferencesRevision(access)).toBe(expectedPreferenceRevision);

    await expect(setProviderModelPreference(access, account, "gpt-5", "enabled", [account], { auth: authStoreRevision(access), preferences: "stale-preference" })).rejects.toThrow("changed during provider-model preference mutation");
    expect(providerModelPreferencesRevision(access)).toBe(expectedPreferenceRevision);
    access.close();
  });

  test("adds the complete current catalog without forgetting off-catalog choices", async () => {
    const root = temporaryDirectory("model-preferences-clear-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const selected = { kind: "singleton" as const, providerId: "openai_api" };
    const other = { kind: "singleton" as const, providerId: "anthropic_api" };
    const accounts = [selected, other];
    await setProviderModelPreference(access, selected, "gpt-4.1", "disabled", accounts, { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });
    await setProviderModelPreference(access, other, "claude-opus-4-6", "enabled", accounts, { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });

    await deselectAllProviderModels(access, selected, ["gpt-5-mini", " GPT-5 "], accounts, { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });

    const preferences = readProviderModelPreferences(access, new Map());
    expect(preferences.accounts.get(accessProviderAccountKey(selected))).toMatchObject({ enabled: new Set(), disabled: new Set(["gpt-4.1", "gpt-5", "gpt-5-mini"]) });
    expect(preferences.accounts.get(accessProviderAccountKey(other))?.enabled).toEqual(new Set(["claude-opus-4.6"]));
    access.close();
  });

  test("migrates one legacy subscription delta to every current account", async () => {
    const root = temporaryDirectory("model-preferences-migrate-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const path = join(authDir(root, "work"), "model-preferences.json");
    writeFileSync(path, '{"version":1,"providers":{"chatgpt":{"disabled":["gpt-5"]}}}');
    const accounts = [
      { kind: "subscription" as const, providerId: "chatgpt", instanceId: "first" },
      { kind: "subscription" as const, providerId: "chatgpt", instanceId: "second" },
    ];
    const migrated = await loadAndMigrateProviderModelPreferences(access, "same", accounts, () => "same", new Map());
    expect([...migrated!.accounts.keys()]).toEqual(accounts.map(accessProviderAccountKey));
    expect(readFileSync(join(access.authDirectory, "model-preferences-v5.json"), "utf8")).toContain('"version": 5');
    access.close();
  });

  test.each([
    ["legacy", '{"version":1,"providers":{"chatgpt":{"disabled":["gpt-5"]}}}'],
    ["noncanonical", '{"version":2,"accounts":[{"account":{"kind":"singleton","providerId":"anthropic_api"},"disabled":["claude-fable-5-1"]}]}'],
  ])("decodes %s preferences without changing access-only bytes", async (_name, bytes) => {
    const root = temporaryDirectory("model-preferences-read-only-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const path = join(authDir(root, "work"), "model-preferences.json");
    writeFileSync(path, bytes);
    const account = bytes.includes("chatgpt")
      ? { kind: "subscription" as const, providerId: "chatgpt", instanceId: "first" }
      : { kind: "singleton" as const, providerId: "anthropic_api" };
    const indexes = new Map([[accessProviderAccountKey(account), aliases]]);

    const preferences = await loadAndMigrateProviderModelPreferences(access, "same", [account], () => "same", indexes, "read-only");

    expect(preferences?.accounts.get(accessProviderAccountKey(account))?.disabled).toEqual(new Set([bytes.includes("chatgpt") ? "gpt-5" : "claude-fable-5.1"]));
    expect(readFileSync(path, "utf8")).toBe(bytes);
    access.close();
  });

  test("every write keeps the choices of an account that is not current now, such as one that discovery did not find", async () => {
    const root = temporaryDirectory("model-preferences-absent-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const discovered = { kind: "subscription" as const, providerId: "claude_agent_sdk", instanceId: "uuid-person" };
    const other = { kind: "singleton" as const, providerId: "openai_api" };
    const both = [discovered, other];
    await setProviderModelPreference(access, discovered, "claude-opus-4-6", "disabled", both, { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) });
    const writes = [
      () => setProviderModelPreference(access, other, "gpt-5", "enabled", [other], { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) }),
      () => deselectAllProviderModels(access, other, ["gpt-5.1"], [other], { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) }),
      () => setProviderFreeRoutePreference(access, other, true, [other], { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) }),
      () => setProviderAutoEnableNewModels(access, other.providerId, false, new Map([[accessProviderAccountKey(other), { account: other, effectiveModelIds: ["gpt-5"], catalogModelIds: ["gpt-5"] }]]), [other], { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) }),
    ];

    for (const write of writes) {
      await write();
      expect(readProviderModelPreferences(access, new Map()).accounts.get(accessProviderAccountKey(discovered))?.disabled).toEqual(new Set(["claude-opus-4.6"]));
    }
    access.close();
  });

  test("rejects a target absent from current accounts", async () => {
    const root = temporaryDirectory("model-preferences-non-current-");
    const access = await new AuthProfileStore(root).create("work", "Work");
    const current = { kind: "singleton" as const, providerId: "openai_api" };
    const absent = { kind: "singleton" as const, providerId: "anthropic_api" };
    await expect(setProviderModelPreference(access, absent, "claude-opus-4-6", "enabled", [current], { auth: authStoreRevision(access), preferences: providerModelPreferencesRevision(access) })).rejects.toThrow("not a current account");
    expect(readProviderModelPreferences(access, new Map()).accounts.size).toBe(0);
    access.close();
  });
});
