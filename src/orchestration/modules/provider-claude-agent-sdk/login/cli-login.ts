import { Redacted } from "effect";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, type Dirent } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { DebugLog } from "../../../../infra/diagnostics/debug-log.js";
import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { openContainedDirectory, openExistingContainedDirectory } from "../../../../infra/platform/files/descriptor-directory.js";
import type { ContainedDirectory } from "../../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js";
import { errnoCode } from "../../../../infra/platform/files/system-error.js";
import { heldDirectoryDerivation, noteDirectoryChange } from "../../../../infra/platform/files/watched-directory-values.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { osAccount } from "../../../../infra/platform/os-account.js";
import type { ExternalLoginPorts } from "../../../../infra/providers/llm/access/access-provider.js";
import { watchBrowserHandoff, type BrowserHandoff } from "../../../../infra/platform/browser-handoff.js";
import { BROWSER_HANDOFF_VARIABLE } from "../../../../infra/platform/executable-roles.js";
import type { ExternalUrlOpener } from "../../../../infra/substrate/output/notify/open-external-url.js";
import { runOwnedCommand } from "../../../../infra/owned-command.js";
import { isAuthProfileName } from "../../../../infra/platform/files/paths.js";
import type { LauncherScope } from "../../../../infra/process-supervisor.js";
import type { EngineHost } from "../../../../infra/providers/claude-engine.js";
import { cliLoginEnvironment } from "../engine/cli-environment.js";
import type { LoginKey } from "../login-observations.js";
import { pastedSetupToken, readSetupToken, removeSetupToken, setupTokenAccount, SetupTokenError, writeSetupToken } from "./setup-token.js";
import { globalConfigPath, LOGIN_ACCOUNTS_DIRECTORY, setupTokenPath } from "../names.js";
import type { ExternalAccount } from "../../../../infra/providers/auth/provider-account.js";

const REFERENCE_SUFFIX = ".reference.json";

/** The logins of a profile, as one read of its login folder and of each login found them. */
interface ProfileLogins {
  /** The own login folders and the validated shared login targets, in name order. */
  readonly locations: readonly LoginLocation[];
  /** The accounts that those locations hold, each once: the first location of an account serves it. */
  readonly accounts: readonly ClaudeAccount[];
  /** False when the folder, a login, or a reference was refused. That can heal with no change to a file. */
  readonly complete: boolean;
}

/** A turn start reads the logins of a profile directory many times, and they change only with the files that
 *  `loginInputs` lists, so the profile's watch holds them. */
const PROFILE_LOGINS = heldDirectoryDerivation<ProfileLogins>([LOGIN_ACCOUNTS_DIRECTORY], { listed: loginInputs, holds: ({ complete }) => complete });

/** This process added, changed, or removed a login of the profile in `authDir`. */
function noteLoginChange(authDir: string): void {
  noteDirectoryChange(authDir, LOGIN_ACCOUNTS_DIRECTORY);
}

const log = Log.create({ service: "provider-claude-agent-sdk" });
const warnedReferences = new Set<string>();
/** A logout ends well inside this bound; a CLI that does not is ended. */
const LOGOUT_TIMEOUT_MS = 30_000;
/** The longest CLI failure text that an error carries. */
const MAX_REASON_CHARS = 300;

/** Whether Claude extra usage can bill an account, as the CLI last recorded it. */
type CliExtraUsage = "enabled" | "disabled" | "unknown";

interface ClaudeAccount extends ExternalAccount {
  /** Disconnect removes this profile's token-free reference, not the shared login. */
  readonly referencePath?: string;
}

/** The reference file of an account that `profileClaudeAccounts` read from a shared login, which the generic account
 *  type carries through the auth layer unchanged. */
function referencePathOf(account: Pick<ExternalAccount, "configDir"> | undefined): string | undefined {
  return account !== undefined && "referencePath" in account && typeof account.referencePath === "string" ? account.referencePath : undefined;
}

/** The account details of one login. */
export interface CliLogin {
  readonly account: ExternalAccount;
  readonly extraUsage: CliExtraUsage;
  /** Whether the CLI's usage reports state extra usage. The CLI omits that state from the reports of an account whose
   *  `billingType` is `usage_based` (CLI 2.1.295), so no report of such an account shows which usage served a response. */
  readonly reportsExtraUsage: boolean;
  /** The account's email, which the CLI of a Claude login adds to the conversation as its `session_context`
   *  reminder. */
  readonly email?: string;
  /** Whether the engine may keep the login's token in Windows Credential Manager. Engine 2.1.296 uses that store on
   *  Windows only when the feature flag that it cached in this config (`tengu_windows_credman`) is on, or when
   *  `CLAUDE_CODE_FORCE_WINDOWS_CREDMAN` is 1, which no Flywheel engine receives. Otherwise it keeps the token in
   *  the credentials file. */
  readonly windowsCredentialManager: boolean;
}

interface ReadLogin {
  readonly mtimeMs: number;
  readonly size: number;
  readonly login: CliLogin | undefined;
}

