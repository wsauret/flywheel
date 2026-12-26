import { expect, test } from "bun:test";
import { Redacted } from "effect";
import { guidanceAuth, validateGuidanceSnapshot } from "../../../bench/chat-ab/guidance-auth.js";
import { selectStartupDirectories } from "../../../src/infra/platform/files/directory-authorities.js";
import { AuthProfileStore } from "../../../src/infra/providers/auth/store/auth-profile-store.js";
import type { PersistedAuthStore } from "../../../src/infra/providers/auth/store/auth-store-types.js";
import { installedAccessProviderSelection } from "../../../src/orchestration/module-contract/module-composition.js";
import { temporaryDirectories } from "../../helpers/directories.js";
import { withChatGptRefresh } from "../orchestration/app-service/auth/headless/_auth-snapshot-fixtures.js";

const temporary = temporaryDirectories();
const apiKey = (key: string) => ({ type: "api_key" as const, key, lineageId: crypto.randomUUID() });
const account = (id: string, seconds: number) => ({
  id, identity: `${id}@example.com`, lineageId: crypto.randomUUID(),
  credential: { type: "oauth" as const, access: `${id}-access`, refresh: "host-only", expires: Date.now() + seconds * 1000 },
});
const goAccount = {
  id: "go", identity: "go@example.com", lineageId: crypto.randomUUID(),
  credential: { type: "api_key" as const, key: "synthetic-go-key" },
};

async function host(credentials: PersistedAuthStore) {
  const home = temporary("guidance-auth-");
  const directories = selectStartupDirectories({ cwd: home, home, env: {} });
  const profile = await new AuthProfileStore(directories.userDataRoot).create("source", "Source Profile");
  try {
    profile.writeFile("auth.json", JSON.stringify(credentials));
  } finally {
    profile.close();
  }
  return {
    directories, providers: installedAccessProviderSelection().definitions, environment: {},
    resolveKey: async (key: string) => Redacted.make(`resolved-${key}`),
    readKeychain: async (item: string) => `synthetic-${item}`,
  };
}

const args = (provider: string) => ["Source Profile", provider, "3600"];

test("exports just the selected access credential under benchmark, without host refresh or unrelated keys", async () => {
  const openai = apiKey("openai");
  const anthropic = apiKey("anthropic");
  const chatgpt = account("one", 7200);
  const source = await host({ openai_api: openai, anthropic_api: anthropic, chatgpt: [chatgpt], opencode_go: [goAccount], omp_pass: [goAccount] });
  for (const [provider, credential] of [["openai_api", openai], ["anthropic_api", anthropic]] as const) {
    const snapshot = await guidanceAuth(args(provider), source);
    expect(validateGuidanceSnapshot(Redacted.value(snapshot), provider).map(Redacted.value)).toEqual([`resolved-${credential.key}`]);
    expect(JSON.parse(Redacted.value(snapshot))).toEqual({
      profile: "benchmark", credentials: { [provider]: { ...credential, key: `resolved-${credential.key}` } }, modelAccess: [],
    });
  }
  const snapshot = await guidanceAuth(args("chatgpt"), source);
  expect(validateGuidanceSnapshot(Redacted.value(snapshot), "chatgpt").map(Redacted.value)).toEqual(["one-access"]);
  expect(JSON.parse(Redacted.value(snapshot))).toEqual({
    profile: "benchmark", modelAccess: [],
    credentials: { chatgpt: [{ ...chatgpt, credential: { type: "oauth", access: "one-access", expires: chatgpt.credential.expires } }] },
  });
  for (const provider of ["opencode_go", "omp_pass"]) {
    const keySnapshot = Redacted.value(await guidanceAuth(args(provider), source));
    expect(validateGuidanceSnapshot(keySnapshot, provider).map(Redacted.value)).toEqual(["resolved-synthetic-go-key"]);
    expect(JSON.parse(keySnapshot)).toEqual({
      profile: "benchmark", modelAccess: [],
      credentials: { [provider]: [{ ...goAccount, credential: { type: "api_key", key: "resolved-synthetic-go-key" } }] },
    });
  }
});

