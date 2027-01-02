import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { privateTemporaryRoot } from "../../../infra/platform/files/private-temporary-root.js";
import type { ClaudeLoginEngines } from "../../../infra/providers/claude-engine.js";
import type { AccessProviderDefinition, ExternalLoginPorts } from "../../../infra/providers/llm/access/access-provider.js";
import type { AccessProviderFactory } from "../../agent-runtime/llm/routing/client-factory.js";
import { moduleServiceHandle } from "../../../infra/definitions/modules/module-service.js";
import type { ModuleServiceInstance, PortableModuleServices } from "../../app-service/executor/execution/module-service-host.js";
import type { FirstPartyModule } from "../../module-contract/module-catalog.js";
import { SEVEN_DAY_METRIC } from "./account-usage.js";
import { artifactPromptFragment, artifactRuntime, artifactToolDeclaration, createArtifactRuntime } from "./artifact/artifact-module.js";
import { claudeSdkDynamicCatalog } from "./catalog.js";
import { cliLaunch, engineHost, observationsOf, type ClaudeAgentSdkSeams } from "./cli-launch.js";
import { profileClaudeAccounts, loginClaudeAccount, logoutClaudeAccount, logoutProfileClaudeAccounts, type ClaudeProfile } from "./login/cli-login.js";
import { drainAgentHosts, releaseLiveBridges, resumeLiveBridges } from "./engine/live-bridges.js";
import { checkSetupToken } from "./login/setup-token.js";
import { claudeLoginHealth, loginProblems } from "./login/login-status.js";
import { CLAUDE_AGENT_SDK_CLI_FLAG, CLAUDE_AGENT_SDK_LABEL, CLAUDE_AGENT_SDK_LOGIN_COMMAND, CLAUDE_AGENT_SDK_MODULE_ID, CLAUDE_AGENT_SDK_PROVIDER_ID, LOGIN_PROGRAM_LABEL, SETUP_TOKEN_PREFIX, TOKEN_LOGIN_VARIABLE } from "./names.js";
import { claudeUsageReader } from "./usage-reader.js";
import type { ExternalAccount } from "../../../infra/providers/auth/provider-account.js";

/** The Claude accounts that the CLI holds for one auth profile, through its own login folders or explicit references. An
 *  account whose config names no plan takes the plan that a CLI of this process named for it. */
function profileAccounts(authDir: string, seams: ClaudeAgentSdkSeams): readonly ExternalAccount[] {
  const observations = observationsOf(seams);
  return profileClaudeAccounts(authDir, seams.account?.().home).map((found) => {
    const plan = found.plan ?? observations.plan(found);
    return plan === undefined ? found : { ...found, plan };
  });
}

/** The Claude logins of one auth profile, with this process's engine host and observations. */
function claudeProfile(authDir: string, seams: ClaudeAgentSdkSeams): ClaudeProfile {
  const observations = observationsOf(seams);
  return { authDir, host: engineHost(seams), accountHome: seams.account?.().home, checkToken: (configDir, token, ports) => checkSetupToken(configDir, token, ports, seams), forget: (ended) => { observations.forget(ended); } };
}

/** Runs the CLI's login, after which the account's last request no longer states anything about its login. */
async function login(authDir: string, ports: ExternalLoginPorts, seams: ClaudeAgentSdkSeams, previous?: ExternalAccount): Promise<ExternalAccount> {
  const account = await loginClaudeAccount(claudeProfile(authDir, seams), ports, previous);
  const observations = observationsOf(seams);
  if (ports.loginQuestionId === undefined) observations.clearRequest(account);
  else if (previous?.accountId !== account.accountId) {
    observations.clearRequest(account);
    throw new Error(`The login used a different account: ${account.identity}. Waiting runs for ${previous?.identity ?? "the refused account"} ended with the original login error.`);
  }
  return account;
}

/** The engine owns the login: it runs the OAuth flow, stores the token, and refreshes it. The one token that Flywheel
 *  stores is a setup token, which the person pastes where the login asks for its code (PI-MODEL-112). Each login is a config
 *  directory inside one auth profile, which Flywheel's login button creates and its logout removes. A separate home can
 *  reference that login without handling its token, and Disconnect removes only its reference. One account has one
 *  login location per profile, and Disconnect ends every location that holds it. Flywheel finds
 *  each account from the files in those directories and runs the CLI's own login and logout. Rank 0 makes it
 *  the first route for Claude models. */