/** The last read of each global config. The file also holds the CLI's project history, which can be megabytes, so
 *  a file whose size and time are unchanged is not parsed again. */
const readLogins = new Map<string, ReadLogin>();

function isRecord(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether extra usage can bill the account. After each response the CLI records the service's reason that extra
 * usage is off as `cachedExtraUsageDisabledReason`, and null when no reason keeps it off (CLI 2.1.295). A reason
 * that the service could not decide states nothing. Before its first response the CLI has only the account profile
 * that its login read, which states `hasExtraUsageEnabled`.
 */
function extraUsage(config: { readonly [key: string]: unknown }, oauthAccount: { readonly [key: string]: unknown }): CliExtraUsage {
  const reason = config.cachedExtraUsageDisabledReason;
  if (reason === null) return "enabled";
  if (typeof reason === "string") return reason === "fetch_error" || reason === "unknown" ? "unknown" : "disabled";
  const enabled = oauthAccount.hasExtraUsageEnabled;
  return enabled === true ? "enabled" : enabled === false ? "disabled" : "unknown";
}

function parseLogin(text: string, configDir: string): CliLogin | undefined {
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(config) || !isRecord(config.oauthAccount)) return undefined;
  const { accountUuid, emailAddress, planDisplayName } = config.oauthAccount;
  if (typeof accountUuid !== "string" || accountUuid.length === 0) return undefined;
  const email = typeof emailAddress === "string" && emailAddress.length > 0 ? emailAddress : undefined;
  return {
    ...(email === undefined ? {} : { email }),
    account: {
      accountId: accountUuid, identity: email ?? accountUuid, configDir,
      ...(typeof planDisplayName === "string" && planDisplayName.length > 0 ? { plan: planDisplayName } : {}),
      ...(config.oauthAccount.seatTier === "enterprise_usage_based" ? { billing: "metered" as const } : {}),
    },
    extraUsage: extraUsage(config, config.oauthAccount),
    reportsExtraUsage: config.oauthAccount.billingType !== "usage_based",
    windowsCredentialManager: isRecord(config.cachedGrowthBookFeatures) && config.cachedGrowthBookFeatures.tengu_windows_credman === true,
  };
}

/**
 * The login in `configDir`, or undefined when it holds none: the setup token that the person pasted there, else the
 * login that the CLI holds. Of a CLI's login it reads only the `oauthAccount`
 * object, whose `planDisplayName` some CLI releases record after a login (CLI 2.1.295) and whose `billingType` names how the account pays, and the extra-usage state of the CLI's global config, which name the account and hold no token. The token
 * stays in the CLI's own store, which Flywheel never reads. A missing, unreadable, or malformed file holds no login.
 * No file states the extra usage of a setup token, whose usage reports state it instead (CLI 2.1.306).
 */
export function cliLogin(configDir: string): CliLogin | undefined {
  try {
    return readCliLogin(configDir);
  } catch {
    return undefined;
  }
}

/** `cliLogin`, which throws when the file is there and cannot be read. */
function readCliLogin(configDir: string): CliLogin | undefined {
  const token = readSetupToken(configDir);
  if (token !== undefined) return { account: setupTokenAccount(configDir, token), extraUsage: "unknown", reportsExtraUsage: true, windowsCredentialManager: false };
  const path = globalConfigPath(configDir);
  const stats = statSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return undefined;
  const { size, mtimeMs } = stats;
  const read = readLogins.get(path);
  if (read?.size === size && read.mtimeMs === mtimeMs) return read.login;
  const login = parseLogin(readFileSync(path, "utf8"), configDir);
  readLogins.set(path, { size, mtimeMs, login });
  return login;
}

/** The account that the login in `configDir` holds (`cliLogin`). */
export function cliLoginAccount(configDir: string): ExternalAccount | undefined {
  return cliLogin(configDir)?.account;
}

/** The logins of the profile in `authDir`, held while a watch confirms the profile directory. When the files that
 *  they derive from cannot be listed, a change of them could not end the hold, so that read is not held. */
function profileLogins(authDir: string, accountHome?: string): ProfileLogins {
  const read = (): ProfileLogins => readProfileLogins(authDir, accountHome);
  try {
    return PROFILE_LOGINS.read(authDir, read, accountHome);
  } catch {
    return read();
  }
}

function readProfileLogins(authDir: string, accountHome: string | undefined): ProfileLogins {
  let entries: readonly Dirent[];
  try {
    entries = loginFolderEntries(authDir);
  } catch {
    return { locations: [], accounts: [], complete: false };
  }
  const locations = loginLocations(authDir, entries, accountHome);
  let complete = locations.filter(({ referencePath }) => referencePath !== undefined).length === entries.filter(isReference).length;
  const seen = new Set<string>();
  const accounts = locations.flatMap(({ configDir, referencePath }) => {
    let found: ExternalAccount | undefined;
    try {
      found = readCliLogin(configDir)?.account;
    } catch {
      complete = false;
    }
    if (found === undefined || seen.has(found.accountId)) return [];
    seen.add(found.accountId);
    return [referencePath === undefined ? found : { ...found, referencePath }];
  });
  return { locations, accounts, complete };
}