test("exports exactly one account of each listed provider", async () => {
  const chatgpt = account("one", 7200);
  const source = await host({ openai_api: apiKey("unlisted"), chatgpt: [chatgpt], opencode_go: [goAccount], omp_pass: [goAccount] });
  const listed = "chatgpt,claude_agent_sdk,opencode_go";
  const snapshot = Redacted.value(await guidanceAuth(args(listed), source));
  expect(JSON.parse(snapshot)).toMatchObject({
    credentials: { chatgpt: [{ id: "one" }], opencode_go: [{ id: "go" }] }, externalLogins: { claude_agent_sdk: [{}] },
  });
  expect(validateGuidanceSnapshot(snapshot, listed).map(Redacted.value))
    .toEqual(["one-access", "synthetic-flywheel-claude-oauth-token", "resolved-synthetic-go-key"]);
  for (const other of ["chatgpt,opencode_go", `${listed},omp_pass`, `${listed},chatgpt`, "opencode_go"]) {
    expect(() => validateGuidanceSnapshot(snapshot, other)).toThrow(snapshotRefusal);
  }
  await expect(guidanceAuth(args("opencode_go,anthropic_api"), source)).rejects.toThrow("the selected profile holds no anthropic_api credential");
  await expect(guidanceAuth(args("opencode_go,omp_pass"), await host({ opencode_go: twoGoAccounts, omp_pass: [goAccount] })))
    .rejects.toThrow("this profile has 2 opencode_go accounts");
});

test("chooses one Claude setup token without exporting the profile's paid route", async () => {
  const source = await host({ anthropic_api: apiKey("unrelated") });
  for (const [environment, access] of [
    [{}, "synthetic-flywheel-claude-oauth-token"],
    [{ GUIDANCE_CLAUDE_KEYCHAIN_ITEM: "flywheel-claude-oauth-token-2" }, "synthetic-flywheel-claude-oauth-token-2"],
    [{ CLAUDE_CODE_OAUTH_TOKEN: "caller-token" }, "caller-token"],
  ] as const) {
    const snapshot = await guidanceAuth(args("claude_agent_sdk"), { ...source, environment });
    expect(validateGuidanceSnapshot(Redacted.value(snapshot), "claude_agent_sdk").map(Redacted.value)).toEqual([access]);
    expect(JSON.parse(Redacted.value(snapshot))).toEqual({
      profile: "benchmark", credentials: {}, modelAccess: [], externalLogins: { claude_agent_sdk: [{ access }] },
    });
  }
});

test("refuses ambiguous or absent Claude credentials instead of trying another account", async () => {
  const source = await host({ anthropic_api: apiKey("unrelated") });
  const refusal = {
    exitCode: 64,
    message: "Claude setup token unavailable or ambiguous. Set CLAUDE_CODE_OAUTH_TOKEN or select one of flywheel-claude-oauth-token and flywheel-claude-oauth-token-2 with GUIDANCE_CLAUDE_KEYCHAIN_ITEM.",
  };
  for (const environment of [
    { CLAUDE_CODE_OAUTH_TOKEN: "first\nsecond" },
    { CLAUDE_CODE_OAUTH_TOKEN: "caller-token", GUIDANCE_CLAUDE_KEYCHAIN_ITEM: "flywheel-claude-oauth-token-2" },
    { GUIDANCE_CLAUDE_KEYCHAIN_ITEM: "other-service" },
  ]) {
    await expect(guidanceAuth(args("claude_agent_sdk"), { ...source, environment })).rejects.toMatchObject(refusal);
  }
  await expect(guidanceAuth(args("claude_agent_sdk"), { ...source, readKeychain: async () => undefined })).rejects.toMatchObject(refusal);
  const stale = account("stale", 7200);
  for (const credential of [apiKey("stale"), { ...stale.credential, lineageId: stale.lineageId }]) {
    const mixed = await host({ claude_agent_sdk: credential });
    await expect(guidanceAuth(args("claude_agent_sdk"), mixed)).rejects.toThrow();
  }
});

test("requires exactly one ChatGPT account with enough remaining lifetime", async () => {
  let rotations = 0;
  const providers = withChatGptRefresh(async () => {
    rotations++;
    return { type: "oauth", access: Redacted.make("fresh"), refresh: Redacted.make("host-rotated"), expires: Date.now() + 7200_000 };
  });
  const unavailableCredentials: readonly PersistedAuthStore[] = [{}, { chatgpt: [] }, { chatgpt: [account("one", 60), account("two", 60)] }];
  for (const credentials of unavailableCredentials) {
    const unavailable = await host({ ...credentials, openai_api: apiKey("unrelated") });
    await expect(guidanceAuth(args("chatgpt"), { ...unavailable, providers })).rejects.toMatchObject({
      exitCode: 65, message: "Select a profile with one ChatGPT account.",
    });
    expect(rotations).toBe(0);
  }
  const source = await host({ chatgpt: [account("short", 60)] });
  for (const _arm of ["baseline", "candidate"]) {
    const bytes = await guidanceAuth(args("chatgpt"), { ...source, providers });
    const entry = JSON.parse(Redacted.value(bytes)).credentials.chatgpt[0];
    expect(entry.credential).toEqual({ type: "oauth", access: "fresh", expires: expect.any(Number) });
  }
  expect(rotations).toBe(1);
});

