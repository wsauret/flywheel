import { describe, expect, test } from "bun:test";
import { normalizeAuthProfile } from "../../../../../src/infra/providers/auth/auth-profile-normalization.js";
import { AuthProfileStore } from "../../../../../src/infra/providers/auth/store/auth-profile-store.js";
import { readProviderModelPreferences } from "../../../../../src/infra/providers/auth/provider-models/provider-model-preference-store.js";
import type { CredentialProvider } from "../../../../../src/infra/providers/auth/provider-account.js";
import type { AccessProviderDefinition } from "../../../../../src/infra/providers/llm/access/access-provider.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

/** A provider that declares one conversion in each phase and records when each runs. */
function converting(id: string, order: string[]): AccessProviderDefinition {
  return {
    id, displayName: id, shortName: id, billing: "subscription", rank: 1, configHints: [], catalogId: undefined, cli: { name: id },
    auth: { kind: "api_key", statusRank: 1 },
    profileConversions: [
      { phase: "after-decode", convert: async () => { order.push(`${id} after`); } },
      { phase: "before-decode", convert: async () => { order.push(`${id} before`); } },
    ],
  };
}

describe("auth profile normalization", () => {
  test("moves Off to configured and saved providers before discovery, not to future logins", async () => {
    const access = await new AuthProfileStore(temporaryDirectory("auth-normalization-")).create("work");
    const definitions: CredentialProvider[] = [
      { id: "disabled", billing: "subscription", auth: { kind: "oauth", credentialId: "old_slot" } },
      { id: "keyless", billing: "metered", auth: { kind: "none", lineage: "endpoint" } },
      { id: "external", billing: "subscription", auth: { kind: "external", accounts: () => [{ accountId: "id", identity: "user", configDir: "login" }] } },
      { id: "empty", billing: "subscription", auth: { kind: "api_key" } },
      { id: "future", billing: "metered", auth: { kind: "api_key" } },
    ];
    const auth = { old_slot: [{ id: "first", identity: "user", lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "token", expires: 1 } }], empty: [] };
    access.writeFile("auth.json", JSON.stringify(auth));
    access.writeFile("model-preferences.json", JSON.stringify({
      version: 4, autoEnableNewModels: false, accounts: [{ account: { kind: "singleton", providerId: "absent" }, disabled: ["saved"] }],
    }));
    const normalize = () => normalizeAuthProfile(access.authDirectory, (id) => id === "future" ? "metered" : "subscription", ["old_slot", "empty", "future"], definitions);
    try {
      await normalize();
      const expected = new Set(["absent", "disabled", "external", "keyless"]);
      expect(readProviderModelPreferences(access, new Map()).manualProviders).toEqual(expected);
      access.writeFile("auth.json", JSON.stringify({ ...auth, future: { type: "api_key", key: "key", lineageId: crypto.randomUUID() } }));
      await normalize();
      expect(readProviderModelPreferences(access, new Map()).manualProviders).toEqual(expected);
    } finally {
      access.close();
    }
  });

  test("runs each installed provider's profile conversions, every pre-decode conversion before the store is decoded and the rest after, by provider id", async () => {
    const access = await new AuthProfileStore(temporaryDirectory("auth-normalization-")).create("work");
    const directory = access.authDirectory;
    access.close();
    const order: string[] = [];

    await normalizeAuthProfile(directory, () => "metered", [], [converting("b_provider", order), converting("a_provider", order)]);

    expect(order).toEqual(["a_provider before", "b_provider before", "a_provider after", "b_provider after"]);
  });
});
