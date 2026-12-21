import "../../scripts/shipped-modules.js";
import { Redacted } from "effect";
import { visit } from "jsonc-parser";
import { fstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCliLauncher } from "../../src/cli/account-service/runtime-launch.js";
import { snapshotAuthProviders } from "../../src/cli/commands/headless-snapshot-auth.js";
import { Log } from "../../src/infra/diagnostics/log.js";
import { selectStartupDirectories, type StartupDirectories } from "../../src/infra/platform/files/directory-authorities.js";
import { applyWindowsPrivateDirectoryAcl } from "../../src/infra/platform/files/windows/windows-private-directory-acl.js";
import { createKeyResolver, createOwnedCredentialCommandRunner, type KeyResolver } from "../../src/infra/providers/auth/resolve-key.js";
import { isCredentialCollection } from "../../src/infra/providers/auth/store/auth-store-types.js";
import type { AccessProviderDefinition } from "../../src/infra/providers/llm/access/access-provider.js";
import { decodeHeadlessAuthSnapshot, HeadlessAuthAccountSelectionError, writeHeadlessAuthSnapshot, type HeadlessAuthSnapshot } from "../../src/orchestration/app-service/auth/headless/benchmark-auth-file.js";
import { AuthProfileManager } from "../../src/orchestration/auth/auth-profile-manager.js";
import { installedAccessProviderDefinitions } from "../../src/orchestration/module-contract/module-composition.js";
import { CLAUDE_TOKEN_KEYCHAIN_ITEMS, snapshotEnvironment } from "../shared/claude-setup-token.js";

interface AuthHost {
  readonly directories: StartupDirectories;
  readonly providers: readonly AccessProviderDefinition[];
  readonly resolveKey: KeyResolver;
  readonly environment: { readonly [name: string]: string | undefined };
  readonly readKeychain?: (item: string) => Promise<string | undefined>;
}

const PROVIDERS = new Set(["chatgpt", "claude_agent_sdk", "openai_api", "anthropic_api", "opencode_go"]);
const USAGE = "Usage: guidance-auth.ts PROFILE PROVIDER MIN_VALID_SECONDS\n       guidance-auth.ts --resolve-profile NAME";
const PROFILE_REFUSAL = "Guidance auth profile resolution failed. Select an existing profile by ID or unique display name.";
const SNAPSHOT_REFUSAL = "Expected one access-only benchmark auth snapshot for the selected provider.";
const CLAUDE_TOKEN_REFUSAL = `Claude setup token unavailable or ambiguous. Set CLAUDE_CODE_OAUTH_TOKEN or select one of ${CLAUDE_TOKEN_KEYCHAIN_ITEMS.join(" and ")} with GUIDANCE_CLAUDE_KEYCHAIN_ITEM.`;
const CHATGPT_ACCOUNT_REFUSAL = "Select a profile with one ChatGPT account.";
const CLAUDE_TOKEN_EXIT = 64;
const CHATGPT_ACCOUNT_EXIT = 65;

class AuthRefusal extends Error {
  constructor(message: string, readonly exitCode = 1) {
    super(message);
  }
}

/** Returns the selected access credential as a redacted value. Throws a refusal without credential content. */
export function validateGuidanceSnapshot(data: string, provider: string): Redacted.Redacted<string> {
  try {
    const snapshot = decodeHeadlessAuthSnapshot(data, installedAccessProviderDefinitions());
    // The treatment receives the original bytes. JSON.parse drops earlier values for duplicate member names.
    const objectKeys: Set<string>[] = [];
    visit(data, {
      onObjectBegin() { objectKeys.push(new Set()); },
      onObjectProperty(key) {
        const keys = objectKeys.at(-1);
        if (keys?.has(key)) throw new AuthRefusal(SNAPSHOT_REFUSAL);
        keys?.add(key);
      },
      onObjectEnd() { objectKeys.pop(); },
    });
    return requireSelectedAccount(snapshot, provider);
  } catch {
    throw new AuthRefusal(SNAPSHOT_REFUSAL);
  }
}

function requireSelectedAccount(snapshot: HeadlessAuthSnapshot, provider: string): Redacted.Redacted<string> {
  if (snapshot.profile !== "benchmark" || !PROVIDERS.has(provider)) throw new AuthRefusal(SNAPSHOT_REFUSAL);
  const credentialIds = Object.keys(snapshot.credentials);
  const loginProviders = snapshot.externalLogins?.size ?? 0;
  if (provider === "claude_agent_sdk") {
    const tokens = snapshot.externalLogins?.get(provider);
    const token = tokens?.[0];
    if (credentialIds.length !== 0 || loginProviders !== 1 || tokens?.length !== 1 || !token || /\s/u.test(Redacted.value(token))) {
      throw new AuthRefusal(CLAUDE_TOKEN_REFUSAL, CLAUDE_TOKEN_EXIT);
    }
    return token;
  }
  if (credentialIds.length !== 1 || credentialIds[0] !== provider || loginProviders !== 0) throw new AuthRefusal(SNAPSHOT_REFUSAL);
  const credential = snapshot.credentials[provider];
  const account = isCredentialCollection(credential) && credential.length === 1 ? credential[0]?.credential : undefined;
  if (provider === "chatgpt") {
    if (account?.type !== "oauth") throw new AuthRefusal(CHATGPT_ACCOUNT_REFUSAL, CHATGPT_ACCOUNT_EXIT);
    return Redacted.make(account.access);
  }
  const access = provider === "opencode_go" ? account : credential;
  if (isCredentialCollection(access) || access?.type !== "api_key") throw new AuthRefusal(SNAPSHOT_REFUSAL);
  return Redacted.make(access.key);
}

