import { describe, expect, test } from "bun:test";
import { Redacted, Schema } from "effect";
import { runtimeDispatchResultSchema } from "../../../../src/protocol/rpc/runtime-dispatch-result-schemas.js";
import { FrontendMutationSchema } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js";

/** Every client adds and removes a server through these mutations, so the wire codec must carry the request
 *  and the add's richer answer intact: a basic `{ ok: true }` decode would drop the id and the model list. */
describe("server protocol", () => {
  test.each([
    { type: "auth.server.add", address: "localhost:11434" },
    { type: "auth.server.add", address: "gpu:8000", id: "gpu" },
    { type: "auth.server.remove", id: "ollama" },
    { type: "auth.server.remove", id: "corp", section: "custom_providers" },
  ])("carries %p over the wire", (mutation) => {
    expect(Schema.decodeUnknownSync(FrontendMutationSchema)(Schema.encodeUnknownSync(FrontendMutationSchema)(mutation))).toEqual(mutation);
  });

  test("wraps the key of an add before any handler can read or print it", () => {
    const decoded = Schema.decodeUnknownSync(FrontendMutationSchema)({ type: "auth.server.add", address: "llm.corp.example", apiKey: "sk-entered", profileId: "work" });
    if (decoded.type !== "auth.server.add" || decoded.apiKey === undefined) throw new Error("Expected an add with a key");
    expect(Redacted.value(decoded.apiKey)).toBe("sk-entered");
    expect(JSON.stringify(decoded)).not.toContain("sk-entered");
    expect(Schema.encodeUnknownSync(FrontendMutationSchema)(decoded)).toEqual({ type: "auth.server.add", address: "llm.corp.example", apiKey: "sk-entered", profileId: "work" });
  });

  test.each([
    { ok: true, id: "ollama", baseUrl: "http://localhost:11434/v1", models: ["inkling-2-mini:latest"] },
    { ok: false, error: "Could not connect to http://localhost:11434/v1/models." },
    { ok: false, error: "https://llm.corp.example/v1/models needs an API key (HTTP 401).", needsKey: true },
  ])("keeps the whole add result %p", (result) => {
    const codec = runtimeDispatchResultSchema("auth.server.add");
    expect(Schema.decodeUnknownSync(codec)(Schema.encodeUnknownSync(codec)(result))).toEqual(result);
  });
});
