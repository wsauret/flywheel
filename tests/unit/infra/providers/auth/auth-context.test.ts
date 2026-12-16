import { describe, it, expect, beforeEach } from "bun:test";
import { Redacted } from "effect";
import * as fs from "node:fs";
import { apiKey, apiKeyCredential, resolveAuthContext as resolveAuthContextWithSlots } from "../../../../../src/infra/providers/auth/auth-context.js";
import { plainApiKey } from "../../../../helpers/auth-context.js";
import { createKeyResolver, type CredentialCommandRunner } from "../../../../../src/infra/providers/auth/resolve-key.js";
import { setMeteredCredentialWithReceipt } from "../../../../../src/infra/providers/auth/store/auth-store-mutations.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";

/** The account layout the auth store is written for: an account home holding a
 *  data directory, and `auth` inside it. The store walks those components without
 *  following a link, so a fixture that hands it a bare directory whose parent is
 *  a symlink (`/tmp` on darwin) is refused, as it should be. */
const temporaryDirectory = temporaryDirectories();

function resolveAuthContext(options: Omit<Parameters<typeof resolveAuthContextWithSlots>[0], "credentialSlotClassifier">) {
  return resolveAuthContextWithSlots({ ...options, credentialSlotClassifier: () => "metered" });
}

describe("resolveAuthContext", () => {
  let authDir: string;
  beforeEach(() => {
    authDir = `${temporaryDirectory("flywheel-test-auth-context-")}/.flywheel/auth`;
    fs.mkdirSync(authDir, { recursive: true });
  });

  /** Resolution holds no launch capability of its own, so every snapshot is
   *  read with an injected resolver. This one answers one helper and refuses
   *  every other, which is also how a test proves nothing else was run. */
  function keyResolver(answers: { [key: string]: string } = {}) {
    const commands: string[] = [];
    const run: CredentialCommandRunner = (command) => {
      commands.push(command);
      const value = answers[command];
      return Promise.resolve(value === undefined
        ? { tag: "failed", failure: { exitCode: 1, timedOut: false } }
        : { tag: "captured", value: Redacted.make(value) });
    };
    return { resolveKey: createKeyResolver(run), commands };
  }

  it("ignores environment keys and picks up a stored key with stable lineage on the next snapshot", async () => {
    const options = { authDir, resolveKey: keyResolver().resolveKey };
    const saved: { [name: string]: string | undefined } = {};
    const names = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "EXA_API_KEY"];
    for (const name of names) { saved[name] = process.env[name]; process.env[name] = "env-key-must-not-leak"; }
    try {
      const auth = await resolveAuthContext(options);
      expect(apiKey(auth, "anthropic_api")).toBeUndefined();
      expect(apiKey(auth, "openai_api")).toBeUndefined();
      expect(apiKey(auth, "openrouter")).toBeUndefined();
      expect(apiKey(auth, "google_api")).toBeUndefined();
      expect(apiKey(auth, "exa")).toBeUndefined();
    } finally {
      for (const name of names) {
        if (saved[name] === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = saved[name];
      }
    }
    const receipt = await setMeteredCredentialWithReceipt("anthropic_api", { type: "api_key", key: "stored-key" }, authDir, () => "metered");
    const first = await resolveAuthContext(options);
    const second = await resolveAuthContext(options);
    expect(plainApiKey(first, "anthropic_api")).toBe("stored-key");
    expect(first.credentialLineages.anthropic_api).toMatch(/^[0-9a-f-]{36}$/);
    expect(receipt.after).toMatchObject({ lineageId: first.credentialLineages.anthropic_api });
    expect(second.credentialLineages.anthropic_api).toBe(first.credentialLineages.anthropic_api);
  });

  it("resolves a !command API key from the store through the injected resolver and keeps the key's project", async () => {
    await setMeteredCredentialWithReceipt("google_vertex", { type: "api_key", key: "!print-my-key", project: "412275039031" }, authDir, () => "metered");
    const resolver = keyResolver({ "print-my-key": "test-key-from-cmd" });
    const auth = await resolveAuthContext({ authDir, resolveKey: resolver.resolveKey });
    expect(plainApiKey(auth, "google_vertex")).toBe("test-key-from-cmd");
    expect(apiKeyCredential(auth, "google_vertex")?.project).toBe("412275039031");
    expect(resolver.commands).toEqual(["print-my-key"]);
  });

  it("detects chatgpt configured from oauth credential in store", async () => {
    await setMeteredCredentialWithReceipt("chatgpt", {
      type: "oauth",
      access: "access-token",
      refresh: "refresh-token",
      expires: Date.now() + 3_600_000,
    }, authDir, () => "metered");
    const auth = await resolveAuthContext({ authDir, resolveKey: keyResolver().resolveKey });
    expect(auth.providers.get("chatgpt")).toEqual({ kind: "oauth" });
  });

  it("ignores an uninstalled provider and resolves a healthy installed credential", async () => {
    await setMeteredCredentialWithReceipt("removed_provider", { type: "api_key", key: "stale-key" }, authDir, () => "metered");
    await setMeteredCredentialWithReceipt("anthropic_api", { type: "api_key", key: "healthy-key" }, authDir, () => "metered");
    const auth = await resolveAuthContext({
      authDir,
      resolveKey: keyResolver().resolveKey,
      credentialProviderIds: ["anthropic_api"],
    });
    expect(plainApiKey(auth, "anthropic_api")).toBe("healthy-key");
    expect(auth.providers.has("removed_provider")).toBe(false);
    expect(auth.conditions).toBeUndefined();
  });

  it("carries provider-scoped malformed evidence without credential values", async () => {
    fs.writeFileSync(`${authDir}/auth.json`, JSON.stringify({
      anthropic_api: { type: "api_key" },
      openai_api: { lineageId: crypto.randomUUID(), credential: { type: "api_key", key: "healthy-key" } },
    }));
    const auth = await resolveAuthContext({
      authDir,
      resolveKey: keyResolver().resolveKey,
      credentialProviderIds: ["anthropic_api", "openai_api"],
    });
    expect(auth.conditions).toEqual([{
      kind: "malformed",
      scope: "provider",
      providerId: "anthropic_api",
      authDirectory: authDir,
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    }]);
    expect(JSON.stringify(auth.conditions)).not.toContain("healthy-key");
  });

  it("rejects a credential collection in a metered provider slot", async () => {
    fs.writeFileSync(`${authDir}/auth.json`, JSON.stringify({
      anthropic_api: [{
        id: crypto.randomUUID(),
        identity: "edited account",
        lineageId: crypto.randomUUID(),
        credential: { type: "oauth", access: "edited-token", expires: Date.now() + 3_600_000 },
      }],
    }));

    const auth = await resolveAuthContext({
      authDir,
      resolveKey: keyResolver().resolveKey,
      credentialProviderIds: ["anthropic_api"],
    });

    expect(auth.providers.has("anthropic_api")).toBe(false);
    expect(auth.droppedCredentials).toEqual(["anthropic_api"]);
  });
});