async function claudeEnvironment(host: AuthHost) {
  const { CLAUDE_CODE_OAUTH_TOKEN: explicit, GUIDANCE_CLAUDE_KEYCHAIN_ITEM: selected } = host.environment;
  const item = selected ?? CLAUDE_TOKEN_KEYCHAIN_ITEMS[0];
  if ((explicit !== undefined && selected !== undefined) || !CLAUDE_TOKEN_KEYCHAIN_ITEMS.some(name => name === item)) {
    throw new AuthRefusal(CLAUDE_TOKEN_REFUSAL, CLAUDE_TOKEN_EXIT);
  }
  const token = explicit ?? await snapshotEnvironment(["claude_agent_sdk"], [item], {}, host.readKeychain)
    .then((environment) => environment.CLAUDE_CODE_OAUTH_TOKEN, () => undefined);
  if (!token || /\s/u.test(token)) throw new AuthRefusal(CLAUDE_TOKEN_REFUSAL, CLAUDE_TOKEN_EXIT);
  return { CLAUDE_CODE_OAUTH_TOKEN: token };
}

/** Export PROFILE PROVIDER MIN_VALID_SECONDS for a trusted guidance worker.
 * Refresh a short-lived ChatGPT credential on the host. Refuse ambiguous or insufficient access.
 * Remove the private stage before returning the snapshot. */
export async function guidanceAuth(args: readonly string[], host: AuthHost): Promise<Redacted.Redacted<string>> {
  const [selector, provider, seconds] = args;
  const minimum = Number(seconds);
  if (args.length !== 3 || !selector?.trim() || !provider || !PROVIDERS.has(provider) || !Number.isSafeInteger(minimum) || minimum <= 0) {
    throw new AuthRefusal(USAGE);
  }
  const environment = provider === "claude_agent_sdk" ? await claudeEnvironment(host) : {};
  const stage = mkdtempSync(join(tmpdir(), "flywheel-auth-bundle-"));
  try {
    applyWindowsPrivateDirectoryAcl(stage);
    const output = join(stage, "auth.json");
    await writeHeadlessAuthSnapshot({
      ...host.directories, selector, providerIds: [provider], environment, output, asProfile: "benchmark",
      ...(provider === "chatgpt" ? { minValidSeconds: minimum } : {}),
      providers: host.providers, resolveKey: provider === "claude_agent_sdk" ? async () => undefined : host.resolveKey,
    });
    const bytes = Redacted.make(readFileSync(output, "utf8"));
    requireSelectedAccount(decodeHeadlessAuthSnapshot(Redacted.value(bytes), host.providers), provider);
    return bytes;
  } catch (error) {
    if (provider === "chatgpt" && error instanceof HeadlessAuthAccountSelectionError) {
      throw new AuthRefusal(CHATGPT_ACCOUNT_REFUSAL, CHATGPT_ACCOUNT_EXIT);
    }
    throw error;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  Log.suppress();
  const args = process.argv.slice(2);
  const [command, selector] = args;
  const resolveProfile = command === "--resolve-profile" && args.length === 2;
  try {
    if (!resolveProfile && !fstatSync(1).isFIFO()) throw new AuthRefusal("Guidance auth requires a pipe on stdout.");
    const directories = selectStartupDirectories({ cwd: process.cwd(), env: process.env });
    if (resolveProfile) {
      if (!selector?.trim()) throw new AuthRefusal(USAGE);
      const profile = new AuthProfileManager({ ...directories, env: { FLYWHEEL_AUTH_PROFILE: selector } }).inspect();
      if (!profile.availableProfiles.some(({ id }) => id === profile.id)) throw new AuthRefusal(PROFILE_REFUSAL);
      await Bun.write(Bun.stdout, `${profile.id}\n`);
    } else {
      const launcher = await createCliLauncher();
      let snapshot: Redacted.Redacted<string>;
      try {
        snapshot = await guidanceAuth(args, {
          directories, providers: await snapshotAuthProviders(directories), environment: process.env,
          resolveKey: createKeyResolver(createOwnedCredentialCommandRunner(launcher.scope)),
        });
      } finally {
        await launcher.dispose();
      }
      await Bun.write(Bun.stdout, Redacted.value(snapshot));
    }
  } catch (error) {
    const fallback = resolveProfile ? PROFILE_REFUSAL : "Guidance auth export failed. Check the profile and select one account for the requested provider.";
    console.error(error instanceof AuthRefusal ? error.message : fallback);
    process.exitCode = error instanceof AuthRefusal ? error.exitCode : 1;
  }
}