/** The entries of the profile's login folder: none when there is no folder. Throws when it cannot be listed. */
function loginFolderEntries(authDir: string): readonly Dirent[] {
  try {
    return readdirSync(join(authDir, LOGIN_ACCOUNTS_DIRECTORY), { withFileTypes: true });
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return [];
    throw error;
  }
}

function isReference(entry: Dirent): boolean {
  return !entry.isDirectory() && entry.name.endsWith(REFERENCE_SUFFIX);
}

/** The config directory that the reference file `name` of the login folder names. Throws for any other content. */
function referencedConfigDir(folder: ContainedDirectory, name: string): string {
  const text = folder.readFile(name, 16 * 1024);
  const reference: unknown = text === undefined ? undefined : JSON.parse(text.toString("utf8"));
  if (!isRecord(reference) || reference.version !== 1 || typeof reference.configDir !== "string" || !isAbsolute(reference.configDir)) throw new Error("invalid reference");
  return reference.configDir;
}

/** The files, relative to `authDir`, that the profile's logins derive from beside the login folder: the config and
 *  the setup token of each login, each reference, and the directories from the home of a referenced login down to it, because a link in
 *  place of one of them ends the reference. Throws when the folder or a reference cannot be read. */
function loginInputs(authDir: string): readonly string[] {
  const root = join(authDir, LOGIN_ACCOUNTS_DIRECTORY);
  const entries = loginFolderEntries(authDir);
  const paths = entries.filter((entry) => entry.isDirectory()).flatMap(({ name }) => [globalConfigPath(join(root, name)), setupTokenPath(join(root, name))]);
  const references = entries.filter(isReference);
  if (references.length > 0) {
    const folder = openExistingContainedDirectory(authDir, [LOGIN_ACCOUNTS_DIRECTORY], { noFollowBase: true });
    if (folder === undefined) throw new Error("the login folder is gone");
    try {
      for (const { name } of references) {
        let path = globalConfigPath(referencedConfigDir(folder, name));
        paths.push(join(root, name), path);
        while (basename(path) !== ".flywheel" && dirname(path) !== path) {
          path = dirname(path);
          paths.push(path);
        }
      }
    } finally {
      folder.close();
    }
  }
  return paths.map((path) => relative(authDir, path));
}

/** Own login folders and references to logins in the same OS account's normal Flywheel home. References never follow a link, including a Windows junction. */
function loginLocations(authDir: string, entries: readonly Dirent[], accountHome: string | undefined): readonly LoginLocation[] {
  const root = join(authDir, LOGIN_ACCOUNTS_DIRECTORY);
  // Normal profiles retain their directory-only startup cost.
  if (!entries.some(({ name }) => name.endsWith(REFERENCE_SUFFIX))) {
    return entries.filter((entry) => entry.isDirectory()).map(({ name }) => name).sort().map((name) => ({ configDir: join(root, name) }));
  }
  const names = entries.map(({ name }) => name).sort();
  const directory = openExistingContainedDirectory(authDir, [LOGIN_ACCOUNTS_DIRECTORY], { noFollowBase: true });
  if (directory === undefined) return [];
  try {
    const own = new Set(directory.directoryEntryNames());
    return names.flatMap((name) => {
      if (own.has(name)) return [{ configDir: join(root, name) }];
      if (!name.endsWith(REFERENCE_SUFFIX)) return [];
      const referencePath = join(root, name);
      try {
        const referenced = referencedConfigDir(directory, name);
        const home = accountHome ?? osAccount().home;
        const profiles = join(home, ".flywheel", "auth", "profiles");
        const parts = relative(profiles, referenced).split(sep);
        const [profile, logins] = parts;
        if (parts.length !== 3 || profile === undefined || !isAuthProfileName(profile) || logins !== LOGIN_ACCOUNTS_DIRECTORY) throw new Error("reference outside profile logins");
        const target = openExistingContainedDirectory(home, [".flywheel", "auth", "profiles", ...parts], { noFollowBase: true });
        if (target === undefined) throw new Error("missing reference target");
        try {
          // Keychain item names include this path. Preserve the account home's spelling after the no-follow walk.
          const configDir = join(profiles, ...parts);
          const config = target.readFile(".claude.json", 16 * 1024 * 1024);
          if (config === undefined || parseLogin(config.toString("utf8"), configDir) === undefined) throw new Error("reference target has no login");
          return [{ configDir, referencePath }];
        } finally {
          target.close();
        }
      } catch {
        if (!warnedReferences.has(referencePath)) {
          warnedReferences.add(referencePath);
          log.warn("a Claude login reference is invalid or unavailable; it is ignored and its file is kept", { referencePath });
        }
        return [];
      }
    });
  } finally {
    directory.close();
  }
}

