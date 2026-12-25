import { describe, expect, spyOn, test } from "bun:test";
import { Redacted, Schema } from "effect";
import * as fs from "node:fs";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Log } from "../../../../../../src/infra/diagnostics/log.js";
import type { OsAccount } from "../../../../../../src/infra/platform/os-account.js";
import { leaseDirectoryWatch } from "../../../../../../src/infra/platform/files/watched-directory-values.js";
import type { LauncherScope } from "../../../../../../src/infra/process-supervisor.js";
import type { ExternalLoginPorts } from "../../../../../../src/infra/providers/llm/access/access-provider.js";
import { loginClaudeAccount, logoutClaudeAccount, logoutProfileClaudeAccounts, profileClaudeAccounts, type ClaudeProfile } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/login/cli-login.js";
import { installedConfigSchema } from "../../../../../../src/orchestration/config/schema/schema.js";
import { createClaudeAgentSdkModule } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/module.js";
import { checkSetupToken } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/login/setup-token.js";
import type { LoginKey } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/login-observations.js";
import { LOGIN_ACCOUNTS_DIRECTORY } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/names.js";
import { temporaryDirectories, testDirectories } from "../../../../../helpers/directories.js";
import { HOLDS_DIRECTORY_VALUES, synchronousFileCalls } from "../../../../../helpers/held-directory-values.js";
import { refusingLauncher } from "../../../../../helpers/launcher-fake.js";
import { kernelPorts, moduleProcessServices } from "../../../../../helpers/module-kernel.js";
import { cliLoginFixtures, fakeCli, loginFailure, STATE, writeLogin } from "./_cli-login-fixtures.js";

const { place, profile } = cliLoginFixtures(temporaryDirectories());