test("refuses missing and unsupported routes, empty profiles and invalid lifetimes", async () => {
  const source = await host({ deepseek: apiKey("other"), chatgpt: [account("one", 7200)] });
  await expect(guidanceAuth(args("openai_api"), source)).rejects.toThrow();
  await expect(guidanceAuth(args("opencode_go"), source)).rejects.toThrow("the selected profile holds no opencode_go credential");
  for (const invalid of [args("deepseek"), args("chatgpt,deepseek"), args("chatgpt,chatgpt"), args("chatgpt,"), ["", "chatgpt", "3600"], ["source", "chatgpt", "0"], ["source", "chatgpt", "1.5"], [...args("chatgpt"), "extra"]]) {
    await expect(guidanceAuth(invalid, source)).rejects.toThrow("Usage");
  }
});

const selectedAccount = account("selected", 7200);
const accessOnlyAccount = { ...selectedAccount, credential: { type: "oauth", access: selectedAccount.credential.access, expires: selectedAccount.credential.expires } };
const benchmark = { profile: "benchmark", modelAccess: [], credentials: { chatgpt: [accessOnlyAccount] } };
const twoGoAccounts = [
  goAccount,
  {
    id: "other-go", identity: "other-go@example.com", lineageId: crypto.randomUUID(),
    credential: { type: "api_key" as const, key: "another-synthetic-key" },
  },
];
const snapshotRefusal = /^Expected one access-only benchmark auth snapshot with exactly one account for each selected provider\.$/;

test("refuses to export either of two subscription API key accounts", async () => {
  const source = await host({ opencode_go: twoGoAccounts });
  await expect(guidanceAuth(args("opencode_go"), source)).rejects.toThrow("this profile has 2 opencode_go accounts");
});

test.each([
  ["refresh token", { ...benchmark, credentials: { chatgpt: [selectedAccount] } }, "chatgpt"],
  ["unknown field", { ...benchmark, credentials: { chatgpt: [{ ...accessOnlyAccount, extra: "private-value" }] } }, "chatgpt"],
  ["another profile", { ...benchmark, profile: "different" }, "chatgpt"],
  ["another provider", benchmark, "anthropic_api"],
  ["an additional provider", { ...benchmark, credentials: { ...benchmark.credentials, openai_api: apiKey("private-value") } }, "chatgpt"],
  ["no subscription account", { ...benchmark, credentials: { chatgpt: [] } }, "chatgpt"],
  ["multiple subscription accounts", { ...benchmark, credentials: { chatgpt: [accessOnlyAccount, { ...accessOnlyAccount, id: "extra", identity: "extra@example.com" }] } }, "chatgpt"],
  ["no subscription API key account", { ...benchmark, credentials: { opencode_go: [] } }, "opencode_go"],
  ["multiple subscription API key accounts", { ...benchmark, credentials: { opencode_go: twoGoAccounts } }, "opencode_go"],
  ["an additional provider beside subscription API key", { ...benchmark, credentials: { opencode_go: [goAccount], openai_api: apiKey("private-value") } }, "opencode_go"],
  ["an OAuth subscription API key account", { ...benchmark, credentials: { opencode_go: [accessOnlyAccount] } }, "opencode_go"],
  ["multiple Claude logins", { profile: "benchmark", modelAccess: [], credentials: {}, externalLogins: { claude_agent_sdk: [{ access: "token-a" }, { access: "token-b" }] } }, "claude_agent_sdk"],
])("refuses a worker snapshot with %s and does not disclose its contents", (_label, snapshot, provider) => {
  expect(() => validateGuidanceSnapshot(JSON.stringify(snapshot), provider)).toThrow(snapshotRefusal);
});

test("refuses a duplicate JSON member that would hide refresh bytes from the snapshot decoder", () => {
  const snapshot = JSON.stringify(benchmark).replace('"credential":', `"credential":${JSON.stringify(selectedAccount.credential)},"credential":`);
  expect(() => validateGuidanceSnapshot(snapshot, "chatgpt")).toThrow(snapshotRefusal);
});