/** The profile's own login folders and validated shared login targets, in name order. */
export function loginDirectories(authDir: string, accountHome?: string): readonly string[] {
  return profileLogins(authDir, accountHome).locations.map(({ configDir }) => configDir);
}

/** Writes references to every login of `sourceProfile` that the engine keeps into `destinationProfile`, and leaves source logins unchanged. A setup token serves only the profile that the person pasted it into. Rejects if a destination reference cannot be created.
 *
 *  @public
 *  `scripts/uat/harness.ts` calls it to give an isolated UAT home the subscription of the profile it clones. Knip does
 *  not trace scripts into the production project, so this export is not dead. */
export function writeClaudeLoginReferences(sourceProfile: string, destinationProfile: string): void {
  for (const configDir of loginDirectories(sourceProfile)) {
    const account = cliLoginAccount(configDir);
    if (account === undefined || account.token !== undefined) continue;
    const references = openContainedDirectory(destinationProfile, [LOGIN_ACCOUNTS_DIRECTORY], { privateDirectories: true, noFollowBase: true });
    try {
      if (!references.createExclusive(`${crypto.randomUUID()}${REFERENCE_SUFFIX}`, JSON.stringify({ version: 1, configDir }))) throw new Error("Claude login reference already exists");
    } finally {
      references.close();
      noteLoginChange(destinationProfile);
    }
  }
}

/** The Claude accounts of the auth profile in `authDir`, each once, in the order of `loginDirectories`. When two
 *  directories hold one account, the first one serves it. A new profile has none until the person logs in. */
export function profileClaudeAccounts(authDir: string, accountHome?: string): readonly ClaudeAccount[] {
  return profileLogins(authDir, accountHome).accounts;
}

/** The last line that the CLI wrote to stderr, which names why its command failed. It holds no token. */
function failureReason(stderr: string): string {
  const line = stderr.split(/\r?\n/u).map((entry) => entry.trim()).filter((entry) => entry.length > 0).at(-1);
  return line === undefined ? "" : `: ${line.slice(0, MAX_REASON_CHARS)}`;
}

/** The page that the person opens to sign in, which shows the code that the person pastes. `auth login` writes its
 *  stdout for the person, and the only URL that it writes there is this page, so the first `https://` URL of stdout
 *  is the page wherever it stands. CLI 2.1.332 prints it on its own line after "If the browser didn't open, visit:";
 *  earlier versions printed it on the same line. */
