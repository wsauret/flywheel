import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthProfileStore, openExistingAuthProfileDirectory, type AuthProfileAccess } from "../../../../../../src/infra/providers/auth/store/auth-profile-store.js";
import { deleteProviderModelCatalog, liveModelRefusals, readSavedProviderModels, recordProviderModelAccess, recordProviderModelRefusal, savedProviderModelIds, writeProviderModelCatalog, writeProviderModelCandidates } from "../../../../../../src/infra/providers/auth/provider-models/provider-model-catalog-store.js";
import { Log } from "../../../../../../src/infra/diagnostics/log.js";
import type { AccessProviderDefinition } from "../../../../../../src/infra/providers/llm/access/access-provider.js";
import type { ModelInfo } from "../../../../../../src/infra/providers/llm/models/models.js";
import type { CatalogCanonicalRow } from "../../../../../../src/infra/providers/model-catalog-rows.js";
import { accessProviderRegistry } from "../../../../../../src/orchestration/config/models/access-provider-registry.js";
import { credentialSlotClassifier } from "../../../../../../src/orchestration/module-contract/module-catalog.js";
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js";
import { TEST_CATALOG_LIMITS } from "../../../../../helpers/model-catalog-fixtures.js";
import { modelInfo } from "../../../../../helpers/model-tier-fixtures.js";
import { catalogProfile } from "../../../../../helpers/catalog-profile.js";

/** A saved model refusal applies for one day. */
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

const roots: string[] = [];
const composition = composeFirstPartyModules();
const definitions = accessProviderRegistry(composition).selection.definitions;
const classifySlot = credentialSlotClassifier(composition);
const catalog = (access: AuthProfileAccess) => catalogProfile(access, definitions, classifySlot);
const readProviderModelCatalog = (...input: Parameters<typeof readSavedProviderModels>) => readSavedProviderModels(...input)?.rows;
const readProviderModelAudit = (...input: Parameters<typeof readSavedProviderModels>) => readSavedProviderModels(...input)?.audit;
const account = { kind: "singleton", providerId: "openai_api" } as const;
const lineage = "fda8ad92-5f10-43eb-bbaa-62079998d98f";
const newerLineage = "eb9c31a9-1059-42cd-a93b-41274c701055";
const row: CatalogCanonicalRow = {
  modelId: "gpt-5.5",
  offerings: [{
    wireModelId: "gpt-5.5-contributor",
    metadata: { wire: "exact" },
    dataUse: "contributor",
    transport: "openai-responses",
    resolvedMetadata: modelInfo("openai", "gpt-5.5", "gpt", 1, 2, "2026-01-01"),
  }],
};

