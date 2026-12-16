import { expect, test } from "bun:test";
import { deriveProviderModelPreferences, resolveAccountProviderModelPreferences } from "../../../../src/infra/providers/auth/provider-models/provider-model-preferences.js";

test("provider preferences combine exact accounts without applying a sibling's exclusions", () => {
  const catalog = new Set(["alpha", "beta", "gamma"]);
  const curatedDefault = new Set(["alpha", "beta"]);
  const first = resolveAccountProviderModelPreferences(catalog, curatedDefault, { enabled: new Set(["gamma"]), disabled: new Set(["beta"]) }, true);
  const second = resolveAccountProviderModelPreferences(catalog, curatedDefault, { enabled: new Set(), disabled: new Set(["alpha"]) }, true);
  expect(first.effective).toEqual(new Set(["alpha", "gamma"]));
  expect(second.effective).toEqual(new Set(["beta"]));

  const account = { kind: "subscription", providerId: "chatgpt", instanceId: "first" } as const;
  const provider = deriveProviderModelPreferences(new Map([["chatgpt", { catalog, curatedDefault }]]), [
    [account, first],
    [{ ...account, instanceId: "second" }, second],
  ]).get("chatgpt");
  expect(provider?.enabled).toEqual(new Set(["gamma"]));
  expect(provider?.disabled).toEqual(new Set());
  expect(provider?.effective).toEqual(catalog);
});

test("an account can preserve current selections while later catalog models default off", () => {
  const initialCatalog = new Set(["alpha", "beta"]);
  const preference = {
    enabled: new Set(["alpha"]),
    disabled: new Set(["beta"]),
  };

  expect([...resolveAccountProviderModelPreferences(initialCatalog, initialCatalog, preference, false).effective]).toEqual(["alpha"]);
  const expanded = new Set([...initialCatalog, "gamma"]);
  expect(resolveAccountProviderModelPreferences(expanded, expanded, preference, false).effective).toEqual(new Set(["alpha"]));
});