const SIGN_IN_URL = /https:\/\/\S+/u;
// oxlint-disable-next-line no-control-regex -- boundary: the CLI's output can carry terminal escape sequences
const TERMINAL_ESCAPES = /\u001B\[[0-9;?]*[A-Za-z]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/gu;
/** What the CLI writes to stderr for a pasted line that it cannot read as `code#state`: a part of the code, a web
 *  address, or the short code of a verification message (CLI 2.1.332). The CLI then waits for another line, which a
 *  login that asks the person once never sends. */
const REJECTED_CODE = /^That(?: doesn't look like the full code|'s a web address| looks like a verification code)\b/u;

/** Calls `onLine` with each line of `stream`, without terminal escape sequences, and returns the stream's last text. */
async function readText(stream: ReadableStream<Uint8Array> | undefined, onLine?: (line: string) => void): Promise<string> {
  if (stream === undefined) return "";
  const decoder = new TextDecoder();
  let text = "";
  let pending = "";
  for await (const chunk of stream) {
    const decoded = decoder.decode(chunk, { stream: true });
    text = (text + decoded).slice(-4 * MAX_REASON_CHARS);
    pending += decoded;
    const lines = pending.split(/\r?\n/u);
    pending = lines.pop() ?? "";
    for (const line of lines) onLine?.(line.replaceAll(TERMINAL_ESCAPES, ""));
  }
  if (pending.length > 0) onLine?.(pending.replaceAll(TERMINAL_ESCAPES, ""));
  return text;
}

/**
 * The line that the CLI reads for what the person pasted. The CLI reads `code#state` (CLI 2.1.295), which is the text
 * that the code page shows. The state is also in the URL that the CLI printed, so a person who pastes only the code
 * gets the state of that URL added. A pasted state that differs from the URL's is from another login, whose code
 * this CLI can never exchange: only the CLI that printed a URL holds the PKCE verifier of that login. That refusal
 * is the returned error.
 */
function codeLine(pasted: string, url: string): string | Error {
  const text = pasted.trim();
  const state = URL.parse(url)?.searchParams.get("state") ?? undefined;
  if (state === undefined) return text;
  const separator = text.indexOf("#");
  if (separator < 0) return `${text}#${state}`;
  if (text.slice(separator + 1) !== state) return new Error("The pasted code is from another login. Open the URL of this login, then paste the code that its page shows.");
  return text;
}

/** What the CLI runs as `BROWSER` when the login must open no page on this machine. The CLI runs `BROWSER <url>`
 * in place of its platform opener (CLI 2.1.296), and `true` does nothing. The CLI's own background sessions use the
 * same value. */
const NO_BROWSER = { BROWSER: "true" } as const;

/** How the login's page reaches a browser on this machine: the CLI's own opener, or the relay, in which the CLI runs
 *  the packaged Flywheel executable as its `BROWSER`, that helper writes the URL to `handoffPath`
 *  (`writeBrowserHandoff`), and this process opens it with `openBrowser`. */
type LoginBrowser = { readonly kind: "cli" } | { readonly kind: "relay"; readonly executable: string; readonly handoffPath: string; readonly openBrowser: ExternalUrlOpener };

/**
 * The relay on Windows, the CLI's own opener elsewhere. On Windows the CLI opens the page with `rundll32` in its own
 * environment, whose `USERPROFILE` and `LOCALAPPDATA` name the engine's home (`separatedEngineEnvironment`), and starts
 * it hidden: the browser then starts as a new hidden instance with an empty profile in that home, also when the
 * person's browser is open. `openBrowser` runs in the person's own environment. A source run has no executable that
 * can be the helper (`EngineHost.flywheelExecutable`), so its CLI keeps its own opener.
 */
function loginBrowser(host: EngineHost, openBrowser: ExternalUrlOpener): LoginBrowser {
  if (host.platform !== "win32" || host.flywheelExecutable === undefined) return { kind: "cli" };
  return { kind: "relay", executable: host.flywheelExecutable, handoffPath: join(host.temporaryDirectory, `browser-${crypto.randomUUID()}.url`), openBrowser };
}

/** Opens the page that the relay's helper handed off, once, and records the outcome without the URL. The CLI prints
 *  the page's URL whatever its `BROWSER` does, so a refused handoff or a failed open leaves the person the link. */
function openHandoff(handoff: BrowserHandoff, openBrowser: ExternalUrlOpener): void {
  const record = (outcome: "opened" | "refused" | "open_failed"): void => {
    DebugLog.record({ type: "provider.claude_sdk.login.browser_relay", payload: { outcome } });
  };
  if (handoff.kind === "refused") return record("refused");
  void openBrowser(handoff.url).then((opened) => record(opened ? "opened" : "open_failed"), () => record("open_failed"));
}

/**
 * Runs `claude auth login` for one config directory, through the launcher. With `ports.openBrowser`, the person is at
 * this machine and the CLI receives the callback itself; the CLI opens the browser, or on Windows the relay opens it
 * (`loginBrowser`). Without it, the login came from a client that can be on another machine, such as the phone, so
 * the CLI opens no page here and that client opens the printed URL. The URL it prints goes to `onAuthorizeUrl`, and a
 * code that the person pastes goes to the
 * CLI's standard input as `codeLine` writes it: the code is useless without the PKCE verifier that only this CLI
 * holds. Flywheel never sees the token of that login. A code goes in once, so a pasted code that Flywheel or the CLI
 * refuses ends the CLI with the reason, and the CLI never waits for a line that does not come.
 *
 * A pasted setup token goes to `takeToken` and never to the CLI. When `takeToken` refuses it, the CLI still waits, so
 * the person reads why and is asked again. When it takes the token, the CLI has nothing left to do and ends. The end
 * of the CLI aborts the signal of a `takeToken` that still runs, which then stores nothing.
 *
 * Resolves with what the person logged in with, a login that the CLI now holds or a setup token, and rejects when the
 * CLI fails, refuses the code, or the signal ends it.
 */
async function runCliLogin(configDir: string, host: EngineHost, ports: ExternalLoginPorts, takeToken: (token: Redacted.Redacted<string>, signal: AbortSignal) => Promise<void>): Promise<"cli-login" | "setup-token"> {
  const browser = ports.openBrowser === undefined ? undefined : loginBrowser(host, ports.openBrowser);
  const env = {
    ...cliLoginEnvironment({ ...host, configDir }),
    ...(browser === undefined ? NO_BROWSER : browser.kind === "relay" ? { BROWSER: browser.executable, [BROWSER_HANDOFF_VARIABLE]: browser.handoffPath } : {}),
  };
  const command = [host.enginePath, "auth", "login", "--claudeai", ...(ports.loginHint === undefined ? [] : ["--email", ports.loginHint])];
  ports.signal?.throwIfAborted();
  // The private temporary directory holds no project, so the engine reads no project's `claude` settings.
  const owned = await ports.launcher.spawnOwned(command, { env, cwd: host.temporaryDirectory });
  const stopRelay = browser?.kind === "relay" ? watchBrowserHandoff(browser.handoffPath, (handoff) => openHandoff(handoff, browser.openBrowser)) : undefined;
  const end = (): void => { void owned.terminate(); };
  let refusal: string | undefined;
  const refuse = (reason: string): void => {
    refusal ??= reason;
    end();
  };
  ports.signal?.addEventListener("abort", end, { once: true });
  const ended = new AbortController();
  const stopped = ports.signal === undefined ? ended.signal : AbortSignal.any([ended.signal, ports.signal]);
  let taking: Promise<string | undefined> | undefined;
  let tokenTaken = false;
  /** Asks for the code or a setup token until the person gives one that is not refused. */
  const askForCode = async (url: string, ask: NonNullable<ExternalLoginPorts["onManualCodeInput"]>): Promise<void> => {
    for (let tokenRefusal: string | undefined; ;) {
      const pasted = await ask(tokenRefusal);
      const token = pastedSetupToken(pasted);
      if (token === undefined) {
        const answer = codeLine(Redacted.value(pasted), url);
        if (answer instanceof Error) {
          refuse(answer.message);
          return;
        }
        // The pasted code goes to the CLI and nowhere else: it is never logged or kept.
        owned.stdin?.write(`${answer}\n`);
        void owned.stdin?.flush();
        return;
      }
      taking = takeToken(token, stopped).then(() => undefined, errorMessage);
      tokenRefusal = await taking;
      if (tokenRefusal === undefined) {
        tokenTaken = true;
        end();
        return;
      }
      if (stopped.aborted) return;
    }
  };
  let reported = false;
  const reportUrl = (line: string): void => {
    const url = SIGN_IN_URL.exec(line)?.[0];
    if (url === undefined || reported) return;
    reported = true;
    ports.onAuthorizeUrl?.({ url });
    // A client that ends its question without an answer leaves the login to the browser.
    if (ports.onManualCodeInput !== undefined) void askForCode(url, ports.onManualCodeInput).catch(() => {});
  };
  const reportRejection = (line: string): void => {
    const text = line.trim();
    if (REJECTED_CODE.test(text)) refuse(`The Claude CLI did not accept the pasted code: ${text.slice(0, MAX_REASON_CHARS)}`);
  };
  try {
    const [, stderr, exit] = await Promise.all([readText(owned.stdout, reportUrl), readText(owned.stderr, reportRejection), owned.exited]);
    if (ports.signal?.aborted) throw new Error("Login cancelled");
    if (refusal !== undefined) throw new Error(refusal);
    if (tokenTaken) return "setup-token";
    if (exit.code !== 0) throw new Error(`The Claude CLI login did not complete${failureReason(stderr)}`);
    return "cli-login";
  } finally {
    ended.abort();
    await taking;
    stopRelay?.();
    ports.signal?.removeEventListener("abort", end);
    void owned.stdin?.end();
  }
}

/** One auth profile's Claude logins, and what a change of them uses. */
export interface ClaudeProfile {
  readonly authDir: string;
  readonly host: EngineHost;
  /** The home whose Flywheel profiles a reference may name; this process's OS account's home when absent. */
  readonly accountHome?: string;
  /** Asks Claude whether it accepts a setup token, before Flywheel stores it (`checkSetupToken`). */
  readonly checkToken: (configDir: string, token: Redacted.Redacted<string>, ports: { readonly launcher: LauncherScope; readonly signal: AbortSignal }) => Promise<void>;
  /** Forgets what this process observed about a login that ended (`LoginObservations.forget`). */
  readonly forget: (login: LoginKey) => void;
}

interface LogoutPorts {
  readonly launcher: LauncherScope;
  readonly signal?: AbortSignal;
}

/** Where the profile holds one login: its own directory, or a reference to a login of another profile. */
type LoginLocation = Pick<ClaudeAccount, "configDir" | "referencePath">;

/** The entry of the profile that is the location: a reference's file, else the login's own directory. */
function locationPath(location: LoginLocation): string {
  return location.referencePath ?? location.configDir;
}

/** The locations of the profile whose login holds `accountId`, other than `except`. */
function locationsOf(profile: ClaudeProfile, accountId: string, except?: LoginLocation): readonly LoginLocation[] {
  const excluded = except === undefined ? undefined : locationPath(except);
  return profileLogins(profile.authDir, profile.accountHome).locations
    .filter((location) => locationPath(location) !== excluded && cliLoginAccount(location.configDir)?.accountId === accountId);
}

/** Throws what the ends of several locations left: the one failure itself, or every failure together. */
function throwFailures(failures: readonly unknown[], summary: string): void {
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, `${failures.length} ${summary}`);
}

