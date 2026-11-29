import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { runtimeDispatchResultSchema } from "../../../../src/protocol/rpc/runtime-dispatch-result-schemas.js";
import { FrontendMutationSchema } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js";

/** Every client adds and removes a local server through these mutations, so the wire codec must carry the request
 *  and the add's richer answer intact: a basic `{ ok: true }` decode would drop the id and the model list. */
describe("local provider protocol", () => {
  test.each([
    { type: "auth.local.add", address: "localhost:11434" },
    { type: "auth.local.add", address: "gpu:8000", id: "gpu" },
    { type: "auth.local.remove", id: "ollama" },
  ])("carries %p over the wire", (mutation) => {
    expect(Schema.decodeUnknownSync(FrontendMutationSchema)(Schema.encodeUnknownSync(FrontendMutationSchema)(mutation))).toEqual(mutation);
  });

  test.each([
    { ok: true, id: "ollama", baseUrl: "http://localhost:11434/v1", models: ["inkling-2-mini:latest"] },
    { ok: false, error: "Could not connect to http://localhost:11434/v1/models." },
  ])("keeps the whole add result %p", (result) => {
    const codec = runtimeDispatchResultSchema("auth.local.add");
    expect(Schema.decodeUnknownSync(codec)(Schema.encodeUnknownSync(codec)(result))).toEqual(result);
  });
});
