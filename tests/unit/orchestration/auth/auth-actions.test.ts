import { describe, it, expect, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Schema } from "effect";
import { disconnectProviderInstance, getAuthStatusWithDiagnostics, loginWithApiKey, logoutProvider, reconnectWithApiKey, renameProviderInstance } from "../../../../src/orchestration/auth/auth-actions.js";
import { AuthProfileManager } from "../../../../src/orchestration/auth/auth-profile-manager.js";
import { isCredentialCollection, MeteredCredentialRecordSchema, type CredentialInstance } from "../../../../src/infra/providers/auth/store/auth-store-types.js";
import { loadAuthStoreWithDiagnostics } from "../../../../src/infra/providers/auth/store/auth-store.js";
import { apiKey, singletonApiKeyCredential } from "../../../../src/infra/providers/auth/auth-context.js";
import { createKeyResolver } from "../../../../src/infra/providers/auth/resolve-key.js";
import { plainApiKey } from "../../../helpers/auth-context.js";
import { fileTemporaryDirectory } from "../../../helpers/directories.js";
import { refusingLauncher } from "../../../helpers/launcher-fake.js";

// Account layout the locked store expects: an account home with the auth
// directory nested inside it.
const ACCOUNT_HOME = fileTemporaryDirectory("flywheel-test-auth-actions-");
const AUTH_DIR = `${ACCOUNT_HOME}/.flywheel/auth`;

const resolveKey = async (value: string) => (await import("effect")).Redacted.make(value);
const settleCatalog = async (): Promise<void> => {};

function authJsonPath(dir: string): string {
  return path.join(dir, "auth.json");
}

interface JsonObject { [key: string]: unknown }
function writeStore(dir: string, store: JsonObject): void {
  fs.writeFileSync(authJsonPath(dir), JSON.stringify(store, null, 2), { mode: 0o600 });
}

function readStore(dir: string): JsonObject {
  const p = authJsonPath(dir);
  if (!fs.existsSync(p)) return {};
  return JSON.parse(fs.readFileSync(p, "utf-8"));
}

function subscriptionInstances(providerId: string): readonly CredentialInstance[] {
  const credentials = loadAuthStoreWithDiagnostics(AUTH_DIR).store[providerId];
  if (!isCredentialCollection(credentials)) throw new Error(`expected ${providerId} accounts`);
  return credentials;
}