/** Makes the folder of a new login of the profile, when it is not there yet. */
function makeLoginFolder(authDir: string, configDir: string): void {
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  noteLoginChange(authDir);
}

/** Throws when the profile already holds `token`, or no longer holds `previous`, the account to log in again. It reads
 *  the files themselves, because a watch reports a change of another process only later. The account decides, and not
 *  its folder: a CLI that still waits for its code makes a removed folder again (CLI 2.1.332). */
function requireStorable({ authDir, accountHome }: ClaudeProfile, token: Redacted.Redacted<string>, previous: ExternalAccount | undefined): void {
  const { accounts } = readProfileLogins(authDir, accountHome);
  if (previous !== undefined && !accounts.some(({ accountId }) => accountId === previous.accountId)) {
    throw new SetupTokenError("account-gone", "This account is no longer in the profile. Nothing was stored. Cancel this login, then add the token as a new account.");
  }
  if (accounts.some((account) => account.token !== undefined && Redacted.value(account.token) === Redacted.value(token))) {
    throw new SetupTokenError("duplicate", "This profile already holds this token. Nothing was stored.");
  }
}

/**
 * Stores a setup token that the person pasted as the login in `configDir`, after Claude accepted it. Rejects with the
 * reason, and stores nothing, when Claude does not accept it and when the profile cannot take it (`requireStorable`).
 */
