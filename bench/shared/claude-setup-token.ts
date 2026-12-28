// The Claude setup tokens of benchmark arms. A confined cell cannot read the
// login keychain, so the harness reads each token here, outside the sandbox,
// and gives it only to the process that serves the Claude route: the auth
// snapshot export of a Flywheel cell, or the Claude Code CLI of an
// external-harness arm.
import "../../scripts/shipped-modules.js";
import { join } from "node:path";
import { FLYWHEEL_DIR_NAME } from "../../src/infra/platform/files/project-state-directory.js";
import { loadAuthStoreWithDiagnostics } from "../../src/infra/providers/auth/store/auth-store.js";
import { getAuthStatusWithDiagnostics } from "../../src/orchestration/auth/auth-actions.js";
import { AuthProfileManager } from "../../src/orchestration/auth/auth-profile-manager.js";
import { installedCredentialProviderIds, installedCredentialSlotClassifier } from "../../src/orchestration/module-contract/module-composition.js";
import type { HeadlessBenchmarkInput } from "../../src/orchestration/modules/development/benchmark/execution/headless-execution.js";

/** What a cell's auth snapshot export keeps, and the variables that only the export process receives. */
type HeadlessAuthExport = NonNullable<HeadlessBenchmarkInput["authExport"]>;

/** The macOS keychain items (service names) that hold the tokens that `claude setup-token` made, one account each. */
export const CLAUDE_TOKEN_KEYCHAIN_ITEMS = ["flywheel-claude-oauth-token", "flywheel-claude-oauth-token-2"] as const;

/** The credential provider of Flywheel's Claude engine route, which takes the
 *  token that the person made with `claude setup-token` from TOKEN_VARIABLE. */
const CLAUDE_TOKEN_PROVIDER = "claude_agent_sdk";
const TOKEN_VARIABLE = "CLAUDE_CODE_OAUTH_TOKEN";

/** The environment of one auth snapshot export process. When `providers`
 *  enables the Claude engine route it adds the Claude tokens, one per line,
 *  which the export makes into one account each: the token of each macOS
 *  keychain item of `keychainItems` when every item holds one, else, when no
 *  item holds one, the launcher's own CLAUDE_CODE_OAUTH_TOKEN. Throws, naming
 *  the items and no token, when only some items hold a token or when no source
 *  holds one. No other process receives the tokens. */
export async function snapshotEnvironment(providers: readonly string[], keychainItems: readonly string[], env: Record<string, string | undefined> = process.env, readKeychain: (item: string) => Promise<string | undefined> = macosKeychainSecret): Promise<Record<string, string | undefined>> {
  if (!providers.includes(CLAUDE_TOKEN_PROVIDER)) return env;
  const tokens = await Promise.all(keychainItems.map((item) => readKeychain(item)));
  const missing = keychainItems.filter((_item, index) => tokens[index] === undefined);
  if (missing.length === 0) return { ...env, [TOKEN_VARIABLE]: tokens.join("\n") };
  if (missing.length < keychainItems.length) throw new Error(`the Claude arm names keychain items that hold no token: ${missing.join(", ")}; store the token that \`claude setup-token\` makes in each`);
  const token = env[TOKEN_VARIABLE];
  if (token === undefined || token.length === 0) throw new Error(`the Claude arm needs the token that \`claude setup-token\` makes: store it in the macOS keychain item ${keychainItems.join(", ")} or set ${TOKEN_VARIABLE}`);
  return { ...env, [TOKEN_VARIABLE]: token };
}

/** The password of the macOS keychain item whose service is `item`, or
 *  undefined off macOS or when no such item exists. */
async function macosKeychainSecret(item: string): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  const child = Bun.spawn(["security", "find-generic-password", "-s", item, "-w"], { stdout: "pipe", stderr: "ignore", windowsHide: true });
  const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return exitCode === 0 && stdout.trim().length > 0 ? stdout.trim() : undefined;
}

/** The variables of one process that `snapshotEnvironment` adds, without the rest of `env`. */
async function tokenVariables(keychainItems: readonly string[], readKeychain: (item: string) => Promise<string | undefined>): Promise<{ readonly [name: string]: string }> {
  const token = (await snapshotEnvironment([CLAUDE_TOKEN_PROVIDER], keychainItems, process.env, readKeychain))[TOKEN_VARIABLE];
  return token === undefined ? {} : { [TOKEN_VARIABLE]: token };
}

/** The auth snapshot export of a confined Flywheel cell of `authProfile`.
 *  When the profile connects the Claude engine route, the cell cannot use the
 *  profile's own Claude login, which lives in the login keychain, so the
 *  export names every credential provider that the profile stores plus the
 *  Claude route and carries the tokens of CLAUDE_TOKEN_KEYCHAIN_ITEMS. The
 *  snapshot then holds what an unfiltered export holds, with the setup tokens
 *  in place of the login. Returns undefined for a profile without the Claude
 *  route, whose export keeps the whole profile. Throws as `snapshotEnvironment`
 *  does when the tokens are unavailable. */
export async function cellAuthExport(accountHome: string, authProfile: string, projectRoot: string, readKeychain = macosKeychainSecret): Promise<HeadlessAuthExport | undefined> {
  const profile = await new AuthProfileManager({ userDataRoot: join(accountHome, FLYWHEEL_DIR_NAME), projectRoot, env: { FLYWHEEL_AUTH_PROFILE: authProfile } }).resolve();
  const load = loadAuthStoreWithDiagnostics(profile.directory, installedCredentialProviderIds(), installedCredentialSlotClassifier(), false);
  const claude = getAuthStatusWithDiagnostics(profile.directory, load).providers.find(({ providerId }) => providerId === CLAUDE_TOKEN_PROVIDER);
  if (claude === undefined || claude.accounts.length === 0) return undefined;
  return { providers: [...Object.keys(load.store), CLAUDE_TOKEN_PROVIDER], environment: await tokenVariables(CLAUDE_TOKEN_KEYCHAIN_ITEMS, readKeychain) };
}

/** The environment that a Claude Code CLI arm adds to its process: the token of
 *  the first of CLAUDE_TOKEN_KEYCHAIN_ITEMS, because the CLI takes one. The
 *  CLI's own shell commands inherit it. */
export async function claudeCodeTokenEnvironment(readKeychain = macosKeychainSecret): Promise<{ readonly [name: string]: string }> {
  return await tokenVariables(CLAUDE_TOKEN_KEYCHAIN_ITEMS.slice(0, 1), readKeychain);
}