describe("auth-actions", () => {
  beforeEach(() => {
    fs.rmSync(ACCOUNT_HOME, { recursive: true, force: true });
    fs.mkdirSync(AUTH_DIR, { recursive: true });
  });

  it("writes through manager-issued access after the profile display name changes", async () => {
    const manager = new AuthProfileManager({ userDataRoot: ACCOUNT_HOME, projectRoot: ACCOUNT_HOME, env: {} });
    await manager.create("Work");
    await manager.select("work");
    const access = await manager.acquireAccess();
    const capturedDirectory = (await manager.resolve()).directory;

    await manager.rename("work", "Renamed");
    const settlementOrder: string[] = [];
    await loginWithApiKey("anthropic_api", "profile-key", capturedDirectory, resolveKey, access, async (account, directory) => {
      settlementOrder.push(`${account.providerId}:${String(readStore(directory).anthropic_api !== undefined)}`);
    });
    access.close();

    expect(readStore(path.join(ACCOUNT_HOME, "auth", "profiles", "work"))).toEqual({
      anthropic_api: { type: "api_key", key: "profile-key", lineageId: expect.any(String) },
    });
    expect(settlementOrder).toEqual(["anthropic_api:true"]);
  });

  it("rotates direct credential lineage on login and restores the last settled key and lineage on rejection", async () => {
    await loginWithApiKey("anthropic_api", "first-key", AUTH_DIR, resolveKey, undefined, settleCatalog);
    const first = Schema.decodeUnknownSync(MeteredCredentialRecordSchema)(readStore(AUTH_DIR).anthropic_api);
    await loginWithApiKey("anthropic_api", "second-key", AUTH_DIR, resolveKey, undefined, settleCatalog);
    const second = Schema.decodeUnknownSync(MeteredCredentialRecordSchema)(readStore(AUTH_DIR).anthropic_api);
    expect(first.lineageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.lineageId).not.toBe(first.lineageId);
    expect(second).toEqual({ type: "api_key", key: "second-key", lineageId: expect.any(String) });
    await expect(loginWithApiKey("anthropic_api", "third-key", AUTH_DIR, resolveKey, undefined, async () => {
      throw new Error("catalog rejected");
    })).rejects.toThrow("catalog rejected");
    expect(Schema.decodeUnknownSync(MeteredCredentialRecordSchema)(readStore(AUTH_DIR).anthropic_api)).toEqual(second);
  });

  it("keeps the old model default off for the previous login but not a new provider before first discovery", async () => {
    writeStore(AUTH_DIR, { openrouter: { type: "api_key", key: "previous" } });
    const file = path.join(AUTH_DIR, "model-preferences.json");
    fs.writeFileSync(file, JSON.stringify({ version: 4, autoEnableNewModels: false, accounts: [] }));
    await loginWithApiKey("anthropic_api", "new-key", AUTH_DIR, resolveKey, undefined, settleCatalog);
    expect(JSON.parse(fs.readFileSync(path.join(AUTH_DIR, "model-preferences-v5.json"), "utf8")).manualProviders).toEqual(["openrouter"]);
  });

  it("keeps Off for a repaired credential and never migrates from an unreadable inventory", async () => {
    const current = path.join(AUTH_DIR, "model-preferences-v5.json");
    fs.writeFileSync(path.join(AUTH_DIR, "model-preferences.json"), JSON.stringify({ version: 4, autoEnableNewModels: false, accounts: [] }));
    fs.writeFileSync(authJsonPath(AUTH_DIR), "{");
    const login = (id: string) => loginWithApiKey(id, "new-key", AUTH_DIR, resolveKey, undefined, settleCatalog);
    await expect(login("anthropic_api")).rejects.toThrow("Cannot update auth.json");
    expect(fs.existsSync(current)).toBe(false);
    writeStore(AUTH_DIR, { openrouter: { type: "api_key", key: "previous" }, openai_api: { type: "api_key" } });
    await expect(login("anthropic_api")).rejects.toThrow("Cannot update auth.json");
    await login("openai_api");
    expect(JSON.parse(fs.readFileSync(current, "utf8")).manualProviders).toEqual(["openai_api", "openrouter"]);
  });

  it("refuses a Fireworks key without a Nexus plan at login and at reconnect, and never blames the plan for a failed check", async () => {
    const originalFetch = globalThis.fetch;
    let usage: () => Response = () => Response.json({ monthly: { startTime: "2026-12-20T00:00:00Z", endTime: "2027-01-20T00:00:00Z", usedPercent: 1 }, rollingWindow: null, overageStatus: "OVERAGE_STATUS_DISABLED" });
    let plans = () => Response.json({ nexusPlans: [{ level: "MAX", tier: "PRO", state: "ACTIVE" }] });
    globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/verifyApiKey") return new Response(null, { headers: { "x-fireworks-account-id": "acme", "x-fireworks-developer-email": "dev@example.test" } });
      if (pathname === "/v1/accounts/acme/users") return Response.json({ users: [{ name: "accounts/acme/users/dev" }] });
      if (pathname === "/v1/accounts/acme/nexusPlans") return plans();
      return usage();
    }, { preconnect: originalFetch.preconnect });
    const login = (key: string) => loginWithApiKey("fireworks_nexus", key, AUTH_DIR, resolveKey, undefined, settleCatalog);
    try {
      await login("fw_first");
      const [account] = subscriptionInstances("fireworks_nexus");
      const reconnect = (key: string) => reconnectWithApiKey({ providerId: "fireworks_nexus", instanceId: account!.id }, key, AUTH_DIR, resolveKey, settleCatalog);
      const unchanged = () => expect(subscriptionInstances("fireworks_nexus")).toEqual([account!]);

      for (const status of [403, 404]) {
        usage = () => Response.json({ error: "no plan" }, { status });
        for (const attempt of [login, reconnect]) {
          await expect(attempt("fw_platform")).rejects.toThrow(/has no Nexus plan.*https:\/\/nexus\.fireworks\.ai\/settings\/api-keys/);
          unchanged();
        }
      }
      usage = () => Response.json({});
      plans = () => Response.json({ nexusPlans: [{ level: "MAX", state: "EXPIRED" }] });
      await expect(login("fw_ended")).rejects.toThrow("has no Nexus plan");
      unchanged();

      usage = () => { throw new TypeError("network failed"); };
      plans = () => Response.json({ nexusPlans: "unreadable" });
      const failure = await login("fw_offline").then(() => undefined, (error: unknown) => error);
      expect(String(failure)).toContain("Could not check");
      expect(String(failure)).not.toContain("has no Nexus plan");
      unchanged();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("stores a Google Vertex key with the project that Vertex names, and stores nothing when Vertex names none", async () => {
    const originalFetch = globalThis.fetch;
    const replies = [
      Response.json({ error: { code: 404, message: "Publisher model `projects/412275039031/locations/us-central1/publishers/google/models/flywheel-project-discovery` was not found" } }, { status: 404 }),
      Response.json({ error: { code: 401, message: "API key not valid. Please pass a valid API key." } }, { status: 401 }),
      Response.json({ error: { code: 404, message: "Not found" } }, { status: 404 }),
    ];
    globalThis.fetch = Object.assign(async () => {
      const reply = replies.shift();
      if (reply === undefined) throw new Error("unexpected request");
      return reply;
    }, { preconnect: originalFetch.preconnect });
    try {
      await loginWithApiKey("google_vertex", "AQ.first", AUTH_DIR, resolveKey, undefined, settleCatalog);
      expect(readStore(AUTH_DIR).google_vertex).toEqual({ type: "api_key", key: "AQ.first", project: "412275039031", lineageId: expect.any(String) });
      const stored = readStore(AUTH_DIR);

      await expect(loginWithApiKey("google_vertex", "AQ.rejected", AUTH_DIR, resolveKey, undefined, settleCatalog)).rejects.toThrow("Google Vertex rejected this API key");
      await expect(loginWithApiKey("google_vertex", "AQ.unnamed", AUTH_DIR, resolveKey, undefined, settleCatalog)).rejects.toThrow("Google Vertex did not name the key's project");
      expect(readStore(AUTH_DIR)).toEqual(stored);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("removes a new direct key when catalog settlement rejects", async () => {
    await expect(loginWithApiKey("anthropic_api", "first-key", AUTH_DIR, resolveKey, undefined, async () => {
      throw new Error("catalog rejected");
    })).rejects.toThrow("catalog rejected");

    expect(readStore(AUTH_DIR).anthropic_api).toBeUndefined();
  });

  it("preserves a same-secret concurrent login with a new lineage", async () => {
    const failed = loginWithApiKey("anthropic_api", "same-key", AUTH_DIR, resolveKey, undefined, async () => {
      await loginWithApiKey("anthropic_api", "same-key", AUTH_DIR, resolveKey, undefined, settleCatalog);
      throw new Error("catalog rejected");
    });

    await expect(failed).rejects.toMatchObject({ name: "AuthSettlementConflictError", message: "Catalog settlement failed after the credential changed concurrently" });
    expect(Schema.decodeUnknownSync(MeteredCredentialRecordSchema)(readStore(AUTH_DIR).anthropic_api)).toMatchObject({
      key: "same-key",
      lineageId: expect.any(String),
    });
  });

  it("removes only the appended subscription when catalog settlement rejects", async () => {
    await expect(loginWithApiKey("opencode_go", "new-key", AUTH_DIR, resolveKey, undefined, async () => {
      throw new Error("catalog rejected");
    })).rejects.toThrow("catalog rejected");

    expect(readStore(AUTH_DIR).opencode_go).toBeUndefined();
  });

  it("appends OpenCode Go accounts using the resolved key tail without storing the resolved value", async () => {
    const resolveCalls: string[] = [];
    let settledAccount: unknown;
    const command = "!security find-generic-password -w -s go-api-key";
    await loginWithApiKey("opencode_go", command, AUTH_DIR, async (value) => {
      resolveCalls.push(value);
      return (await import("effect")).Redacted.make("resolved-secret-1234");
    }, undefined, async (account) => { settledAccount = account; });

    const instances = readStore(AUTH_DIR).opencode_go;
    expect(resolveCalls).toEqual([command]);
    const [instance] = subscriptionInstances("opencode_go");
    expect(settledAccount).toEqual({ kind: "subscription", providerId: "opencode_go", instanceId: instance?.id });
    expect(instances).toEqual([expect.objectContaining({ identity: "••••1234", credential: { type: "api_key", key: command } })]);
  });

  it.each(["opencode_go", "openai_api"])("refuses a key command that gives no key by its failure and stores nothing for %s", async (providerId) => {
    const login = (failure: { exitCode: number | null; timedOut: boolean }) =>
      loginWithApiKey(providerId, "!print-private-key", AUTH_DIR, createKeyResolver(async () => ({ tag: "failed", failure })), undefined, settleCatalog);
    await expect(login({ exitCode: 1, timedOut: false })).rejects.toThrow(/^The command that gives this API key failed with exit code 1\.$/);
    await expect(login({ exitCode: null, timedOut: true })).rejects.toThrow(/^The command that gives this API key did not finish in 10 seconds\.$/);
    await expect(login({ exitCode: 0, timedOut: false })).rejects.toThrow(/^The command that gives this API key printed no usable key\.$/);
    expect(readStore(AUTH_DIR)[providerId]).toBeUndefined();
  });

  describe("a key that names a variable", () => {
    const variables: { [name: string]: string | undefined } = {};
    const resolveVariable = createKeyResolver(() => Promise.resolve({ tag: "failed", failure: { exitCode: 1, timedOut: false } }), { environment: variables, platform: "darwin" });
    const login = (providerId: string, key: string) => loginWithApiKey(providerId, key, AUTH_DIR, resolveVariable, undefined, settleCatalog);
    const storedText = () => fs.readFileSync(authJsonPath(AUTH_DIR), "utf8");
    beforeEach(() => {
      for (const name of Object.keys(variables)) Reflect.deleteProperty(variables, name);
      variables.CORP_KEY = "made-up-value-1234";
    });

    it("stores and shows only the name", async () => {
      const auth = await login("anthropic_api", " $CORP_KEY ");
      expect(singletonApiKeyCredential(auth, "anthropic_api")).toMatchObject({ type: "api_key_deferred" });
      expect(readStore(AUTH_DIR).anthropic_api).toEqual({ type: "api_key", key: "$CORP_KEY", lineageId: expect.any(String) });
      expect(getAuthStatusWithDiagnostics(AUTH_DIR).providers.find((status) => status.providerId === "anthropic_api")).toEqual(expect.objectContaining({ source: "stored_key", keyHint: "$CORP_KEY" }));

      await login("opencode_go", "$CORP_KEY");
      expect(subscriptionInstances("opencode_go")).toEqual([expect.objectContaining({ identity: "$CORP_KEY", credential: { type: "api_key", key: "$CORP_KEY" } })]);
      expect(storedText()).not.toContain("1234");
    });

    it("refuses a variable that is not set by its name and stores nothing, also on a reconnect", async () => {
      await expect(login("anthropic_api", "$OTHER_KEY")).rejects.toThrow("$OTHER_KEY is not set.");
      expect(readStore(AUTH_DIR).anthropic_api).toBeUndefined();

      await login("opencode_go", "$CORP_KEY");
      const before = storedText();
      await expect(reconnectWithApiKey({ providerId: "opencode_go", instanceId: subscriptionInstances("opencode_go")[0]!.id }, "$OTHER_KEY", AUTH_DIR, resolveVariable, settleCatalog)).rejects.toThrow("$OTHER_KEY is not set.");
      expect(storedText()).toBe(before);
    });

    it("judges by its value whether the key belongs to another provider, and keeps the value out of the refusal", async () => {
      variables.CORP_KEY = "sk-or-made-up-1234";
      const error = await login("anthropic_api", "$CORP_KEY").then(() => undefined, (failure: unknown) => failure);
      expect(error instanceof Error ? error.message : "").toContain("OpenRouter");
      expect(String(error)).not.toContain("made-up");
      expect(readStore(AUTH_DIR).anthropic_api).toBeUndefined();
    });

    it("keeps a key that only contains a dollar sign as the key", async () => {
      const auth = await login("anthropic_api", "corp-$CORP_KEY");
      expect(plainApiKey(auth, "anthropic_api")).toBe("corp-$CORP_KEY");
    });

    it("renames an account on a reconnect only when its old or new key names a variable", async () => {
      await login("opencode_go", "$CORP_KEY");
      const { id: instanceId } = subscriptionInstances("opencode_go")[0]!;
      const reconnect = async (key: string) => {
        await reconnectWithApiKey({ providerId: "opencode_go", instanceId }, key, AUTH_DIR, resolveVariable, settleCatalog);
        return subscriptionInstances("opencode_go")[0]?.identity;
      };
      expect(await reconnect("plain-5678")).toBe("••••5678");
      expect(await reconnect("plain-9999")).toBe("••••5678");
      expect(await reconnect("$CORP_KEY")).toBe("$CORP_KEY");
    });
  });

  it("repairs a rejected provider without replacing a damaged account collection", async () => {
    writeStore(AUTH_DIR, {
      openai_api: { type: "api_key" },
      removed_provider: { arbitrary: "preserved" },
    });
    await loginWithApiKey("openai_api", "sk-valid-repair", AUTH_DIR, resolveKey, undefined, settleCatalog);
    expect(readStore(AUTH_DIR)).toEqual({
      openai_api: expect.objectContaining({ type: "api_key", key: "sk-valid-repair" }),
      removed_provider: { arbitrary: "preserved" },
    });

    writeStore(AUTH_DIR, {
      ...readStore(AUTH_DIR),
      opencode_go: [
        { id: "healthy", identity: "Healthy", lineageId: crypto.randomUUID(), credential: { type: "api_key", key: "healthy-key" } },
        { id: "damaged", identity: "Damaged", lineageId: crypto.randomUUID(), credential: { type: "api_key", key: 7 } },
      ],
    });
    const before = fs.readFileSync(authJsonPath(AUTH_DIR));
    await expect(loginWithApiKey("opencode_go", "new-key", AUTH_DIR, resolveKey, undefined, settleCatalog))
      .rejects.toThrow("Cannot update auth.json");
    expect(fs.readFileSync(authJsonPath(AUTH_DIR))).toEqual(before);
  });

  it("reconnects an OpenCode Go instance without exposing its expected credential", async () => {
    await loginWithApiKey("opencode_go", "first-1234", AUTH_DIR, resolveKey, undefined, settleCatalog);
    const first = subscriptionInstances("opencode_go")[0];
    if (!first) throw new Error("expected OpenCode Go account");
    await renameProviderInstance({ providerId: "opencode_go", instanceId: first.id }, "Work", AUTH_DIR);

    expect(await reconnectWithApiKey({ providerId: "opencode_go", instanceId: first.id }, "next-5678", AUTH_DIR, resolveKey, settleCatalog)).toBe(true);
    expect(subscriptionInstances("opencode_go")[0]).toEqual({
      id: first.id,
      identity: first.identity,
      label: "Work",
      lineageId: expect.any(String),
      credential: { type: "api_key", key: "next-5678" },
    });
  });

  it("does not recreate an OpenCode Go instance deleted during reconnect", async () => {
    await loginWithApiKey("opencode_go", "first-1234", AUTH_DIR, resolveKey, undefined, settleCatalog);
    const first = subscriptionInstances("opencode_go")[0];
    if (!first) throw new Error("expected OpenCode Go account");
    let finishResolution: ((value: Awaited<ReturnType<typeof resolveKey>>) => void) | undefined;
    const reconnect = reconnectWithApiKey({ providerId: "opencode_go", instanceId: first.id }, "next-5678", AUTH_DIR, () => new Promise((resolve) => { finishResolution = resolve; }), settleCatalog);
    await Promise.resolve();
    await disconnectProviderInstance({ providerId: "opencode_go", instanceId: first.id }, AUTH_DIR, { launcher: refusingLauncher });
    finishResolution?.((await import("effect")).Redacted.make("next-5678"));

    expect(await reconnect).toBe(false);
    expect(readStore(AUTH_DIR).opencode_go).toEqual([]);
  });

  it("reports only the stored Exa key between login and logout, ignoring EXA_API_KEY", async () => {
    const original = process.env.EXA_API_KEY;
    process.env.EXA_API_KEY = "exa_0123456789abcdef";
    const source = () => getAuthStatusWithDiagnostics(AUTH_DIR).providers.find((s) => s.providerId === "exa")?.source;
    try {
      expect(source()).toBe("unconfigured");
      const auth = await loginWithApiKey("exa", "exa_stored", AUTH_DIR, resolveKey, undefined, settleCatalog);
      expect(apiKey(auth, "exa")).toBeDefined();
      expect(source()).toBe("stored_key");
      await logoutProvider("exa", AUTH_DIR, resolveKey, { launcher: refusingLauncher });
      expect(source()).toBe("unconfigured");
    } finally {
      if (original === undefined) delete process.env.EXA_API_KEY;
      else process.env.EXA_API_KEY = original;
    }
  });

  describe("getAuthStatusWithDiagnostics", () => {
    it.each(["chatgpt", "github_copilot", "supergrok"])("reports %s token expiry separately from renewal", (providerId) => {
      const account = (id: string, refresh?: string) => ({
        id, identity: id, lineageId: crypto.randomUUID(), credential: { type: "oauth", access: "access", expires: 1, refresh },
      });
      const status = () => getAuthStatusWithDiagnostics(AUTH_DIR).providers.find((row) => row.providerId === providerId);
      writeStore(AUTH_DIR, { [providerId]: [account("one", "renew"), account("two")] });
      expect(status()).toMatchObject({ expired: true, accounts: [{ expired: true, renewable: true }, { expired: true }] });
      writeStore(AUTH_DIR, { [providerId]: [account("two")] });
      expect(status()?.accounts[0]?.renewable).toBeUndefined();
    });
    it("names a stored key by its masked tail and a helper by its indirection", () => {
      writeStore(AUTH_DIR, { anthropic_api: { type: "api_key", key: "sk-ant-abcd1234wxyz" }, openrouter: { type: "api_key", key: "!op read op://vault/openrouter" } });
      const statuses = getAuthStatusWithDiagnostics(AUTH_DIR).providers;
      expect(statuses.find((s) => s.providerId === "anthropic_api")).toEqual(expect.objectContaining({ source: "stored_key", keyHint: "••••wxyz" }));
      expect(statuses.find((s) => s.providerId === "openrouter")).toEqual(expect.objectContaining({ source: "stored_key", keyHint: "!command" }));
      expect(statuses.find((s) => s.providerId === "openai_api")?.keyHint).toBeUndefined();
    });

  });
});