function profile() {
  const root = mkdtempSync(join(tmpdir(), "flywheel-provider-catalog-"));
  roots.push(root);
  return new AuthProfileStore(root).create("default").then((access) => {
    access.writeFile("auth.json", JSON.stringify({
      openai_api: { type: "api_key", key: "test-key", lineageId: lineage },
      supergrok: [{ id: "primary", identity: "test-account", lineageId: lineage, credential: { type: "oauth", access: "test-token", expires: 2_000_000_000_000 } }],
    }));
    return access;
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("provider model catalog store", () => {
  test("round-trips catalog rows and fences reads, writes and deletes by credential lineage", async () => {
    const access = await profile();
    expect(await writeProviderModelCatalog(catalog(access), { account, lineage: newerLineage }, [row], TEST_CATALOG_LIMITS)).toBe(false);
    expect(await writeProviderModelCatalog(catalog(access), { account, lineage }, [row], TEST_CATALOG_LIMITS)).toBe(true);
    expect(readProviderModelCatalog(access, { account, lineage }, TEST_CATALOG_LIMITS)).toEqual([row]);
    expect(readProviderModelCatalog(access, { account, lineage: newerLineage }, TEST_CATALOG_LIMITS)).toBeUndefined();
    const encoded = access.readFile("provider-model-catalogs.json", 4096)!.toString("utf8");
    expect(encoded).not.toContain("credential");
    expect(encoded).not.toContain("test-key");
    expect(encoded).not.toContain("test-token");

    access.writeFile("auth.json", JSON.stringify({ openai_api: { type: "api_key", key: "test-key", lineageId: newerLineage } }));
    expect(await deleteProviderModelCatalog(catalog(access), { account, lineage }, TEST_CATALOG_LIMITS)).toBe(false);
    expect(readProviderModelCatalog(access, { account, lineage }, TEST_CATALOG_LIMITS)).toEqual([row]);
    access.writeFile("auth.json", JSON.stringify({ openai_api: { type: "api_key", key: "test-key", lineageId: lineage } }));
    expect(await deleteProviderModelCatalog(catalog(access), { account, lineage }, TEST_CATALOG_LIMITS)).toBe(true);
    expect(readProviderModelCatalog(access, { account, lineage }, TEST_CATALOG_LIMITS)).toBeUndefined();
    access.close();
  });

  test("loads a row that v0.1.7 saved without the output limit that it invented, and keeps each limit that a source stated", async () => {
    const access = await profile();
    const { providerFields: _none, ...described } = modelInfo("openai", "gpt-5.5", "gpt", 1, 2, "2026-01-01", { outputLimit: 4_096 });
    const saved = (modelId: string, fields: Partial<ModelInfo>): CatalogCanonicalRow => ({ modelId, offerings: [{ wireModelId: modelId, metadata: null, dataUse: "standard", transport: "openai-responses", resolvedMetadata: { ...described, id: modelId, ...fields } }] });
    const rows = [
      saved("invented", { providerFields: ["contextLimit"] }),
      saved("provider-stated", { providerFields: ["contextLimit", "outputLimit"] }),
      saved("catalog-stated", { providerFields: ["contextLimit"], catalogFields: ["outputLimit"] }),
      saved("models-dev", {}),
    ];
    access.writeFile("provider-model-catalogs.json", JSON.stringify({ version: 6, accounts: [{ account, lineage, rows }] }));

    const loaded = readProviderModelCatalog(access, { account, lineage }, { ...TEST_CATALOG_LIMITS, canonicalRows: rows.length });
    expect(loaded?.map(({ modelId, offerings }) => [modelId, offerings[0]?.resolvedMetadata?.outputLimit])).toEqual([
      ["invented", undefined], ["provider-stated", 4_096], ["catalog-stated", 4_096], ["models-dev", 4_096],
    ]);
    access.close();
  });

  test("fences each account of an external login by its own account id, though the login stores nothing", async () => {
    const access = await profile();
    const supergrok = definitions.find(({ id }) => id === "supergrok");
    if (supergrok === undefined) throw new Error("expected the SuperGrok definition");
    const accounts = [
      { accountId: "uuid-a", identity: "a@example.com", configDir: "/scratch/a" },
      { accountId: "uuid-b", identity: "b@example.com", configDir: "/scratch/b" },
    ];
    const external: AccessProviderDefinition = {
      ...supergrok,
      id: "external_login",
      auth: { kind: "external", program: "Example CLI", statusRank: 0, accounts: () => accounts, problems: () => [], observe: () => () => {}, awaitLogin: async () => "declined", loginQuestions: () => [], answerLogin: () => undefined, settleLogin: () => {}, login: () => Promise.reject(new Error("no login")), logout: () => Promise.reject(new Error("no logout")), logoutProfile: () => Promise.reject(new Error("no logout")) },
    };
    const profileView = catalogProfile(access, [external], classifySlot);
    const first = { kind: "subscription", providerId: "external_login", instanceId: "uuid-a" } as const;
    const second = { kind: "subscription", providerId: "external_login", instanceId: "uuid-b" } as const;
    const gone = { kind: "subscription", providerId: "external_login", instanceId: "uuid-c" } as const;

    expect(await writeProviderModelCatalog(profileView, { account: first, lineage: "uuid-a" }, [row], TEST_CATALOG_LIMITS)).toBe(true);
    expect(await writeProviderModelCatalog(profileView, { account: second, lineage: "uuid-a" }, [row], TEST_CATALOG_LIMITS)).toBe(false);
    expect(await writeProviderModelCatalog(profileView, { account: second, lineage: "uuid-b" }, [row], TEST_CATALOG_LIMITS)).toBe(true);
    expect(await writeProviderModelCatalog(profileView, { account: gone, lineage: "uuid-c" }, [row], TEST_CATALOG_LIMITS)).toBe(false);
    expect(readProviderModelCatalog(access, { account: first, lineage: "uuid-a" }, TEST_CATALOG_LIMITS)).toEqual([row]);
    expect(readProviderModelCatalog(access, { account: second, lineage: "uuid-b" }, TEST_CATALOG_LIMITS)).toEqual([row]);
    access.close();
  });

  test("counts a malformed or oversized document, and rows with incomplete metadata or too many models, as absent evidence", async () => {
    const access = await profile();
    const documents = [
      "not json",
      JSON.stringify({ version: 6, accounts: [{ account, lineage, rows: [{ modelId: "x", offerings: [{ wireModelId: "x", metadata: null, dataUse: "standard", resolvedMetadata: null }] }] }] }),
      JSON.stringify({ version: 6, accounts: [{ account, lineage, rows: [{ modelId: "x", offerings: [{ wireModelId: "x", metadata: null, dataUse: "standard", resolvedMetadata: { id: "x" } }] }] }] }),
      JSON.stringify({ version: 6, accounts: [{ account, lineage, rows: Array.from({ length: TEST_CATALOG_LIMITS.canonicalRows + 1 }, (_, index) => ({ modelId: `x-${index}`, offerings: [{ wireModelId: `x-${index}`, metadata: null, dataUse: "standard" }] })) }] }),
    ];
    for (const document of documents) {
      access.writeFile("provider-model-catalogs.json", document);
      expect(readProviderModelCatalog(access, { account, lineage }, TEST_CATALOG_LIMITS)).toBeUndefined();
    }
    access.writeFile("provider-model-catalogs.json", "x".repeat(8 * 1024 * 1024 + 1));
    expect(readProviderModelCatalog(access, { account, lineage }, TEST_CATALOG_LIMITS)).toBeUndefined();
    access.close();
  });

  /** Rows of a build that added a field to the row shape. */
  const newerRows = [{ ...row, addedLater: true }];
  const audit = { candidateIds: ["gpt-5.5"], dueIds: [], outcomes: { "gpt-5.5": "completed" }, generation: 1 } as const;
  const refusals = { "gpt-4.1": { kind: "model", at: 1_000_000 } } as const;
  const neighbor = { kind: "subscription", providerId: "supergrok", instanceId: "primary" } as const;
  const save = (access: AuthProfileAccess, ...accounts: readonly object[]) => access.writeFile("provider-model-catalogs.json", JSON.stringify({ version: 6, accounts }));
  const savedAccounts = (access: AuthProfileAccess): unknown[] => JSON.parse(access.readFile("provider-model-catalogs.json", 4096)?.toString("utf8") ?? "{}").accounts;

  test.each([
    ["rows", newerRows, { rows: undefined, audit, refusals }],
    ["audit", { ...audit, addedLater: true }, { rows: [row], audit: undefined, refusals }],
    ["refusals", { "gpt-4.1": { kind: "added-later", at: 1_000_000 } }, { rows: [row], audit, refusals: {} }],
  ] as const)("reports an unreadable %s part once while it lasts, and reads every other part and account", async (part, unreadable, expected) => {
    const access = await profile();
    using warn = spyOn(Log.create({ service: "provider-model-catalog-store" }), "warn").mockImplementation(() => {});
    const saved = { account, lineage, rows: [row], audit, refusals };
    const readAll = () => [readSavedProviderModels(access, { account, lineage }, TEST_CATALOG_LIMITS), readSavedProviderModels(access, { account: neighbor, lineage }, TEST_CATALOG_LIMITS)];
    save(access, { ...saved, [part]: unreadable }, { ...saved, account: neighbor });
    for (let read = 0; read < 3; read += 1) expect(readAll()).toEqual([expected, { rows: [row], audit, refusals }]);
    expect(savedProviderModelIds(access, TEST_CATALOG_LIMITS)).toEqual(new Set(["gpt-5.5"]));
    expect(warn.mock.calls.map(([, fields]) => fields)).toEqual([{ providerId: "openai_api", part }]);

    save(access, saved);
    readAll();
    save(access, { ...saved, [part]: unreadable });
    readAll();
    expect(warn).toHaveBeenCalledTimes(2);
    access.close();
  });

  test("a write leaves every other entry exactly as the file held it, also one that this build cannot read", async () => {
    const access = await profile();
    const others = [
      { account: neighbor, lineage, rows: newerRows, audit: { addedLater: true }, addedLater: true },
      { account: { kind: "added-later", providerId: "openai_api" }, lineage, rows: [row] },
    ];
    save(access, others[0]!, { account, lineage, rows: [row] }, others[1]!);
    using warn = spyOn(Log.create({ service: "provider-model-catalog-store" }), "warn").mockImplementation(() => {});
    const own = { account, lineage };
    expect(await writeProviderModelCatalog(catalog(access), own, [row], TEST_CATALOG_LIMITS)).toBe(true);
    expect(await writeProviderModelCandidates(catalog(access), own, [row], ["gpt-5.5"], TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelAccess(catalog(access), own, 1, "gpt-5.5", "gpt-5.5", "completed", TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelRefusal(catalog(access), own, "gpt-4.1", refusals["gpt-4.1"], TEST_CATALOG_LIMITS)).toBe(true);
    expect(savedAccounts(access)).toEqual([...others, { ...own, rows: [row], audit, refusals }]);
    expect(await deleteProviderModelCatalog(catalog(access), own, TEST_CATALOG_LIMITS)).toBe(true);
    expect(savedAccounts(access)).toEqual(others);
    expect(warn.mock.calls.map(([, fields]) => fields)).toEqual([{ part: "account", entries: 1 }]);
    access.close();
  });

  test("a write keeps the unreadable parts of its own account that it does not set, and replaces the ones that it sets", async () => {
    const access = await profile();
    using _warn = spyOn(Log.create({ service: "provider-model-catalog-store" }), "warn").mockImplementation(() => {});
    const own = { account, lineage };
    save(access, { ...own, rows: newerRows, audit: { ...audit, dueIds: ["gpt-5.5"], outcomes: {} } });
    expect(await recordProviderModelAccess(catalog(access), own, 1, "gpt-5.5", "gpt-5.5", "completed", TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelRefusal(catalog(access), own, "gpt-4.1", refusals["gpt-4.1"], TEST_CATALOG_LIMITS)).toBe(true);
    expect(savedAccounts(access)).toEqual([{ ...own, rows: newerRows, audit, refusals }]);
    expect(await writeProviderModelCatalog(catalog(access), own, [row], TEST_CATALOG_LIMITS)).toBe(true);
    expect(readSavedProviderModels(access, own, TEST_CATALOG_LIMITS)).toEqual({ rows: [row], audit, refusals });

    save(access, { ...own, rows: newerRows, audit: { addedLater: true }, refusals: { addedLater: true } });
    expect(await writeProviderModelCandidates(catalog(access), own, [row], ["gpt-5.5"], TEST_CATALOG_LIMITS)).toBe(true);
    expect(savedAccounts(access)).toEqual([{ ...own, rows: [row], audit: { ...audit, dueIds: ["gpt-5.5"], outcomes: {} }, refusals: { addedLater: true } }]);
    expect(await recordProviderModelRefusal(catalog(access), own, "gpt-4.1", refusals["gpt-4.1"], TEST_CATALOG_LIMITS)).toBe(true);
    expect(readSavedProviderModels(access, own, TEST_CATALOG_LIMITS)?.refusals).toEqual(refusals);
    access.close();
  });

  test("does not overwrite an unreadable future catalog during a successful refresh", async () => {
    const access = await profile();
    const future = JSON.stringify({ version: 99, accounts: [{ preserved: true }] });
    access.writeFile("provider-model-catalogs.json", future);
    using warn = spyOn(Log.create({ service: "provider-model-catalog-store" }), "warn").mockImplementation(() => {});
    for (let write = 0; write < 3; write += 1) expect(await writeProviderModelCatalog(catalog(access), { account, lineage }, [row], TEST_CATALOG_LIMITS)).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(access.readFile("provider-model-catalogs.json", 4096)?.toString("utf8")).toBe(future);
    access.close();
  });

  test("preserves a valid document that exceeds the contribution durable limit and rejects writes", async () => {
    const access = await profile();
    const document = JSON.stringify({ version: 6, accounts: [{ account, lineage, rows: [row] }] });
    const limits = { ...TEST_CATALOG_LIMITS, durableBytes: Buffer.byteLength(document) - 1 };
    access.writeFile("provider-model-catalogs.json", document);

    expect(readProviderModelCatalog(access, { account, lineage }, limits)).toBeUndefined();
    expect(await writeProviderModelCatalog(catalog(access), { account, lineage }, [row], limits)).toBe(false);
    expect(access.readFile("provider-model-catalogs.json", 4096)?.toString("utf8")).toBe(document);
    access.close();
  });

  test.each([1, 2, 4, 5])("counts a version %d document as empty, and the next listing replaces it", async (version) => {
    const access = await profile();
    access.writeFile("provider-model-catalogs.json", JSON.stringify({ version, accounts: [{ account, lineage, rows: [row] }] }));
    expect(readProviderModelCatalog(access, { account, lineage }, TEST_CATALOG_LIMITS)).toBeUndefined();
    expect(await writeProviderModelCatalog(catalog(access), { account, lineage }, [row], TEST_CATALOG_LIMITS)).toBe(true);
    expect(readProviderModelCatalog(access, { account, lineage }, TEST_CATALOG_LIMITS)).toEqual([row]);
    expect(JSON.parse(access.readFile("provider-model-catalogs.json", 4096)?.toString("utf8") ?? "{}")).toMatchObject({ version: 6 });
    access.close();
  });

  test.each([account, { kind: "subscription", providerId: "supergrok", instanceId: "primary" } as const])("preserves historical outcomes, makes only added candidates without an outcome due, and rechecks successes only on manual audits for %j", async (superGrok) => {
    const access = await profile();
    const ids = ["grok-one", "grok-two"];
    expect(await writeProviderModelCandidates(catalog(access), { account: superGrok, lineage }, [row], ids, TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelAccess(catalog(access), { account: superGrok, lineage }, 1, ids[0]!, ids[0]!, "completed", TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelAccess(catalog(access), { account: superGrok, lineage }, 1, ids[1]!, ids[1]!, "refused", TEST_CATALOG_LIMITS)).toBe(true);
    expect(readProviderModelAudit(access, { account: superGrok, lineage }, TEST_CATALOG_LIMITS)).toMatchObject({ generation: 1, dueIds: [], outcomes: { "grok-one": "completed", "grok-two": "refused" } });
    expect(await writeProviderModelCandidates(catalog(access), { account: superGrok, lineage }, [], ids, TEST_CATALOG_LIMITS)).toBe(true);
    expect(readProviderModelAudit(access, { account: superGrok, lineage }, TEST_CATALOG_LIMITS)?.generation).toBe(1);
    expect(await writeProviderModelCandidates(catalog(access), { account: superGrok, lineage }, [], [...ids, "grok-three"], TEST_CATALOG_LIMITS)).toBe(true);
    expect(readProviderModelAudit(access, { account: superGrok, lineage }, TEST_CATALOG_LIMITS)?.dueIds).toEqual(["grok-three"]);
    expect(await recordProviderModelAccess(catalog(access), { account: superGrok, lineage }, 1, "grok-three", "grok-three", "completed", TEST_CATALOG_LIMITS)).toBe(false);
    // A completed model is not checked again when the basis grows, so a result for it is stale.
    expect(await recordProviderModelAccess(catalog(access), { account: superGrok, lineage }, 2, "grok-one", "grok-one", "completed", TEST_CATALOG_LIMITS)).toBe(false);
    expect(await writeProviderModelCandidates(catalog(access), { account: superGrok, lineage }, [], ["grok-one", "grok-three"], TEST_CATALOG_LIMITS)).toBe(true);
    expect(readProviderModelAudit(access, { account: superGrok, lineage }, TEST_CATALOG_LIMITS)).toMatchObject({ generation: 3, dueIds: ["grok-three"], outcomes: { "grok-two": "refused" } });
    expect(await recordProviderModelAccess(catalog(access), { account: superGrok, lineage }, 2, "grok-three", "grok-three", "completed", TEST_CATALOG_LIMITS)).toBe(false);
    expect(await recordProviderModelAccess(catalog(access), { account: superGrok, lineage }, 3, "grok-three", "grok-three", "completed", TEST_CATALOG_LIMITS)).toBe(true);
    expect(await writeProviderModelCandidates(catalog(access), { account: superGrok, lineage }, [], ["grok-one"], TEST_CATALOG_LIMITS)).toBe(true);
    expect(readProviderModelAudit(access, { account: superGrok, lineage }, TEST_CATALOG_LIMITS)?.dueIds).toEqual([]);
    const reopened = openExistingAuthProfileDirectory(access.authDirectory);
    try {
      expect(readProviderModelAudit(reopened, { account: superGrok, lineage }, TEST_CATALOG_LIMITS)).toMatchObject({ candidateIds: ["grok-one"], dueIds: [], outcomes: { "grok-one": "completed", "grok-two": "refused", "grok-three": "completed" } });
    } finally {
      reopened.close();
    }
    expect(await writeProviderModelCandidates(catalog(access), { account: superGrok, lineage }, [], ids, TEST_CATALOG_LIMITS)).toBe(true);
    expect(readProviderModelAudit(access, { account: superGrok, lineage }, TEST_CATALOG_LIMITS)?.dueIds).toEqual([]);
    expect(await writeProviderModelCandidates(catalog(access), { account: superGrok, lineage }, [], [...ids, "grok-three"], TEST_CATALOG_LIMITS, true)).toBe(true);
    expect(readProviderModelAudit(access, { account: superGrok, lineage }, TEST_CATALOG_LIMITS)?.dueIds).toEqual(["grok-one", "grok-three", "grok-two"]);
    access.close();
  });

  test("saves a served refusal for the current account generation by wire model and keeps it through catalog and audit writes", async () => {
    const access = await profile();
    const at = 1_000_000;
    const window = { kind: "extended-context", contextLimit: 200_000, at } as const;
    expect(await recordProviderModelRefusal(catalog(access), { account, lineage: newerLineage }, "gpt-5.5-contributor", window, TEST_CATALOG_LIMITS)).toBe(false);
    expect(await recordProviderModelRefusal(catalog(access), { account, lineage }, "gpt-5.5-contributor", window, TEST_CATALOG_LIMITS)).toBe(true);
    expect(readSavedProviderModels(access, { account, lineage }, TEST_CATALOG_LIMITS)).toEqual({ rows: undefined, audit: undefined, refusals: { "gpt-5.5-contributor": window } });
    expect(await writeProviderModelCatalog(catalog(access), { account, lineage }, [row], TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelRefusal(catalog(access), { account, lineage }, "gpt-4.1", { kind: "model", at }, TEST_CATALOG_LIMITS)).toBe(true);
    expect(await writeProviderModelCandidates(catalog(access), { account, lineage }, [row], ["gpt-5.5"], TEST_CATALOG_LIMITS)).toBe(true);
    const reopened = openExistingAuthProfileDirectory(access.authDirectory);
    try {
      expect(readSavedProviderModels(reopened, { account, lineage }, TEST_CATALOG_LIMITS)).toMatchObject({ rows: [row], refusals: { "gpt-5.5-contributor": window, "gpt-4.1": { kind: "model", at } } });
    } finally {
      reopened.close();
    }
    expect(await recordProviderModelRefusal(catalog(access), { account, lineage }, "gpt-5.5", { kind: "extended-context", contextLimit: 0, at }, TEST_CATALOG_LIMITS)).toBe(false);
    access.close();
  });

  test("an audit result for a refused model ends the send refusal of its wire model only when the model now passes, and a pass of a model that was never refused keeps its refusal", async () => {
    const access = await profile();
    const at = 1_000_000;
    expect(await writeProviderModelCandidates(catalog(access), { account, lineage }, [], ["refused-model", "served-model"], TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelAccess(catalog(access), { account, lineage }, 1, "refused-model", "refused-wire", "refused", TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelRefusal(catalog(access), { account, lineage }, "refused-wire", { kind: "model", at }, TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelRefusal(catalog(access), { account, lineage }, "served-wire", { kind: "model", at }, TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelAccess(catalog(access), { account, lineage }, 1, "served-model", "served-wire", "completed", TEST_CATALOG_LIMITS)).toBe(true);
    // A completed model that is not due is not checked again, so a result for it is stale.
    expect(await recordProviderModelAccess(catalog(access), { account, lineage }, 1, "served-model", "served-wire", "completed", TEST_CATALOG_LIMITS)).toBe(false);
    expect(Object.keys(readSavedProviderModels(access, { account, lineage }, TEST_CATALOG_LIMITS)?.refusals ?? {}).toSorted()).toEqual(["refused-wire", "served-wire"]);

    expect(await recordProviderModelAccess(catalog(access), { account, lineage }, 1, "refused-model", "refused-wire", "completed", TEST_CATALOG_LIMITS)).toBe(true);
    const recovered = readSavedProviderModels(access, { account, lineage }, TEST_CATALOG_LIMITS);
    expect(recovered).toMatchObject({
      audit: { dueIds: [], outcomes: { "refused-model": "completed", "served-model": "completed" } },
    });
    expect(recovered?.refusals).toEqual({ "served-wire": { kind: "model", at } });

    // A refused extended window of the wire model ends the same way.
    const window = { kind: "extended-context", contextLimit: 200_000, at } as const;
    expect(await writeProviderModelCandidates(catalog(access), { account, lineage }, [], ["refused-model", "served-model", "window-model"], TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelAccess(catalog(access), { account, lineage }, 2, "window-model", "window-wire", "refused", TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelRefusal(catalog(access), { account, lineage }, "window-wire", window, TEST_CATALOG_LIMITS)).toBe(true);
    expect(await recordProviderModelAccess(catalog(access), { account, lineage }, 2, "window-model", "window-wire", "completed", TEST_CATALOG_LIMITS)).toBe(true);
    expect(readSavedProviderModels(access, { account, lineage }, TEST_CATALOG_LIMITS)?.refusals).toEqual({ "served-wire": { kind: "model", at } });
    access.close();
  });

  test("a refusal applies for its lifetime, and a later refusal drops the ones that ended", async () => {
    const access = await profile();
    const at = 5 * ONE_DAY_MS;
    expect(await recordProviderModelRefusal(catalog(access), { account, lineage }, "old", { kind: "model", at }, TEST_CATALOG_LIMITS)).toBe(true);
    const saved = readSavedProviderModels(access, { account, lineage }, TEST_CATALOG_LIMITS)?.refusals ?? {};
    expect(Object.keys(liveModelRefusals(saved, at + ONE_DAY_MS - 1))).toEqual(["old"]);
    expect(liveModelRefusals(saved, at + ONE_DAY_MS)).toEqual({});
    expect(liveModelRefusals(saved, at - ONE_DAY_MS)).toEqual({});
    expect(await recordProviderModelRefusal(catalog(access), { account, lineage }, "new", { kind: "model", at: at + ONE_DAY_MS }, TEST_CATALOG_LIMITS)).toBe(true);
    expect(Object.keys(readSavedProviderModels(access, { account, lineage }, TEST_CATALOG_LIMITS)?.refusals ?? {})).toEqual(["new"]);
    access.close();
  });
});
