import { expect, test } from "bun:test";
import { roleModelFreshness } from "../../../scripts/role-model-freshness.js";
import type { RawApi } from "../../../src/infra/providers/llm/models/models-document.js";

const astra = { family: "openai", model: "gpt-6.2-astra", effort: "medium" } as const;
const sol = { ...astra, model: "gpt-6.2-sol" };
const defaults = {
  chat: { preferences: [sol, astra] },
  advisor: { preferences: [astra] },
} as const;

function provider(...ids: string[]) {
  return { name: "provider", models: Object.fromEntries(ids.map((id) => [id, { id }])) };
}

test("reports the newest numeric successor once for all roles, including later preferences", () => {
  const verdict = roleModelFreshness({
    openai: provider(sol.model, astra.model, "gpt-6.10-astra", "gpt-6.3-astra"),
  }, defaults);
  expect(verdict.status).toBe("fail");
  expect(verdict.lines).toEqual([
    "openai: gpt-6.2-astra -> gpt-6.10-astra (chat, advisor)",
    expect.stringContaining("Ask the user"),
  ]);
});

test("ignores other providers, product lines, variants and dated snapshots", () => {
  expect(roleModelFreshness({
    openai: provider("gpt-6.2-sol", "gpt-6-2-astra-20261201", "gpt-7-astra-preview", "gpt-8-luna"),
    google: provider("gpt-7-astra"),
  }, defaults).status).toBe("pass");
});

test("blocks when only an older generation is listed or a provider is missing", () => {
  const catalogs: RawApi[] = [{ openai: provider(sol.model, "gpt-6-astra") }, {}];
  for (const catalog of catalogs) {
    const verdict = roleModelFreshness(catalog, defaults);
    expect(verdict.status).toBe("blocked");
    expect(verdict.lines.join(" ")).toContain(astra.model);
  }
});