function providerDefinition(seams: ClaudeAgentSdkSeams) {
  const accounts = (authDir: string) => profileAccounts(authDir, seams);
  const observations = observationsOf(seams);
  return {
    id: CLAUDE_AGENT_SDK_PROVIDER_ID,
    displayName: CLAUDE_AGENT_SDK_LABEL,
    shortName: "Anthropic Sub",
    defaultChatTransport: "anthropic-messages",
    configHints: [CLAUDE_AGENT_SDK_LOGIN_COMMAND],
    cli: { flag: CLAUDE_AGENT_SDK_CLI_FLAG, name: CLAUDE_AGENT_SDK_LABEL },
    billing: "subscription",
    paidModes: ["automatic"],
    rank: 0,
    // Claude accounts reset their seven-day windows at different moments.
    usage: { expiringWindow: SEVEN_DAY_METRIC },
    catalogId: "anthropic",
    // With the engine settings that Flywheel launches it with, the engine reaches only this host.
    apiHosts: ["api.anthropic.com"],
    dynamicCatalog: claudeSdkDynamicCatalog(seams),
    auth: {
      kind: "external",
      program: LOGIN_PROGRAM_LABEL,
      statusRank: 25,
      accounts,
      problems: (authDir) => loginProblems(accounts(authDir), seams),
      observe: (listener) => observationsOf(seams).observe(listener),
      awaitLogin: async (authDir, accountId, signal) => {
        signal.throwIfAborted();
        const account = accounts(authDir).find((candidate) => candidate.accountId === accountId);
        return account === undefined ? "declined" : await observations.awaitLogin(authDir, account, signal);
      },
      loginQuestions: () => observations.loginQuestions(),
      answerLogin: (id, answer) => observations.answerLogin(id, answer),
      settleLogin: (id, answer) => observations.settleLogin(id, answer),
      login: (authDir, ports, account) => login(authDir, ports, seams, account),
      logout: (authDir, accountId, ports) => logoutClaudeAccount(claudeProfile(authDir, seams), accountId, ports),
      logoutProfile: (authDir, ports) => logoutProfileClaudeAccounts(claudeProfile(authDir, seams), ports),
      // The person makes the token with `claude setup-token`. A headless run on a machine with no Claude login, such as
      // a benchmark sandbox, runs on one or several such tokens, each its own account (PI-MODEL-082). The engine's
      // state for each token goes into a new directory in
      // the engine's private temporary directory, never into an auth profile.
      tokenLogin: {
        hostVariable: TOKEN_LOGIN_VARIABLE,
        identity: `${LOGIN_PROGRAM_LABEL} token`,
        prefix: SETUP_TOKEN_PREFIX,
        hint: "No browser here? Paste a token from claude setup-token instead.",
        configDir: (fingerprint) => mkdtempSync(join(privateTemporaryRoot(tmpdir(), "fw-claude"), `token-${fingerprint}-`)),
      },
    },
  } as const satisfies AccessProviderDefinition;
}

const claudeAgentSdkService = moduleServiceHandle<ModuleServiceInstance & ClaudeLoginEngines>(CLAUDE_AGENT_SDK_MODULE_ID);

/**
 * The module's process service. Turning the module off ends its effect (ARCH-STRUCTURE-026) without cancelling
 * admitted work (ARCH-RUNTIME-063): every live engine use of the process lets its engine go, at once when idle and as
 * soon as its open request ends otherwise, so a shared host closes when its last running request settled. The runner's
 * next request then routes elsewhere. Any other selection change leaves the engines running: a host keeps the module
 * capture that it took when it opened, whose gates refuse the calls of a module turned off since. Only the service's
 * end at the process's shutdown closes every host at once.
 *
 * The service also offers the Claude logins of the project's resolved auth profile to the MCP module, which runs the
 * person's claude.ai connectors on them (PI-CAP-020). A setup token can only make model requests, so it is no such
 * login. It reads the logins when asked, so a login added or ended since
 * counts at the next read, and offers none while the module is off.
 */