describe("a pasted setup token", () => {
  const FIRST = "sk-ant-oat01-made-up-1111";
  const SECOND = "sk-ant-oat01-made-up-2222";
  const codeLogin = () => ({ oauthAccount: { accountUuid: "uuid-code", emailAddress: "code@example.com" } });
  const tokenFile = (configDir: string) => join(configDir, "setup-token.json");
  const stored = (configDir: string) => readFileSync(tokenFile(configDir), "utf8");
  const fileText = (token: string) => JSON.stringify({ version: 1, token });

  /** Ports whose person answers each question with the next of `answers`, and the refusals that the questions named. */
  function pasting(launcher: LauncherScope, ...answers: readonly string[]) {
    const refusals: (string | undefined)[] = [];
    const pending = [...answers];
    const loginPorts: ExternalLoginPorts = {
      launcher, onAuthorizeUrl: () => {},
      onManualCodeInput: async (refusal) => {
        refusals.push(refusal);
        const answer = pending.shift();
        return answer === undefined ? await new Promise(() => {}) : Redacted.make(answer);
      },
    };
    return { loginPorts, refusals };
  }

  /** The profile, whose Claude accepts every token except those in `refused`, and the tokens it was asked about. */
  function accepting(authDir: string, account: OsAccount, refused: readonly string[] = [], forgotten: LoginKey[] = []) {
    const checked: string[] = [];
    const claude: ClaudeProfile = {
      ...profile(authDir, account, forgotten),
      checkToken: async (_configDir, token) => {
        checked.push(Redacted.value(token));
        if (refused.includes(Redacted.value(token))) throw new Error("Claude refused this token.");
      },
    };
    return { claude, checked };
  }

  test("is an account of the profile named by its last four characters, lies in one owner-only file of its login folder, and never reaches the CLI", async () => {
    const { account, authDir, otherAuthDir } = place();
    const cli = fakeCli(account, codeLogin);
    const { claude, checked } = accepting(authDir, account);

    // A terminal wraps the printed token, so a copy of it can hold a line break.
    const first = await loginClaudeAccount(claude, pasting(cli.launcher, `  ${FIRST.slice(0, 15)}\n${FIRST.slice(15)} \n`).loginPorts);
    const second = await loginClaudeAccount(claude, pasting(cli.launcher, SECOND).loginPorts);

    expect(checked).toEqual([FIRST, SECOND]);
    expect(cli.pasted).toEqual([]);
    expect(cli.terminated()).toBe(2);
    expect(readdirSync(first.configDir)).toEqual(["setup-token.json"]);
    expect(stored(first.configDir)).toBe(fileText(FIRST));
    if (process.platform !== "win32") expect(fs.statSync(tokenFile(first.configDir)).mode & 0o777).toBe(0o600);
    const accounts = profileClaudeAccounts(authDir, account.home);
    expect(accounts.map(({ accountId, identity, configDir, token }) => ({ accountId, identity, configDir, token: token === undefined ? undefined : Redacted.value(token) })).toSorted((left, right) => left.identity.localeCompare(right.identity))).toEqual([
      { accountId: first.accountId, identity: "Setup token ••••1111", configDir: join(authDir, LOGIN_ACCOUNTS_DIRECTORY, first.accountId), token: FIRST },
      { accountId: second.accountId, identity: "Setup token ••••2222", configDir: join(authDir, LOGIN_ACCOUNTS_DIRECTORY, second.accountId), token: SECOND },
    ]);
    expect(JSON.stringify(accounts)).not.toContain(FIRST);
    expect(profileClaudeAccounts(otherAuthDir, account.home)).toEqual([]);
  });

  test("that is refused, or that the profile already holds, stores nothing and asks again with the reason, and the page's code still logs in", async () => {
    const { account, authDir, otherAuthDir } = place();
    const cli = fakeCli(account, codeLogin);
    const { claude, checked } = accepting(authDir, account, [SECOND]);
    const held = await loginClaudeAccount(claude, pasting(cli.launcher, FIRST).loginPorts);
    const { loginPorts, refusals } = pasting(cli.launcher, SECOND, FIRST, `pasted-code#${STATE}`);

    const login = await loginClaudeAccount(claude, loginPorts);

    expect(refusals).toEqual([undefined, "Claude refused this token.", "This profile already holds this token. Nothing was stored."]);
    expect(checked).toEqual([FIRST, SECOND]);
    expect(cli.pasted).toEqual([`pasted-code#${STATE}`]);
    expect(login.accountId).toBe("uuid-code");
    expect(existsSync(tokenFile(login.configDir))).toBe(false);
    expect(stored(held.configDir)).toBe(fileText(FIRST));
    // Each profile has its own accounts, so another one takes the same token.
    expect((await loginClaudeAccount(accepting(otherAuthDir, account).claude, pasting(cli.launcher, FIRST).loginPorts)).identity).toBe("Setup token ••••1111");
  });

  test("leaves no login folder when the person gives up after a refusal", async () => {
    const { account, authDir } = place();
    const cli = fakeCli(account, codeLogin);
    const controller = new AbortController();
    const { loginPorts, refusals } = pasting(cli.launcher, FIRST);

    await expect(loginClaudeAccount(accepting(authDir, account, [FIRST]).claude, {
      ...loginPorts, signal: controller.signal,
      onManualCodeInput: (refusal) => {
        if (refusal !== undefined) controller.abort();
        return loginPorts.onManualCodeInput?.(refusal) ?? new Promise(() => {});
      },
    })).rejects.toThrow("Login cancelled");

    expect(refusals).toEqual([undefined, "Claude refused this token."]);
    expect(readdirSync(join(authDir, LOGIN_ACCOUNTS_DIRECTORY))).toEqual([]);
  });

  test("is not stored once the login ended while Claude checked it", async () => {
    const { account, authDir } = place();
    const cli = fakeCli(account, codeLogin);
    const controller = new AbortController();
    const claude: ClaudeProfile = { ...profile(authDir, account), checkToken: async () => { controller.abort(); } };

    await expect(loginClaudeAccount(claude, { ...pasting(cli.launcher, FIRST).loginPorts, signal: controller.signal })).rejects.toThrow("Login cancelled");

    expect(readdirSync(join(authDir, LOGIN_ACCOUNTS_DIRECTORY))).toEqual([]);
  });

  test("that logs its account in again keeps the account, a refused one keeps the old token, and the page's code replaces it with the CLI's account", async () => {
    const { account, authDir } = place();
    const cli = fakeCli(account, codeLogin);
    const forgotten: LoginKey[] = [];
    const { claude } = accepting(authDir, account, ["sk-ant-oat01-made-up-bad"], forgotten);
    const before = await loginClaudeAccount(claude, pasting(cli.launcher, FIRST).loginPorts);

    const again = await loginClaudeAccount(claude, pasting(cli.launcher, "sk-ant-oat01-made-up-bad", SECOND).loginPorts, before);

    expect(again).toMatchObject({ accountId: before.accountId, configDir: before.configDir, identity: "Setup token ••••2222" });
    expect(stored(before.configDir)).toBe(fileText(SECOND));
    expect(forgotten).toEqual([]);

    const replaced = await loginClaudeAccount(claude, pasting(cli.launcher, `pasted-code#${STATE}`).loginPorts, again);
    expect(replaced.accountId).toBe("uuid-code");
    expect(existsSync(tokenFile(before.configDir))).toBe(false);
    expect(forgotten).toEqual([{ configDir: before.configDir, accountId: before.accountId }]);
  });

  /** The profile with one account that the CLI keeps: a login of its own, or a reference to one of another profile. */
  function cliKept(kind: "own" | "reference") {
    const { account, authDir, otherAuthDir } = place();
    const logins = join(authDir, LOGIN_ACCOUNTS_DIRECTORY);
    const configDir = join(kind === "own" ? authDir : otherAuthDir, LOGIN_ACCOUNTS_DIRECTORY, "a");
    writeLogin(join(configDir, ".claude.json"), codeLogin().oauthAccount);
    if (kind === "reference") {
      mkdirSync(logins, { recursive: true });
      writeFileSync(join(logins, "a.reference.json"), JSON.stringify({ version: 1, configDir }));
    }
    const [previous] = profileClaudeAccounts(authDir, account.home);
    if (previous === undefined) throw new Error("the profile holds no account");
    return { account, authDir, logins, configDir, previous };
  }

  test.each(["own", "reference"] as const)("that logs in again an account that the CLI keeps is a new account in its place: %s", async (kind) => {
    const { account, authDir, logins, configDir, previous } = cliKept(kind);
    const cli = fakeCli(account, codeLogin);
    const forgotten: LoginKey[] = [];
    const checkedIn: string[] = [];
    const claude: ClaudeProfile = { ...profile(authDir, account, forgotten), checkToken: async (directory) => { checkedIn.push(directory); } };

    const login = await loginClaudeAccount(claude, pasting(cli.launcher, FIRST).loginPorts, previous);

    expect(login).toMatchObject({ identity: "Setup token ••••1111", configDir: join(logins, login.accountId) });
    expect(login.referencePath).toBeUndefined();
    expect(checkedIn).toEqual([login.configDir]);
    expect(stored(login.configDir)).toBe(fileText(FIRST));
    expect(profileClaudeAccounts(authDir, account.home).map(({ accountId }) => accountId)).toEqual([login.accountId]);
    expect(readdirSync(logins)).toEqual([login.accountId]);
    expect(forgotten).toEqual([{ configDir, accountId: "uuid-code" }]);
    // The CLI logs its own login out. A shared login belongs to the other profile and stays as it was.
    expect(cli.runs.map(({ command, env }) => [command[2], env.CLAUDE_CONFIG_DIR])).toEqual(kind === "own" ? [["login", configDir], ["logout", configDir]] : [["login", configDir]]);
    expect(existsSync(configDir)).toBe(kind === "reference");
    if (kind === "reference") expect(readdirSync(configDir)).toEqual([".claude.json"]);
  });

  test.each(["own", "reference"] as const)("that is refused, or whose login is cancelled once it is stored, leaves an account that the CLI keeps and every file as they were: %s", async (kind) => {
    const { account, authDir, logins, configDir, previous } = cliKept(kind);
    const cli = fakeCli(account, codeLogin);
    const forgotten: LoginKey[] = [];
    const { claude } = accepting(authDir, account, [SECOND], forgotten);
    const entries = readdirSync(logins);
    const config = readFileSync(join(configDir, ".claude.json"), "utf8");
    const controller = new AbortController();
    // Flywheel ends the CLI once the token is stored. The person cancels at that moment, and the cancellation ends the CLI.
    const launcher: LauncherScope = { ...cli.launcher, spawnOwned: async (...launch) => {
      const owned = await cli.launcher.spawnOwned(...launch);
      return { ...owned, terminate: async () => {
        if (controller.signal.aborted) return await owned.terminate();
        controller.abort();
        return await owned.exited;
      } };
    } };
    const { loginPorts, refusals } = pasting(launcher, SECOND, FIRST);

    expect(await loginFailure(loginClaudeAccount(claude, { ...loginPorts, signal: controller.signal }, previous))).toBe("Login cancelled");

    expect(refusals).toEqual([undefined, "Claude refused this token."]);
    expect(readdirSync(logins)).toEqual(entries);
    expect(readFileSync(join(configDir, ".claude.json"), "utf8")).toBe(config);
    expect(profileClaudeAccounts(authDir, account.home)).toEqual([previous]);
    expect(forgotten).toEqual([]);
  });

  test("that replaces an account whose login does not log out stays, and the error names that account and what ends it", async () => {
    const { account, authDir, previous } = cliKept("own");
    const claude = accepting(authDir, account).claude;

    expect(await loginFailure(loginClaudeAccount(claude, pasting(fakeCli(account, codeLogin, 1).launcher, FIRST).loginPorts, previous)))
      .toBe("This profile now holds Setup token ••••1111, but the login of code@example.com did not end (The Claude CLI logout did not complete). Disconnect code@example.com to retry.");

    expect(profileClaudeAccounts(authDir, account.home).map(({ identity }) => identity).toSorted()).toEqual(["Setup token ••••1111", "code@example.com"]);
  });

  test.each(["token", "own", "reference"] as const)("is not stored when its account left the profile while Claude checked it: %s", async (kind) => {
    const { account, authDir, logins, previous } = kind === "token" ? { ...place(), logins: "", previous: undefined } : cliKept(kind);
    const cli = fakeCli(account, codeLogin);
    const held = previous ?? await loginClaudeAccount(accepting(authDir, account).claude, pasting(cli.launcher, FIRST).loginPorts);
    const claude: ClaudeProfile = { ...profile(authDir, account), checkToken: async () => {
      await logoutClaudeAccount(claude, held.accountId, { launcher: cli.launcher });
      // The CLI that still waits for its code writes into the folder again (CLI 2.1.332).
      if (kind !== "reference") mkdirSync(join(held.configDir, "telemetry"), { recursive: true });
    } };
    const controller = new AbortController();
    const { loginPorts, refusals } = pasting(cli.launcher, SECOND);

    expect(await loginFailure(loginClaudeAccount(claude, { ...loginPorts, signal: controller.signal, onManualCodeInput: (refusal) => {
      if (refusal !== undefined) controller.abort();
      return loginPorts.onManualCodeInput?.(refusal) ?? new Promise(() => {});
    } }, held))).toBe("Login cancelled");

    expect(refusals[1]).toBe("This account is no longer in the profile. Nothing was stored. Cancel this login, then add the token as a new account.");
    expect(profileClaudeAccounts(authDir, account.home)).toEqual([]);
    expect(existsSync(tokenFile(held.configDir))).toBe(false);
    if (kind !== "token") expect(readdirSync(logins)).toEqual(kind === "own" ? ["a"] : []);
  });

  test("that another sign-in stored while Claude checked it, or that its own account already holds, is refused", async () => {
    const { account, authDir } = place();
    const cli = fakeCli(account, codeLogin);
    const other = accepting(authDir, account);
    const held: ClaudeProfile = { ...profile(authDir, account), checkToken: async () => {
      if (profileClaudeAccounts(authDir, account.home).length === 0) await loginClaudeAccount(other.claude, pasting(cli.launcher, FIRST).loginPorts);
    } };
    const late = pasting(cli.launcher, FIRST, SECOND);
    const second = await loginClaudeAccount(held, late.loginPorts);
    expect(late.refusals).toEqual([undefined, "This profile already holds this token. Nothing was stored."]);

    const again = pasting(cli.launcher, SECOND, `${SECOND}-new`);
    await loginClaudeAccount(other.claude, again.loginPorts, second);

    expect(again.refusals).toEqual([undefined, "This profile already holds this token. Nothing was stored."]);
    expect(other.checked).toEqual([FIRST, `${SECOND}-new`]);
    expect(profileClaudeAccounts(authDir, account.home).map(({ identity }) => identity).toSorted()).toEqual(["Setup token ••••-new", "Setup token ••••1111"]);
  });

  test("is deleted by Disconnect and with its profile, without the CLI", async () => {
    const { account, authDir } = place();
    const cli = fakeCli(account, codeLogin);
    const forgotten: LoginKey[] = [];
    const { claude } = accepting(authDir, account, [], forgotten);
    const first = await loginClaudeAccount(claude, pasting(cli.launcher, FIRST).loginPorts);
    const second = await loginClaudeAccount(claude, pasting(cli.launcher, SECOND).loginPorts);
    const runs = cli.runs.length;

    await logoutClaudeAccount(claude, first.accountId, { launcher: cli.launcher });
    expect(profileClaudeAccounts(authDir, account.home).map(({ accountId }) => accountId)).toEqual([second.accountId]);
    await logoutProfileClaudeAccounts(claude, { launcher: cli.launcher });

    expect(readdirSync(join(authDir, LOGIN_ACCOUNTS_DIRECTORY))).toEqual([]);
    expect(cli.runs).toHaveLength(runs);
    expect(forgotten.map(({ accountId }) => accountId)).toEqual([first.accountId, second.accountId]);
  });

  test("in a file of an unknown format gives no account, and the file stays with one warning", () => {
    const { account, authDir } = place();
    const configDir = join(authDir, LOGIN_ACCOUNTS_DIRECTORY, "a");
    mkdirSync(configDir, { recursive: true });
    const text = JSON.stringify({ version: 2, token: FIRST });
    writeFileSync(tokenFile(configDir), text);
    const warning = spyOn(Log.create({ service: "provider-claude-agent-sdk" }), "warn").mockImplementation(() => {});
    try {
      expect(profileClaudeAccounts(authDir, account.home)).toEqual([]);
      expect(profileClaudeAccounts(authDir, account.home)).toEqual([]);
      expect(warning.mock.calls).toEqual([[expect.any(String), { path: tokenFile(configDir) }]]);
    } finally {
      warning.mockRestore();
    }
    expect(readFileSync(tokenFile(configDir), "utf8")).toBe(text);
  });

  // Only a platform that holds values reads the logins less often than it is asked.
  test.if(HOLDS_DIRECTORY_VALUES)("is read once while a confirmed watch holds the profile directory, and again after another process renewed it", async () => {
    const { account, authDir } = place();
    const cli = fakeCli(account, codeLogin);
    const { configDir } = await loginClaudeAccount(accepting(authDir, account).claude, pasting(cli.launcher, FIRST).loginPorts);
    const held = () => profileClaudeAccounts(authDir, account.home).map(({ identity }) => identity);
    const lease = leaseDirectoryWatch(authDir);
    await lease.revalidate(true);
    const calls = synchronousFileCalls();
    try {
      expect(held()).toEqual(["Setup token ••••1111"]);
      const first = calls.count();
      for (let request = 0; request < 20; request += 1) held();
      expect(calls.count()).toBe(first);
      writeFileSync(tokenFile(configDir), fileText(`${SECOND}-longer`));
      await lease.revalidate(true);
      expect(held()).toEqual(["Setup token ••••nger"]);
    } finally {
      calls.restore();
      lease.release();
    }
  });

  test("offers the MCP module no connectors of a setup token", async () => {
    const { account, authDir } = place();
    await loginClaudeAccount(accepting(authDir, account).claude, pasting(fakeCli(account, codeLogin).launcher, FIRST).loginPorts);
    writeLogin(join(authDir, LOGIN_ACCOUNTS_DIRECTORY, "b", ".claude.json"), { accountUuid: "uuid-person", emailAddress: "person@example.com" });
    const service = createClaudeAgentSdkModule({ account: () => account }).service;
    const instance = service.create(moduleProcessServices({ onSelectionChanged: () => () => {}, directories: { ...testDirectories(account.home), userDataRoot: join(account.home, ".flywheel") }, config: { ...kernelPorts().config, snapshot: () => ({ revision: 1, config: Schema.decodeUnknownSync(installedConfigSchema())({}), warnings: [], diagnostics: [], sourceIdentity: "test", status: { kind: "valid" } }) } }));
    try {
      expect((await instance.logins()).map(({ identity }) => identity)).toEqual(["person@example.com"]);
    } finally {
      await instance.dispose();
    }
  });

  test.each([
    ["a counted token", async () => ({ totalTokens: 7, refused: false }), undefined],
    ["a login without the check's model", async () => ({ totalTokens: 0, refused: true, failedStatus: 404 }), undefined],
    ["a refused token", async () => ({ totalTokens: 0, refused: false, failedStatus: 401 }), { fault: "refused", message: expect.stringContaining("HTTP 401") }],
    ["another error of the service", async () => ({ totalTokens: 0, refused: false, failedStatus: 529 }), { fault: "error-status", message: expect.stringContaining("HTTP 529") }],
    ["no answer", async () => ({ totalTokens: 0, refused: false }), { fault: "no-answer" }],
    // The engine's error can quote its environment, so the reason leaves it out.
    ["an engine that cannot start", async () => { throw new Error(`exited with ${FIRST}`); }, { fault: "engine-failed", message: expect.not.stringContaining(FIRST) }],
  ] as const)("checks a pasted setup token with the engine's free count, in the engine's environment only: %s", async (_name, probeModel, refusal) => {
    const { account, authDir } = place();
    const configDir = join(authDir, LOGIN_ACCOUNTS_DIRECTORY, "a");
    const given: (string | undefined)[] = [];
    const checked = checkSetupToken(configDir, Redacted.make(FIRST), { launcher: refusingLauncher, signal: new AbortController().signal }, {
      account: () => account,
      probeModel: async (config) => { given.push(config.engineToken === undefined ? undefined : Redacted.value(config.engineToken)); return await probeModel(); },
    });

    if (refusal === undefined) await checked;
    else await expect(checked).rejects.toMatchObject(refusal);
    expect(given).toEqual([FIRST]);
    expect(existsSync(configDir)).toBe(false);
  });
});