async function takeSetupToken(profile: ClaudeProfile, configDir: string, previous: ExternalAccount | undefined, token: Redacted.Redacted<string>, ports: { readonly launcher: LauncherScope; readonly signal: AbortSignal }): Promise<void> {
  const record = (outcome: "stored" | SetupTokenError["fault"] | "cancelled" | "failed"): void => {
    DebugLog.record({ type: "provider.claude_sdk.login.setup_token", payload: { login: basename(configDir), outcome } });
  };
  try {
    requireStorable(profile, token, previous);
    makeLoginFolder(profile.authDir, configDir);
    await profile.checkToken(configDir, token, ports);
    ports.signal.throwIfAborted();
    // Another sign-in or a Disconnect can have changed the profile during the check.
    requireStorable(profile, token, previous);
    writeSetupToken(configDir, token);
    record("stored");
  } catch (error) {
    record(error instanceof SetupTokenError ? error.fault : ports.signal.aborted ? "cancelled" : "failed");
    throw error;
  }
}

/**
 * Logs in with the CLI's own command, or with a setup token that the person pastes in place of the CLI's code, and
 * returns the account that the profile then holds. `previous` logs in again in that account's location. Without it, the
 * login uses a new directory of this profile, so the login belongs to this profile alone, even when the person's own
 * `claude` installation or another profile holds the same account.
 *
 * A setup token does not say whose it is, so in place of a login that the CLI keeps it is an account of its own, in a
 * new directory, and `previous` then ends as Disconnect would end it. A login that already is a setup token keeps its
 * directory and its account.
 *
 * One account has one location per profile. A new directory that the login does not leave as a new account is
 * removed: a failed login leaves nothing in it, and a completed login that holds no account, or an account that
 * another location of the profile already holds, logs out first. Without that logout the CLI would keep a stored
 * login that Flywheel never shows and can never end. A login again that leaves `previous`'s location with an account
 * that another location of the profile holds keeps the location that the person just logged in, and retires the
 * other one as Disconnect would end it. It rejects, after it tried every location that must end, when one of them did
 * not, and the login that the person just made stays.
 * A login again that leaves `previous`'s location with another account, or with none, forgets `previous`'s login
 * there (`ClaudeProfile.forget`).
 */
export async function loginClaudeAccount(profile: ClaudeProfile, ports: ExternalLoginPorts, previous?: ExternalAccount): Promise<ClaudeAccount> {
  const { authDir, host } = profile;
  const referencePath = referencePathOf(previous);
  const newDirectory = join(authDir, LOGIN_ACCOUNTS_DIRECTORY, crypto.randomUUID());
  const cliDirectory = previous?.configDir ?? newDirectory;
  const tokenDirectory = previous?.token === undefined ? newDirectory : cliDirectory;
  const created = previous === undefined;
  if (created) makeLoginFolder(authDir, cliDirectory);
  let configDir: string | undefined;
  try {
    const held = await runCliLogin(cliDirectory, host, ports, (token, signal) => takeSetupToken(profile, tokenDirectory, previous, token, { launcher: ports.launcher, signal }));
    // The CLI now holds a login of its own there, so a setup token that the location held serves no more.
    if (held === "cli-login") removeSetupToken(cliDirectory);
    configDir = held === "cli-login" ? cliDirectory : tokenDirectory;
  } finally {
    if (configDir !== newDirectory) rmSync(newDirectory, { recursive: true, force: true });
    noteLoginChange(authDir);
    // A shared login changed in the profile that owns it too.
    if (referencePath !== undefined) noteLoginChange(dirname(dirname(cliDirectory)));
  }
  const account = cliLoginAccount(configDir);
  /** The account whose login the person replaced with a token in a new directory. */
  const replaced = configDir === cliDirectory ? undefined : previous;
  // The location no longer holds `previous`'s account, so that login ended here: its question and waiting runs end.
  if (previous !== undefined && replaced === undefined && account?.accountId !== previous.accountId) profile.forget({ configDir, accountId: previous.accountId });
  const location = { configDir, ...(referencePath === undefined || replaced !== undefined ? {} : { referencePath }) };
  const ending = account === undefined ? [] : locationsOf(profile, (replaced ?? account).accountId, location);
  if (account === undefined || (created && ending.length > 0)) {
    if (created) await endLocation({ configDir }, profile, ports);
    throw new Error(account === undefined ? "The Claude CLI completed its login but holds no account" : `The Claude account ${account.identity} is already added`);
  }
  // Routing serves an account from its first location in name order, so the login completes only when it is the
  // account's one location. A location that does not end keeps its files for the person's next attempt.
  const failures: unknown[] = [];
  for (const old of ending) {
    const outcome = await endLocation(old, profile, ports).then(() => "retired" as const, (error: unknown) => {
      failures.push(error);
      return "failed" as const;
    });
    DebugLog.record({ type: "provider.claude_sdk.login.retired", payload: {
      kind: old.referencePath === undefined ? "directory" : "reference", retired: basename(locationPath(old)), kept: basename(locationPath(location)), outcome,
    } });
  }
  if (failures.length > 0) {
    const reasons = failures.map(errorMessage).join("; ");
    // The same token again is refused as one that the profile holds, so only Disconnect ends the replaced account.
    if (replaced !== undefined) throw new AggregateError(failures, `This profile now holds ${account.identity}, but the login of ${replaced.identity} did not end (${reasons}). Disconnect ${replaced.identity} to retry.`);
    const others = failures.length === 1 ? "another login of the account in this profile" : `${failures.length} other logins of the account in this profile`;
    throw new AggregateError(failures, `The Claude CLI logged in to ${account.identity}, but ${others} did not end (${reasons}). Log in to the account again to retry.`);
  }
  return { ...account, ...location };
}

