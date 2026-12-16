import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createModelsClient } from "../../../../../../src/infra/providers/llm/models/models.js";
import bundledModelsJson from "../../../../../../src/infra/providers/llm/models/models-bundled.txt";
import { admitCurrentModelsDocument } from "../../../../../../src/infra/providers/llm/models/models-document.js";
import { normalizeResolvedCatalogRows } from "../../../../../../src/infra/providers/llm/catalog/model-catalog-resolution.js";
import { combinedModelsDevDocument, combinedModelsDevJson, combinedModelsDevProviders, modelsDevDocument, modelsDevJson } from "../../../../../helpers/model-catalog-fixtures.js";

const ANTHROPIC_JSON = combinedModelsDevJson({ cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75, reasoning: 15 } });
const CATALOG_ROW_LIMIT = 100;
// A current Anthropic model of the bundled snapshot. Each release refreshes the snapshot from models.dev, which
// retires old models, so the tests read one from it rather than naming a model that a refresh can drop.
const bundledAnthropicModels: { readonly [id: string]: { readonly status?: string } } = JSON.parse(bundledModelsJson).providers.anthropic.models;
const BUNDLED_ANTHROPIC_MODEL = Object.entries(bundledAnthropicModels).find(([, model]) => model.status !== "deprecated")![0];

