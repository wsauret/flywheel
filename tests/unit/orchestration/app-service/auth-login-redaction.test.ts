import { describe, expect, test } from "bun:test";

import { Redacted, Schema } from "effect";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FrontendMutationSchema } from "../../../../src/protocol/rpc/runtime-protocol-schemas.js";
import { provider, service } from "./_auth-login-service-fixtures.js";

/** The `auth.login` key is a credential, and the wire codec is its one
 *  serialization boundary. Decode must hand every consumer a `Redacted`, so a
 *  logged or traced mutation can only ever show the placeholder, and encode
 *  must unwrap so the runtime on the other side receives the real key. */

const SECRET = "sk-test-1234567890";

describe("auth.login secret handling", () => {
  test("the wire codec redacts the decoded key and restores it on encode", () => {
    const decoded = Schema.decodeUnknownSync(FrontendMutationSchema)({
      type: "auth.login",
      providerId: "anthropic_api",
      apiKey: SECRET,
    });
    if (decoded.type !== "auth.login") throw new Error(`Decoded the wrong mutation: ${decoded.type}`);
    expect(Redacted.isRedacted(decoded.apiKey)).toBe(true);
    expect(decoded.apiKey === undefined ? undefined : Redacted.value(decoded.apiKey)).toBe(SECRET);
    // What a log line, trace field, or thrown error would render.
    expect(String(decoded.apiKey)).not.toContain(SECRET);
    expect(JSON.stringify(decoded)).not.toContain(SECRET);
    const encoded = Schema.encodeUnknownSync(FrontendMutationSchema)(decoded);
    expect(encoded).toEqual({ type: "auth.login", providerId: "anthropic_api", apiKey: SECRET });
  });

  test("browser completion is redacted after protocol decode", () => {
    const decoded = Schema.decodeUnknownSync(FrontendMutationSchema)({
      type: "auth.login.complete",
      operationId: "operation-1",
      input: SECRET,
    });
    if (decoded.type !== "auth.login.complete") throw new Error(`Decoded the wrong mutation: ${decoded.type}`);
    expect(Redacted.isRedacted(decoded.input)).toBe(true);
    expect(Redacted.value(decoded.input)).toBe(SECRET);
    expect(JSON.stringify(decoded)).not.toContain(SECRET);
  });

  test("a blank key prompts again before the valid protocol key is stored and settled once", async () => {
    const home = mkdtempSync(join(tmpdir(), "flywheel-login-count-"));
    const directory = join(home, ".flywheel", "auth", "profiles", "work");
    mkdirSync(directory, { recursive: true });
    let settlements = 0;
    let refreshes = 0;
    const login = service(
      [provider({ providerId: "anthropic_api", kind: "singleton", source: "unconfigured", expired: false, loginMethod: "api-key" })],
      new Map(),
      async () => { refreshes += 1; },
      directory,
      async () => { settlements += 1; },
    );
    try {
      expect(await login.login({ providerId: "anthropic_api", apiKey: Redacted.make("   ") })).toMatchObject({ kind: "needs_key" });
      expect(settlements).toBe(0);
      const mutation = Schema.decodeUnknownSync(FrontendMutationSchema)({
        type: "auth.login",
        providerId: "anthropic_api",
        apiKey: "sk-ant-valid",
      });
      if (mutation.type !== "auth.login") throw new Error(`Decoded the wrong mutation: ${mutation.type}`);
      expect(await login.login(mutation)).toMatchObject({ kind: "completed" });
      expect(await Bun.file(join(directory, "auth.json")).text()).toContain("sk-ant-valid");
      expect(settlements).toBe(1);
      expect(refreshes).toBe(0);
    } finally {
      login.dispose();
      rmSync(home, { recursive: true });
    }
  });
});