/** Ends one location: removes a shared login's reference without running the CLI, or else logs its login out with
 *  the CLI's own command, unless the login is a setup token, of which the CLI keeps nothing, and removes the login's directory, which holds nothing else that Flywheel or the person
 *  needs. Then it forgets what this process observed about the login, so no waiting request or question of this
 *  profile outlives the location. The login of the same account in another profile, or in the person's own `claude`
 *  installation, has its own directory and keychain item, so it stays. */
async function endLocation(location: LoginLocation, { authDir, host, forget }: ClaudeProfile, ports: LogoutPorts): Promise<void> {
  const { configDir, referencePath } = location;
  const account = cliLoginAccount(configDir);
  try {
    if (referencePath !== undefined) rmSync(referencePath, { force: true });
    else {
      if (account?.token === undefined) await logoutCli(configDir, host, ports);
      // First, so that a folder that cannot go, such as one that a running engine holds open on Windows, keeps no token.
      else removeSetupToken(configDir);
      rmSync(configDir, { recursive: true, force: true });
    }
  } finally {
    // A logout that failed can have changed the login too.
    noteLoginChange(authDir);
  }
  if (account !== undefined) forget({ configDir, accountId: account.accountId });
}

/** Logs out the login that the CLI holds in `configDir`, with the CLI's own command. */
async function logoutCli(configDir: string, host: EngineHost, ports: LogoutPorts): Promise<void> {
  const env = cliLoginEnvironment({ ...host, configDir });
  const result = await runOwnedCommand(ports.launcher, [host.enginePath, "auth", "logout"], { env, cwd: host.temporaryDirectory, timeoutMs: LOGOUT_TIMEOUT_MS, ...(ports.signal === undefined ? {} : { signal: ports.signal }) });
  if (result.exitCode !== 0) throw new Error(`The Claude CLI logout did not complete${failureReason(result.stderr)}`);
}

/** Disconnects one account from the profile: ends every location of the profile that holds `accountId`
 *  (`endLocation`). An account that no location holds is already gone. Rejects after it tried every location when
 *  one of them did not end. */
export async function logoutClaudeAccount(profile: ClaudeProfile, accountId: string, ports: LogoutPorts): Promise<void> {
  const failures: unknown[] = [];
  for (const location of locationsOf(profile, accountId)) {
    try {
      await endLocation(location, profile, ports);
    } catch (error) {
      failures.push(error);
    }
  }
  throwFailures(failures, "Claude CLI logins of the account did not end");
}

/** Ends every location of the profile (`endLocation`), one that another directory hides too, before the profile's
 *  directory goes, and removes every reference file, an invalid one too. The CLI keeps each token in its own store,
 *  such as the macOS keychain, so removing the directory alone would leave a token that nothing can show or end.
 *  Rejects after it tried every login when one of them did not end. */
export async function logoutProfileClaudeAccounts(profile: ClaudeProfile, ports: LogoutPorts): Promise<void> {
  const failures: unknown[] = [];
  for (const location of profileLogins(profile.authDir, profile.accountHome).locations) {
    if (cliLoginAccount(location.configDir) === undefined) continue;
    try {
      await endLocation(location, profile, ports);
    } catch (error) {
      failures.push(error);
    }
  }
  const root = join(profile.authDir, LOGIN_ACCOUNTS_DIRECTORY);
  if (existsSync(root)) {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() && entry.name.endsWith(REFERENCE_SUFFIX)) rmSync(join(root, entry.name), { force: true });
    }
    noteLoginChange(profile.authDir);
  }
  throwFailures(failures, "Claude CLI logins of the profile did not end");
}
