import { collapseHome } from "../../../../infra/platform/files/home-path.js";
import type { ExternalLoginProblem } from "../../../../infra/providers/llm/access/access-provider.js";
import { existsSync } from "node:fs";
import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { keychainUnlocked } from "../../../../infra/platform/macos-keychain.js";
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js";
import type { ModuleHealthReport } from "../../../app-service/definitions/commands/module-health.js";
import { cliAccount, observationsOf, type ClaudeAgentSdkSeams } from "../cli-launch.js";
import { cliLoginAccount, loginDirectories } from "./cli-login.js";
import { enginePath } from "../../../../infra/providers/claude-engine.js";
import { readEngineVersion } from "../../../../infra/providers/engine-version.js";
import { setupTokenPath } from "../names.js";
import { ENGINE_CANNOT_START, type LoginFailure, type RequestOutcome } from "../login-observations.js";
import { loginToken, type LoginToken, type TokenProbe } from "./login-token.js";
import type { ExternalAccount } from "../../../../infra/providers/auth/provider-account.js";

/** The step that repairs one failed login, as a person reads it beside the account. It names no account: the
 *  problem also becomes a project notification, whose text must hold no account subject data (ARCH-BOUNDARIES-015). */
function failureMessage(failure: LoginFailure): string {
  switch (failure) {
    case "login-rejected": return "Claude refused this account's login in this profile. Log in again.";
    case "program-exited": return "The Claude engine exited while it served a request of this account. Flywheel starts it again for the next request.";
    case "program-cannot-start": return ENGINE_CANNOT_START;
  }
}

/** The problems of the Claude logins of one auth profile, with no launch: each account whose last request in this
 *  process failed for its login, because its engine exited, or because its engine could not start. */
export function loginProblems(accounts: readonly ExternalAccount[], seams: ClaudeAgentSdkSeams): readonly ExternalLoginProblem[] {
  const observations = observationsOf(seams);
  return accounts.flatMap((account) => {
    const failure = observations.failure(account);
    return failure === undefined ? [] : [{ kind: failure, accountId: account.accountId, message: failureMessage(failure) }];
  });
}

/** Where the token of the login in `configDir` is kept, as a person reads it. */
function tokenStoreText(token: LoginToken, configDir: string): string {
  switch (token.kind) {
    case "present": return { file: "the credentials file in the login folder", keychain: "the macOS keychain", "setup-token": `the setup token file ${setupTokenPath(configDir)}` }[token.store];
    case "absent": return "none";
    case "unchecked": return `not checked, because ${token.reason}`;
  }
}

/** An account's status from its token alone, when no request of this process failed for it. */
function tokenStatus(token: LoginToken): string {
  switch (token.kind) {
    case "present": return "logged in";
    case "absent": return "needs login, because no token is stored for this account. Log in again from Authentication.";
    case "unchecked": return `its token was not checked, because ${token.reason}`;
  }
}

/** How a login's last request in this process ended, as a person reads it beside the account. */
function outcomeText(outcome: RequestOutcome | undefined): string {
  switch (outcome) {
    case undefined: return "none yet";
    case "served": return "served";
    case "login-rejected": return "login refused";
    case "program-exited": return "engine exited";
    case "program-cannot-start": return "engine could not start";
  }
}

/** What a token check of this process needs (`TokenProbe`), or why it cannot run: the account database names no
 *  account for this process (`cliAccount`). */
function tokenProbe(run: OwnedCommandRunner | undefined, seams: ClaudeAgentSdkSeams): TokenProbe | string {
  try {
    return { platform: seams.platform ?? process.platform, account: cliAccount(seams), run, keychainUnlocked };
  } catch (error) {
    return errorMessage(error);
  }
}

/** What a login folder of the profile holds when it serves no account: no login, a setup token file that this version
 *  cannot read, or an account that an earlier folder serves (`profileClaudeAccounts`). */
function unservedFolder(configDir: string, home: string): string {
  const held = cliLoginAccount(configDir);
  const folder = collapseHome(configDir, home);
  if (held === undefined && existsSync(setupTokenPath(configDir))) return `Login folder ${folder} holds a setup token file that Flywheel cannot read: ${setupTokenPath(folder)}.`;
  return held === undefined ? `Login folder ${folder} holds no Claude login.` : `Login folder ${folder} holds ${held.identity}, which an earlier login folder serves.`;
}

/**
 * The provider's section of `/doctor`: the engine that ships with Flywheel, the version it names, and each login
 * folder of the auth profile in `authDir`. A folder that serves an account shows the account's plan and status, where
 * its token is kept, and how its last request in this process ended; any other folder shows what it holds.
 * An account of a setup token is logged in; any other account is logged in only when the engine holds its token (`loginToken`), and an account record with no token needs
 * a login and attention, because its next request fails. The version comes from `<engine> --version` through `run`,
 * which reads no login. An engine that does not answer is a broken installation, which needs attention. Nothing here
 * shows a token or reads a credential file of the engine.
 */
export async function claudeLoginHealth(home: string, authDir: string, accountsOf: (authDir: string) => readonly ExternalAccount[], run: OwnedCommandRunner | undefined, seams: ClaudeAgentSdkSeams): Promise<ModuleHealthReport> {
  const accounts = accountsOf(authDir);
  const engine = seams.enginePath ?? enginePath();
  const findings: string[] = [];
  const details = [`Claude engine: ${collapseHome(engine, home)}`];
  let attention = false;
  if (run === undefined) {
    details.push("This runtime starts no program, so the engine's version is not read.");
  } else {
    try {
      details.push(`Version: ${await readEngineVersion(engine, run)}`);
    } catch (error) {
      attention = true;
      findings.push(`The Claude engine does not run: ${errorMessage(error)}. Reinstall Flywheel, or run bun install in a source checkout.`);
    }
  }
  if (accounts.length === 0) findings.push("No Claude account is logged in to this profile. Log in from Authentication.");
  const observations = observationsOf(seams);
  const probe = tokenProbe(run, seams);
  for (const configDir of loginDirectories(authDir, seams.account?.().home)) {
    const account = accounts.find((candidate) => candidate.configDir === configDir);
    if (account === undefined) {
      details.push(unservedFolder(configDir, home));
      continue;
    }
    const failure = observations.failure(account);
    const plan = account.plan === undefined ? "" : ` (${account.plan})`;
    const token = account.token !== undefined ? { kind: "present" as const, store: "setup-token" as const }
      : typeof probe === "string" ? { kind: "unchecked" as const, reason: probe } : await loginToken(configDir, probe);
    if (failure !== undefined || token.kind === "absent") attention = true;
    findings.push(`${account.identity}${plan}: ${failure === undefined ? tokenStatus(token) : failureMessage(failure)}`);
    const folder = collapseHome(configDir, home);
    details.push(
      `${account.identity} login folder: ${folder}`,
      `Token store: ${tokenStoreText(token, folder)}.`,
      `Last request in this process: ${outcomeText(observations.outcome(account))}.`,
    );
  }
  return { attention, findings, details };
}