function createClaudeAgentSdkService(services: Pick<PortableModuleServices, "enabled" | "onSelectionChanged" | "directories" | "config" | "launcher">, seams: ClaudeAgentSdkSeams): ModuleServiceInstance & ClaudeLoginEngines {
  const stop = services.onSelectionChanged(() => {
    if (services.enabled()) resumeLiveBridges();
    else releaseLiveBridges();
  });
  return {
    async logins() {
      if (!services.enabled()) return [];
      // The auth profile code stays off the module's load path, which the module registry is on.
      const { AuthProfileManager } = await import("../../auth/auth-profile-manager.js");
      const profile = new AuthProfileManager({ ...services.directories, config: () => services.config.snapshot().config }).inspect();
      return profileClaudeAccounts(profile.directory, seams.account?.().home).flatMap((account) => {
        if (account.token !== undefined) return [];
        const launch = cliLaunch({ type: "external", configDir: account.configDir }, services.launcher, seams);
        if (launch.kind !== "ready") return [];
        return [{
          // An engine runs on the login's config directory, so the directory names the login that its engines hold.
          key: account.configDir,
          accountId: account.accountId,
          identity: account.identity,
          // The launcher loads the Agent SDK, which stays off the start path until an engine starts.
          start: async () => (await import("./engine/query-launcher.js")).startLoginEngine(launch.config),
          startDiscovery: async () => (await import("./engine/query-launcher.js")).startDiscoveryEngine(launch.config),
        }];
      });
    },
    dispose: async () => {
      await stop();
      await drainAgentHosts();
    },
  };
}

/**
 * The Anthropic Subscription provider. It runs Claude through the `claude`
 * engine that ships with Flywheel, which owns the login and stays apart from the person's own `claude` installation, and it is
 * on by default. The bridge and the Agent SDK load only when
 * the first client is built, so a process that never serves Claude through it does not load them at start. `seams`
 * exist for fake-host scripts and tests only.
 */
export function createClaudeAgentSdkModule(seams: ClaudeAgentSdkSeams = {}) {
  const definition = providerDefinition(seams);
  const createClient: AccessProviderFactory = async (build) => (await import("./client.js")).createClaudeAgentSdkClient(build, seams);
  return {
    id: CLAUDE_AGENT_SDK_MODULE_ID,
    dependencies: [],
    service: { handle: claudeAgentSdkService, portable: true, create: (services: PortableModuleServices) => createClaudeAgentSdkService(services, seams) },
    runtime: { handle: artifactRuntime, create: (services) => createArtifactRuntime(services.launcher) },
    contributions: [
      { domain: "providers", id: definition.id, value: { definition, createClient, usageReader: claudeUsageReader(seams) } },
      // The claude.ai artifact tool (PI-CAP-024), its chat guidance while the tool is exposed, and its skill.
      { domain: "tools", id: "artifact", value: { kind: "tool", name: "artifact", declaration: artifactToolDeclaration(seams) } },
      { domain: "promptSections", id: "artifact", value: { name: "Claude artifacts", description: "How to publish a page on claude.ai.", because: "It goes away with the artifact tool." } },
      { domain: "promptFragments", id: "artifact", value: { order: 3, render: ({ tools }) => tools.has("artifact") ? artifactPromptFragment(tools.has("skill")) : undefined } },
      { domain: "definitions", id: CLAUDE_AGENT_SDK_MODULE_ID, value: { kind: "bundle", root: fileURLToPath(new URL("definitions", import.meta.url)) } },
      { domain: "health", id: CLAUDE_AGENT_SDK_MODULE_ID, value: {
        title: definition.displayName,
        check: (host) => claudeLoginHealth(host.directories.accountHome, host.authDirectory(), definition.auth.accounts, host.runOwnedCommand, seams),
      } },
      { domain: "settings", id: CLAUDE_AGENT_SDK_MODULE_ID, value: {
        control: "binary", topic: "Accounts & models", heading: "Providers", shortcutRank: 220, label: definition.displayName,
        description: "Use Claude models with a Claude subscription.",
      } },
    ],
  } as const satisfies FirstPartyModule;
}

export const claudeAgentSdkModule = createClaudeAgentSdkModule();
