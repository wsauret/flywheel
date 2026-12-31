import { describe, expect, it } from "bun:test";
import { Redacted } from "effect";
import { openrouterModule } from "../../../../../../src/orchestration/modules/provider-openrouter/module.js";
import { resolveModelCatalog } from "../../../../../../src/infra/providers/llm/catalog/model-catalog-resolution.js";
import { detectModelFamily } from "../../../../../../src/infra/providers/llm/models/model-family.js";
import {
  openRouterModelPricing,
  openRouterModelOutputCap,
  canonicalizeOpenRouterCatalogRow,
  canonicalizeOpenRouterWireId,
} from "../../../../../../src/orchestration/modules/provider-openrouter/model-support.js";
import { isListableRoute } from "../../../../../../src/infra/providers/llm/catalog/provider-model-info.js";
import { googleVertexModule } from "../../../../../../src/orchestration/modules/provider-google-vertex/module.js";

const canonicalizeVertexWireId = googleVertexModule.contributions[0].value.definition.dynamicCatalog.canonicalizeWireId;

/** The OpenRouter-owned metadata that the catalog keeps of one listed row. */
const normalizedMetadata = (fields: { readonly [key: string]: unknown }) => canonicalizeOpenRouterCatalogRow({ id: "vendor/model", ...fields })?.metadata;