describe("createModelsClient fetch path", () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls: number;
  let tmpDir: string;
  let snapshotFile: string;

  beforeEach(() => {
    fetchCalls = 0;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-models-test-"));
    snapshotFile = path.join(tmpDir, "models.json");
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function mockFetch(respond: (input: string | URL | Request, init?: RequestInit) => Response | Promise<Response>): void {
    const mock = async (input: string | URL | Request, init?: RequestInit) => {
      fetchCalls += 1;
      return respond(input, init);
    };
    globalThis.fetch = Object.assign(mock, { preconnect: originalFetch.preconnect });
  }

  function makeClient() {
    // The byte round trip, large document and malformed response exercise the real Worker.
    return createModelsClient(snapshotFile, async (bytes) => admitCurrentModelsDocument(bytes));
  }

  function heldAdmission() {
    const entered = Promise.withResolvers<AbortSignal>();
    const released = Promise.withResolvers<void>();
    let calls = 0;
    return {
      entered: entered.promise,
      release: () => released.resolve(),
      calls: () => calls,
      run: async (bytes: Uint8Array, signal: AbortSignal) => {
        calls += 1;
        entered.resolve(signal);
        await released.promise;
        return admitCurrentModelsDocument(bytes);
      },
    };
  }

  it("serves the archive until a shared refresh publishes, even when one waiter aborts", async () => {
    const archive = modelsDevJson({ cost: { input: 1, output: 2 } });
    fs.writeFileSync(snapshotFile, archive);
    mockFetch(() => new Response(ANTHROPIC_JSON, { status: 200 }));
    const admission = heldAdmission();
    const client = createModelsClient(snapshotFile, admission.run);

    const first = (client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT))[0];
    expect(client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT)[0]).toBe(first);
    expect(first?.metadata.pricing).toMatchObject({ status: "available", provenance: { source: "models.dev", catalog: "last-known-good" } });
    expect(first).toEqual(expect.objectContaining({
      providerId: "anthropic",
      wireModelId: "claude-3-5-sonnet",
      provenance: "last-known-good",
      metadata: expect.objectContaining({ provider: "anthropic", id: "claude-3-5-sonnet", cost: expect.objectContaining({ input: 1 }) }),
    }));
    expect(fetchCalls).toBe(0);

    const controller = new AbortController();
    const withdrawn = client.refresh(controller.signal).catch((error: unknown) => error);
    const refreshing = client.refresh(new AbortController().signal);
    try {
      expect(await Promise.race([admission.entered.then(() => true), refreshing.then(() => false)])).toBe(true);
      const ownerSignal = await admission.entered;
      controller.abort(new DOMException("view closed", "AbortError"));
      expect(await withdrawn).toMatchObject({ name: "AbortError" });
      expect(ownerSignal.aborted).toBe(false);
      expect(fetchCalls).toBe(1);
      expect(admission.calls()).toBe(1);
      expect(client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT)[0]).toBe(first);
      expect(first?.metadata.cost.input).toBe(1);
      expect(fs.readFileSync(snapshotFile, "utf8")).toBe(archive);
    } finally {
      admission.release();
      await refreshing;
    }
    const second = (client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT))[0];

    expect(second).not.toBe(first);
    expect(second?.metadata.cost.input).toBe(3);
    expect(fetchCalls).toBe(1);
    expect(admission.calls()).toBe(1);
    expect(fs.readFileSync(snapshotFile, "utf8")).toBe(ANTHROPIC_JSON);
    expect(second?.metadata.pricing).toEqual({
      status: "available",
      rateCard: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, reasoning: 15 },
      provenance: { source: "models.dev", catalog: "live", provider: "anthropic", model: "claude-3-5-sonnet" },
    });
    expect(Object.isFrozen(second?.metadata.pricing)).toBe(true);
    expect(Object.isFrozen(second?.metadata.pricing.status === "available" ? second.metadata.pricing.rateCard : undefined)).toBe(true);
  });

  it("rejects persisted models.dev prices with invalid optional rates", async () => {
    for (const cost of [
      { input: 1, output: 2, cache_read: -1 },
      { input: 1, output: 2, cache_write: Number.POSITIVE_INFINITY },
      { input: 1, output: 2, reasoning: Number.NaN },
      { input: 1, output: 2, context_over_200k: { input: -1 } },
      { input: 1, output: 2, tiers: [{ input: -1, tier: { type: "context", size: 272_000 } }] },
    ]) {
      fs.writeFileSync(snapshotFile, combinedModelsDevJson({ cost }));
      const rows = createModelsClient(snapshotFile).getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT);
      expect(rows[0]?.provenance).toBe("bundled");
    }
  });

  it("prices the long-context step from the first models.dev context tier, else from context_over_200k", () => {
    for (const [cost, highContext] of [
      [
        { input: 10, output: 37.5, cache_read: 1, cache_write: 12.5, context_over_200k: { input: 20, output: 75 },
          tiers: [{ input: 20, output: 75, cache_read: 2, cache_write: 25, tier: { type: "context", size: 272_000 } }] },
        { threshold: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 },
      ],
      [
        { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125,
          tiers: [{ input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625, tier: { type: "context", size: 100_000 } }] },
        { threshold: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
      ],
      [
        { input: 0.05, output: 0.2,
          tiers: [
            { input: 9, output: 9, tier: { type: "batch" } },
            { input: 0.2, output: 0.8, tier: { type: "context", size: 256_000 } },
            { input: 0.1, output: 0.4, tier: { type: "context", size: 32_000 } },
          ] },
        { threshold: 32_000, input: 0.1, output: 0.4 },
      ],
      [{ input: 2, output: 12, context_over_200k: { input: 4 } }, { threshold: 200_000, input: 4, output: 12 }],
      [
        { input: 2, output: 12, cache_read: 0.2, context_over_200k: { input: 4, output: 18 }, tiers: [{ input: 9, output: 9, tier: { type: "batch" } }] },
        { threshold: 200_000, input: 4, output: 18, cacheRead: 0.2 },
      ],
    ] as const) {
      fs.writeFileSync(snapshotFile, combinedModelsDevJson({ cost }));
      const metadata = makeClient().getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT)[0]?.metadata;
      expect(metadata?.cost.highContext).toEqual(highContext);
      expect(metadata?.pricing.status === "available" ? metadata.pricing.rateCard.highContext : undefined).toEqual(highContext);
    }
  });

  it("converts a legacy archive in memory without rewriting it, then refreshes to the combined shape", async () => {
    const legacy = modelsDevJson({ cost: { input: 1, output: 2 } });
    const current = combinedModelsDevJson({ cost: { input: 3, output: 4 } });
    fs.writeFileSync(snapshotFile, legacy);
    mockFetch(() => new Response(current, { status: 200 }));
    const client = makeClient();

    expect((client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT))[0]?.canonical)
      .toEqual({ providerId: "anthropic", modelId: "claude-3.5-sonnet" });
    expect(fs.readFileSync(snapshotFile, "utf8")).toBe(legacy);

    await client.refresh(new AbortController().signal);

    expect(JSON.parse(fs.readFileSync(snapshotFile, "utf8"))).toHaveProperty("providers");
    expect((client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT))[0]?.metadata.cost.input).toBe(3);
    const refreshedBytes = fs.readFileSync(snapshotFile);
    const reloaded = createModelsClient(snapshotFile);
    const archived = (reloaded.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT))[0];
    expect(archived).toEqual(expect.objectContaining({
      provenance: "last-known-good",
      canonical: { providerId: "anthropic", modelId: "claude-3.5-sonnet" },
    }));
    expect(archived?.metadata).toMatchObject({
      cost: { input: 3 },
      pricing: { status: "available", provenance: { source: "models.dev", catalog: "last-known-good" } },
    });
    expect(fetchCalls).toBe(1);
    expect(fs.readFileSync(snapshotFile)).toEqual(refreshedBytes);
  });

  it("serves the bundle without a request, then archives the exact non-ASCII refresh bytes", async () => {
    const bytes = new TextEncoder().encode(combinedModelsDevJson({ name: "Claude é漢字", cost: { input: 3, output: 15 } }));
    mockFetch((input, init) => {
      expect(String(input)).toBe("https://models.dev/catalog.json");
      expect(new Headers(init?.headers).get("Accept")).toBe("application/json");
      return new Response(bytes, { status: 200 });
    });
    const client = createModelsClient(snapshotFile);

    expect(client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT)[0]?.provenance).toBe("bundled");
    expect(fetchCalls).toBe(0);
    expect(fs.existsSync(snapshotFile)).toBe(false);

    await client.refresh(new AbortController().signal);

    expect(fs.readFileSync(snapshotFile)).toEqual(Buffer.from(bytes));
    const live = client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT)[0];
    expect(live?.provenance).toBe("live");
    expect(live?.metadata.cost.input).toBe(3);
    expect(client.getProviderCatalog(["provider-1"], CATALOG_ROW_LIMIT)).toHaveLength(1);
    expect(fetchCalls).toBe(1);
  });

  it("settles an aborted refresh and retains the current document after failure", async () => {
    fs.writeFileSync(snapshotFile, modelsDevJson({ cost: { input: 1, output: 2 } }));
    let fetchSettled = false;
    mockFetch(async (_input, init) => {
      try {
        await new Promise<never>((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      } finally {
        fetchSettled = true;
      }
      return new Response();
    });
    const client = makeClient();
    const controller = new AbortController();
    const refreshing = client.refresh(controller.signal);
    controller.abort(new DOMException("runtime disposed", "AbortError"));

    await expect(refreshing).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchSettled).toBe(true);
    expect((client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT))[0]?.metadata.cost.input).toBe(1);

    mockFetch(() => new Response("unavailable", { status: 503 }));
    await client.refresh(new AbortController().signal);
    expect((client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT))[0]?.metadata.cost.input).toBe(1);

    const archive = fs.readFileSync(snapshotFile, "utf8");
    mockFetch(() => new Response(ANTHROPIC_JSON, { status: 200 }));
    const admission = heldAdmission();
    const admittingClient = createModelsClient(snapshotFile, admission.run);
    const admissionController = new AbortController();
    let settled = false;
    const admitting = admittingClient.refresh(admissionController.signal).finally(() => { settled = true; });
    expect(await Promise.race([admission.entered.then(() => true), admitting.then(() => false)])).toBe(true);
    const rejected = admitting.catch((error: unknown) => error);
    const ownerSignal = await admission.entered;
    const withdrawn = new Promise<void>((resolve) => ownerSignal.addEventListener("abort", () => resolve(), { once: true }));
    admissionController.abort(new DOMException("runtime disposed during admission", "AbortError"));
    await withdrawn;
    expect(settled).toBe(false);
    expect(fs.readFileSync(snapshotFile, "utf8")).toBe(archive);
    admission.release();
    expect(await rejected).toMatchObject({ name: "AbortError" });
    expect(fs.readFileSync(snapshotFile, "utf8")).toBe(archive);
    expect(admittingClient.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT)[0]?.metadata.cost.input).toBe(1);
  });

  it("batches exact provider pricing without substituting another provider", async () => {
    const document = modelsDevDocument({ cost: { input: 0, output: 0 } });
    document["provider-1"] = {
      name: "provider-1",
      models: {
        "claude-3-5-sonnet": {
          id: "claude-3-5-sonnet",
          cost: { input: 9, output: 18 },
        },
      },
    };
    mockFetch(() => new Response(JSON.stringify(combinedModelsDevProviders(document)), { status: 200 }));
    const client = makeClient();
    await client.refresh(new AbortController().signal);
    const rows = client.getProviderCatalog(["anthropic", "provider-1"], CATALOG_ROW_LIMIT);
    const result = new Map(rows.map((row) => [`${row.providerId}/${row.wireModelId}`, row]));

    expect(result.get("anthropic/claude-3-5-sonnet")?.metadata).toEqual(expect.objectContaining({
      provider: "anthropic",
      id: "claude-3-5-sonnet",
      cost: expect.objectContaining({ input: 0 }),
    }));
    expect(result.get("provider-1/claude-3-5-sonnet")?.metadata).toEqual(expect.objectContaining({
      provider: "provider-1",
      id: "claude-3-5-sonnet",
      cost: expect.objectContaining({ input: 9 }),
    }));
    expect(fetchCalls).toBe(1);
  });

  it("normalizes only through the row-limit decision boundary", async () => {
    const document = modelsDevDocument({ cost: { input: 0, output: 0 } });
    document["anthropic"] = {
      name: "Anthropic",
      models: Object.fromEntries(Array.from({ length: 20 }, (_, index) => {
        const id = `claude-limit-${index}`;
        return [id, { id, cost: { input: index, output: index } }];
      })),
    };
    mockFetch(() => new Response(JSON.stringify(combinedModelsDevProviders(document)), { status: 200 }));
    const client = makeClient();
    await client.refresh(new AbortController().signal);

    const rows = client.getProviderCatalog(["anthropic"], 3);

    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.wireModelId)).toEqual(["claude-limit-0", "claude-limit-1", "claude-limit-2", "claude-limit-3"]);
    expect(normalizeResolvedCatalogRows(rows.map((row) => ({
      modelId: row.wireModelId,
      wireModelId: row.wireModelId,
      metadata: null,
    })), { responseBytes: 1_000, canonicalRows: 3, modelIdLength: 100, durableBytes: 1_000 })).toEqual({
      kind: "rejected",
      reason: "too-many-rows",
    });
  });

  it("resolves only demanded exact relationships in a large namespace", async () => {
    const document = modelsDevDocument({ cost: { input: 0, output: 0 } });
    document["canonical"] = {
      name: "Canonical",
      models: Object.fromEntries(Array.from({ length: 1_000 }, (_, index) => {
        const id = `exact-${index}`;
        return [id, { id, cost: { input: index, output: index } }];
      })),
    };
    document["gateway"] = {
      name: "Gateway",
      models: {
        first: { id: "canonical/exact-0", cost: { input: 1, output: 1 } },
        second: { id: "canonical/exact-1", cost: { input: 2, output: 2 } },
        unrelated: { id: "canonical/exact-999", cost: { input: 3, output: 3 } },
      },
    };
    mockFetch(() => new Response(JSON.stringify(combinedModelsDevProviders(document)), { status: 200 }));
    const client = makeClient();
    await client.refresh(new AbortController().signal);

    const rows = client.getProviderCatalog(["gateway"], 1);

    expect(rows).toHaveLength(2);
    expect(rows.map(({ canonical }) => canonical)).toEqual([
      { providerId: "canonical", modelId: "exact-0" },
      { providerId: "canonical", modelId: "exact-1" },
    ]);
    expect(rows.some(({ wireModelId }) => wireModelId === "canonical/exact-999")).toBe(false);
  });

  it("falls back to the bundled snapshot on a misshapen document instead of publishing it", async () => {
    const { models, providers } = combinedModelsDevDocument();
    const malformed = { models, providers: { ...providers, anthropic: { name: "Anthropic", models: "not-a-record" } } };
    mockFetch(() => new Response(JSON.stringify(malformed), { status: 200 }));

    const client = createModelsClient(snapshotFile);
    await client.refresh(new AbortController().signal);

    const rows = client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT);
    expect(rows.find((row) => row.wireModelId === BUNDLED_ANTHROPIC_MODEL)?.provenance).toBe("bundled");
    expect(fs.existsSync(snapshotFile)).toBe(false);
  });

  it("serves the bundled snapshot when the fetch fails with no archive, and memoizes it", async () => {
    mockFetch(() => new Response("unavailable", { status: 503 }));
    const client = makeClient();
    await client.refresh(new AbortController().signal);

    const bundled = (client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT)).find((row) => row.wireModelId === BUNDLED_ANTHROPIC_MODEL);
    expect(bundled?.provenance).toBe("bundled");
    expect(bundled?.metadata.provider).toBe("anthropic");
    expect(bundled?.metadata.cost.input).toBeGreaterThan(0);
    expect(bundled?.metadata.pricing.status === "available"
      && bundled.metadata.pricing.provenance.source === "models.dev"
      && bundled.metadata.pricing.provenance.catalog).toBe("bundled");

    // The bundled document is memoized for the client lifetime: no refetch.
    client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT);
    expect(fetchCalls).toBe(1);
  });

  it("normalizes reasoning options and deep-freezes cached model metadata", async () => {
    mockFetch(() => new Response(combinedModelsDevJson({
      cost: { input: 1, output: 2, context_over_200k: { input: 3, output: 4 } },
      modalities: { input: ["text", "image"], output: ["text"] },
      reasoning_options: [
        { type: "toggle" },
        { type: "effort", values: ["none", "minimal", null, "low", "medium", "high", "xhigh", "max"] },
      ],
    }), { status: 200 }));
    const client = makeClient();
    await client.refresh(new AbortController().signal);
    const first = (client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT))[0]!.metadata;
    if (first.cost.highContext === undefined || first.reasoningEfforts === undefined) throw new Error("fixture metadata is incomplete");

    expect(Reflect.set(first.cost, "input", 99)).toBe(false);
    expect(Reflect.set(first.cost.highContext, "input", 99)).toBe(false);
    expect(Reflect.set(first.modalities.input, first.modalities.input.length, "audio")).toBe(false);
    expect(Reflect.set(first.reasoningEfforts, first.reasoningEfforts.length, "max")).toBe(false);

    const later = (client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT))[0]!.metadata;
    expect(later).toBe(first);
    expect(later.cost.input).toBe(1);
    expect(later.cost.highContext?.input).toBe(3);
    expect(later.modalities.input).toEqual(["text", "image"]);
    expect(later.reasoningEfforts).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
  });

  it("keeps prompt and total context limits separate and caps only oversized outputs", async () => {
    const document = modelsDevDocument();
    document.anthropic = { name: "Anthropic", models: {
      both: { id: "both", limit: { input: 105_245, context: 1_048_576, output: 943_718 } },
      context: { id: "context", limit: { context: 1_048_576, output: 128_000 } },
      input: { id: "input", limit: { input: 105_245, output: Number.MAX_SAFE_INTEGER } },
    } };
    mockFetch(() => new Response(JSON.stringify(combinedModelsDevProviders(document))));
    const client = makeClient();
    await client.refresh(new AbortController().signal);
    const rows = client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT);
    expect(rows.map(({ metadata: { id, contextLimit, totalContextLimit, outputLimit } }) =>
      ({ id, contextLimit, totalContextLimit, outputLimit }))).toEqual([
      { id: "both", contextLimit: 105_245, totalContextLimit: 1_048_576, outputLimit: 943_718 },
      { id: "context", contextLimit: 1_048_576, totalContextLimit: 1_048_576, outputLimit: 128_000 },
      { id: "input", contextLimit: 105_245, totalContextLimit: undefined, outputLimit: 2_000_000 },
    ]);
  });

  it("keeps the archive and serves its prices when the refresh document fails admission", async () => {
    fs.writeFileSync(snapshotFile, ANTHROPIC_JSON);
    const failures = {
      empty: "",
      legacy: modelsDevJson({ cost: { input: 9, output: 9 } }),
      extended: JSON.stringify({ ...JSON.parse(ANTHROPIC_JSON), revision: 2 }),
      emptyProvider: JSON.stringify({ anthropic: { name: "Anthropic", models: {} } }),
      invalidProvider: JSON.stringify({ anthropic: { name: "Anthropic", models: "invalid" } }),
      emptyModels: JSON.stringify({ models: {}, providers: modelsDevDocument() }),
      invalidModels: JSON.stringify({ models: "invalid", providers: modelsDevDocument() }),
      mismatchedId: JSON.stringify({ models: { "openai/example": { id: "openai/other" } }, providers: modelsDevDocument() }),
    };
    for (const [reason, body] of Object.entries(failures)) {
      mockFetch(() => new Response(body, { status: 200 }));
      const client = makeClient();
      await client.refresh(new AbortController().signal);
      expect(fs.readFileSync(snapshotFile, "utf8"), reason).toBe(ANTHROPIC_JSON);
      expect(client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT)[0], reason).toMatchObject({
        provenance: "last-known-good", metadata: { cost: { input: 3 } },
      });
    }
  });

  it("admits a realistic 4.8 MiB combined document", async () => {
    const json = combinedModelsDevJson({ description: "x".repeat(Math.floor((4.8 * 1024 * 1024) / 20)) });
    mockFetch(() => new Response(json, { status: 200 }));

    const client = createModelsClient(snapshotFile);
    await client.refresh(new AbortController().signal);
    expect((client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT))[0]?.metadata.provider).toBe("anthropic");
    expect(fs.readFileSync(snapshotFile, "utf8")).toBe(json);
  });

  it("ignores a corrupt archive and serves the bundled snapshot without a fetch", () => {
    fs.writeFileSync(snapshotFile, "{not json");
    mockFetch(() => new Response("unavailable", { status: 503 }));
    const rows = makeClient().getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT);
    expect(rows.find((row) => row.wireModelId === BUNDLED_ANTHROPIC_MODEL)?.provenance).toBe("bundled");
    expect(fetchCalls).toBe(0);
  });

  it("reports provider-catalog provenance through malformed and oversized fallback", async () => {
    const archived = modelsDevDocument();
    archived.anthropic = { id: "anthropic", name: "Anthropic", npm: "@ai-sdk/anthropic", models: {
      archived: { id: "archived" },
    } };
    const archive = JSON.stringify(archived);
    fs.writeFileSync(snapshotFile, archive);
    for (const body of ["{malformed", JSON.stringify({ padding: "x".repeat(8 * 1024 * 1024) })]) {
      mockFetch(() => new Response(body, { status: 200 }));
      const client = makeClient();
      await client.refresh(new AbortController().signal);
      expect(fs.readFileSync(snapshotFile, "utf8")).toBe(archive);
      const rows = client.getProviderCatalog(["anthropic"], CATALOG_ROW_LIMIT);
      expect(rows[0]).toEqual(expect.objectContaining({ wireModelId: "archived", provenance: "last-known-good" }));
    }
  });
});