describe("OpenRouter catalog resolution", () => {
  it("OpenRouter checks only the exact Flash 1214 endpoint list and keeps standard service when priority disappears", async () => {
    const id = "deepseek/deepseek-v4.1-flash-1214";
    const details = "/api/v1/models/deepseek/deepseek-v4.1-flash-20261214/endpoints";
    const row = { id, links: { details }, supported_parameters: ["tools"], pricing: { prompt: "0.1", completion: "0.2" } };
    const contribution = openrouterModule.contributions[0].value.definition.dynamicCatalog;
    const originalFetch = globalThis.fetch;
    try {
      for (const tier of ["priority", "ultrafast", "failed", "untrusted"]) {
        const urls: string[] = [];
        globalThis.fetch = Object.assign(async (request: string | URL | Request) => {
          const url = String(request);
          urls.push(url);
          if (url.endsWith("/key")) return Response.json({ data: {} });
          if (url.endsWith("/models")) return Response.json({ data: [
            { ...row, links: { details: tier === "untrusted" ? `https://example.com${details}` : details } },
            { ...row, id: `${id}:tee` }, { ...row, id: "deepseek/deepseek-v4.1-flash-1017" },
          ] });
          if (tier === "failed") return new Response(null, { status: 503 });
          return Response.json({ data: { id, endpoints: [{ service_tier: null }, { model_id: id, service_tier: tier }] } });
        }, { preconnect: originalFetch.preconnect });
        const { discovery } = await contribution.fetch({
          credential: { type: "api_key", key: Redacted.make("test") }, signal: AbortSignal.timeout(1000),
          authDir: "/scratch", classifySlot: () => "metered", oauthPersistence: "memory-only",
        });
        const result = resolveModelCatalog({ authenticated: true, live: discovery, canonicalFallback: undefined, contribution });
        if (result.kind !== "catalog") throw new Error("Expected the model list even without endpoint evidence");
        const routes = result.rows.flatMap((entry) => entry.offerings);
        expect(routes).toHaveLength(3);
        expect(routes.filter((route) => route.resolvedMetadata?.fast).map((route) => route.wireModelId)).toEqual(tier === "priority" ? [id] : []);
        expect(urls.toSorted()).toEqual(["https://openrouter.ai/api/v1/key", "https://openrouter.ai/api/v1/models", ...(tier === "untrusted" ? [] : [`https://openrouter.ai${details}`])]);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("refuses a key that the key endpoint refuses, although the public model list answers it", async () => {
    const contribution = openrouterModule.contributions[0].value.definition.dynamicCatalog;
    const originalFetch = globalThis.fetch;
    const listed = async (keyStatus: number) => {
      globalThis.fetch = Object.assign(async (request: string | URL | Request) => String(request).endsWith("/key")
        ? Response.json({ error: { message: "User not found.", code: keyStatus } }, { status: keyStatus })
        : Response.json({ data: [{ id: "openai/gpt-6-luna" }] }), { preconnect: originalFetch.preconnect });
      return (await contribution.fetch({
        credential: { type: "api_key", key: Redacted.make("made-up") }, signal: AbortSignal.timeout(1000),
        authDir: "/scratch", classifySlot: () => "metered", oauthPersistence: "memory-only",
      })).discovery;
    };
    try {
      expect(await listed(401)).toEqual({ kind: "auth-invalid", status: 401 });
      // A key check that fails for another reason says nothing about the key.
      for (const status of [403, 503]) expect((await listed(status)).kind).toBe("rows");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("recognizes slash ids by shape", () => {
    expect(detectModelFamily("anthropic/claude-sonnet-4.5")).toBe("chat-completions");
    expect(detectModelFamily("openai/gpt-4o:free")).toBe("chat-completions");
    expect(detectModelFamily("mystery-model")).toBeNull();
  });

  it("derives one aggregation key while preserving paid and free wire routes", () => {
    expect(canonicalizeOpenRouterCatalogRow({
      id: "anthropic/claude-opus-4.8",
      pricing: { prompt: "1", completion: "2" },
      supported_parameters: ["tools"],
    })).toMatchObject({
      modelId: "claude-opus-4.8",
      wireModelId: "anthropic/claude-opus-4.8",
      metadata: { pricing: { prompt: 1, completion: 2 } },
    });
    expect(canonicalizeOpenRouterCatalogRow({
      id: "anthropic/claude-opus-4.8:free",
      pricing: { prompt: "0", completion: "0" },
      supported_parameters: ["tools"],
    })).toMatchObject({
      modelId: "claude-opus-4.8",
      wireModelId: "anthropic/claude-opus-4.8:free",
      routeKind: "free",
      metadata: { pricing: { prompt: 0, completion: 0 } },
    });
    expect(canonicalizeOpenRouterWireId("~anthropic/claude-latest")).toBeUndefined();
    expect(canonicalizeOpenRouterCatalogRow({ id: "openai/gpt-6-luna", pricing: { prompt: "0.0000001", completion: "0.0000005" }, supported_parameters: ["tools"] })?.resolvedMetadata)
      .toMatchObject({ cost: { input: 0.1, output: 0.5 }, toolCall: true });
  });

  it("lists only priced text routes that call tools", () => {
    const usable = {
      id: "vendor/usable",
      pricing: { prompt: "0.000001", completion: "0.000002" },
      supported_parameters: ["tools", "temperature"],
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
    };
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: a catalog row as the OpenRouter API returns it
    const listable = (row: unknown) => {
      const decoded = canonicalizeOpenRouterCatalogRow(row);
      return decoded !== undefined && isListableRoute({ ...decoded, dataUse: "standard" });
    };
    expect(listable(usable)).toBe(true);
    expect(canonicalizeOpenRouterCatalogRow({ ...usable, supported_parameters: ["temperature"] })?.resolvedMetadata?.toolCall).toBe(false);
    expect(listable({ ...usable, supported_parameters: ["temperature"] })).toBe(false);
    expect(listable({ ...usable, supported_parameters: undefined })).toBe(false);
    expect(listable({ ...usable, pricing: { prompt: "-1", completion: "-1" } })).toBe(false);
    expect(listable({ ...usable, pricing: undefined })).toBe(false);
    expect(listable({ ...usable, architecture: { input_modalities: ["text"], output_modalities: ["text", "image"] } })).toBe(false);
    expect(listable({ ...usable, architecture: { input_modalities: ["audio"], output_modalities: ["text"] } })).toBe(false);
    expect(canonicalizeOpenRouterWireId("openai/gpt-6-sol:batch")).toBeUndefined();
    expect(canonicalizeOpenRouterCatalogRow({ id: "openai/gpt-6-sol:batch", pricing: { prompt: "0.000001", completion: "0.000005" } })).toBeUndefined();
  });

  it("keeps the Vertex express catalog limited to Gemini models", () => {
    expect(canonicalizeVertexWireId("google/gemini-3-8-flash@default")).toEqual({
      modelId: "gemini-3.8-flash",
      dataUse: "standard",
    });
    expect(canonicalizeVertexWireId("anthropic/claude-opus-4-5@20251101")).toBeUndefined();
    expect(canonicalizeVertexWireId("zai-org/glm-5-2-maas")).toBeUndefined();
  });


  it("normalizes only complete finite OpenRouter-owned prices and output caps", () => {
    const metadata = normalizedMetadata({
      pricing: { prompt: "0.000001", completion: "0.000002", input_cache_read: "0.0000005" },
      top_provider: { max_completion_tokens: 32_768 },
    });
    expect(metadata).toEqual({
      pricing: { prompt: 0.000001, completion: 0.000002, input_cache_read: 0.0000005 },
      top_provider: { max_completion_tokens: 32_768 },
    });
    expect(openRouterModelPricing(metadata)).toEqual({
      prompt: 0.000001,
      completion: 0.000002,
      inputCacheRead: 0.0000005,
    });
    expect(openRouterModelOutputCap(metadata)).toBe(32_768);
    expect(normalizedMetadata({ pricing: { prompt: "NaN", completion: "1" }, top_provider: { max_completion_tokens: 1 } })).toEqual({
      top_provider: { max_completion_tokens: 1 },
    });
    expect(normalizedMetadata({ pricing: { prompt: "1", completion: "1" }, top_provider: { max_completion_tokens: 1.5 } })).toEqual({
      pricing: { prompt: 1, completion: 1 },
    });
    expect(normalizedMetadata({ top_provider: { max_completion_tokens: Number.MAX_SAFE_INTEGER } })).toEqual({
      top_provider: { max_completion_tokens: 2_000_000 },
    });
    expect(normalizedMetadata({ top_provider: { max_completion_tokens: 2_000_000 } })).toEqual({
      top_provider: { max_completion_tokens: 2_000_000 },
    });
  });
});
