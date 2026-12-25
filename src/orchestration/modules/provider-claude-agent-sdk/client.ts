import { dirname, join } from "node:path";
import { Effect, Exit, Redacted, Scope } from "effect";
import { ApiError } from "../../agent-runtime/llm/routing/runtime-errors.js";
import { createAnthropicAdapter, prepareAnthropicRequest, type AnthropicOperations } from "../../agent-runtime/llm/adapters/anthropic/anthropic.js";
import { RouteUnavailableError } from "../../agent-runtime/llm/errors.js";
import { normalizeProviderAttemptFailure } from "../../agent-runtime/llm/stream/provider-failure.js";
import { engineModelId, createClaudeReminders, environmentFacts } from "../../agent-runtime/llm/history/runtime-reminders.js";
import { credentialForCandidate, providerAdapter, type AccessProviderBuild } from "../../agent-runtime/llm/routing/client-factory.js";
import { describeProvider, requireModelMetadata } from "../../agent-runtime/llm/provider-description.js";
import { FUNCTION_TOOL_PRESENTATION, type ProviderAdapter, type ToolPresentation } from "../../agent-runtime/llm/types.js";
import { trailingRuntimeNotices } from "../../../infra/providers/llm/conversation/conversation-message.js";
import { processUsageReadings } from "./account-usage.js";
import { makeBridge } from "./bridge/bridge.js";
import type { BridgeConfig } from "./bridge/bridge-state.js";
import { cliLaunch, observationsOf, type ClaudeAgentSdkSeams } from "./cli-launch.js";
import { cliLogin, profileClaudeAccounts } from "./login/cli-login.js";
import { extraUsageNotice, extraUsageOf } from "./bridge/extra-usage-guard.js";
import { inPlaceGate, runInPlaceSelfTest, type InPlaceGate, type SelfTestConfig } from "./query/in-place-check.js";
import { engineShell } from "./engine/engine-environment.js";
import { CLAUDE_AGENT_SDK_LABEL, CLAUDE_AGENT_SDK_LOGIN_COMMAND, CLAUDE_AGENT_SDK_PROVIDER_ID, LOGIN_ACCOUNTS_DIRECTORY, TOOL_MCP_PREFIX } from "./names.js";
import { silentVersions } from "./engine/stderr-signals.js";
import { createHostLauncher, createQueryLauncher, type QueryLauncherConfig } from "./engine/query-launcher.js";
import { createHostedAgent, type HostedAgent, type HostedBinding } from "./agent-host/agent-bridge.js";
import { createHostedAgentEntries } from "./agent-host/engine-text.js";
import { cliView } from "./cli-view.js";
import { processAgentHosts } from "./agent-host/host-registry.js";
import { tokenFingerprint } from "../../../infra/providers/auth/token-fingerprint.js";
import { accessProviderAccountKey } from "../../../infra/providers/auth/provider-account.js";

/** The gate that runs the fake-host self-test of each listed CLI version once per process for the bridge's model. */
function selfTestedGate(config: SelfTestConfig): InPlaceGate {
  return inPlaceGate((cliVersion) => runInPlaceSelfTest(config, cliVersion), engineModelId(config.wireModelId, config.contextLimit));
}

/** The CLI versions whose debug output this process found silent, which every bridge of the process refuses. */
const processSilentVersions = silentVersions();

/**
 * The CLI declares Flywheel's tools under the `runtime` MCP server's prefix and applies its own tool order and
 * system prefix, so the bridge maps only the name. The shared request path already sends each definition in the
 * engine's text form (`tool-definition-text.ts`), so the engine's own rewrite changes nothing. Everything else the
 * adapter sends is canonical.
 */
const bridgePresentation: ToolPresentation = Object.freeze({
  ...FUNCTION_TOOL_PRESENTATION,
  format: "mcp-function-schema",
  wireName: (name: string) => `${TOOL_MCP_PREFIX}${name}`,
  canonicalName,
});

/** A model can write the prefix more than once (observed 2026-10-25: `mcp__runtime__mcp__runtime__ask_user`), so every leading copy goes. */
function canonicalName(wireName: string): string {
  let name = wireName;
  while (name.startsWith(TOOL_MCP_PREFIX)) name = name.slice(TOOL_MCP_PREFIX.length);
  return name;
}

/**
 * Builds the Agent SDK bridge client for one candidate. Canonical history carries the shared Claude
 * reminders, as on the native Anthropic paths; the CLI writes its own wire copy of them. The credential is the
 * account's external login, which names only the absolute `CLAUDE_CONFIG_DIR` where the CLI keeps it. Connecting fails
 * closed without the runtime generation's launcher, so the CLI is never a process that Flywheel does not own.
 * The client keeps its bridge, and the CLI it holds, in the scope of its provider-session lifetime, which the runner
 * closes when a client for a different route replaces this one; staging and planning start nothing. Only the paid (automatic) spend mode,
 * which the person's paid-use permission admits, lets the account serve requests from Claude extra usage; the
 * included spend mode's bridge stops the account on any evidence of it and raises the person's notice through the
 * notify seam of the composition that built the client (`AccessProviderBuild.notify`); a shared host keeps the seam of
 * the client that opened it, which every client of its tree shares. Each CLI report of the account's plan windows becomes the account's
 * usage reading in this process, which the usage reader reads. A client whose lifetime names a shared host runs its
 * conversation as an agent of the chat tree's shared agent host (agent-host/agent-bridge.ts), which also records the
 * engine's own text in canonical history.
 */
export async function createClaudeAgentSdkClient(build: AccessProviderBuild, seams: ClaudeAgentSdkSeams = {}): Promise<ProviderAdapter> {
  const candidate = build.candidate;
  if (candidate.kind !== "subscription") throw new ApiError({ message: `The ${CLAUDE_AGENT_SDK_LABEL} provider requires a Claude login`, recovery: { kind: "none" } });
  // Each request describes, lowers, and limits itself on its own metadata, and an engine or a dispatch that it starts
  // runs on its window (`bind`). Only the in-place self-test, which runs once per CLI version on a fake host, names
  // the window of the admission that built the adapter.
  const info = requireModelMetadata(build.model, build.attribution.resolvedModelMetadata);
  const contextLimit = info.totalContextLimit ?? info.contextLimit;
  const sharedHost = build.providerSessionLifetime.sharedHost;
  let hosted: HostedAgent | undefined;
  return providerAdapter(build, async (attribution) => {
    const requested = requireModelMetadata(build.model, attribution.resolvedModelMetadata);
    const described = await describeProvider(build.model, {
      accessProvider: CLAUDE_AGENT_SDK_PROVIDER_ID, protocol: "anthropic", providerHint: "anthropic", resolvedModelMetadata: requested,
    });
    return {
      ...described, toolPresentation: bridgePresentation,
      // The bridge starts the engine of an anticipated request, and a hosted agent leases its host.
      anticipatesRequests: true,
      // The CLI joins every system block after its boundary into one cached
      // block, so the conversations share only the tools and the stable tier
      // (query-launcher.ts `cliSystemPrompt`). A hosted agent's definition holds
      // the stable and session tiers, and its conversation tier is an entry of
      // its first message, so hosted siblings share both tiers.
      ...(sharedHost === undefined ? { sharedPromptPrefix: "stable" as const } : {}),
      messagesToAppend: createClaudeReminders(build.wireModelId, described.totalContextLimit ?? described.contextLimit, requested),
      ...(sharedHost === undefined ? {} : {
        // The request as the adapter prepares it for the bridge (`createAnthropicAdapter`). A request that no host
        // serves is no dispatch. Before the client connected no agent runs, so a request that a host serves starts one.
        requestEntries: createHostedAgentEntries((request) => {
          const prepared = prepareAnthropicRequest({
            accessProvider: CLAUDE_AGENT_SDK_PROVIDER_ID, model: build.wireModelId, wireModel: build.wireModelId, info: requested, contextLimit: requested.contextLimit,
            options: request, presentation: bridgePresentation, hosted: true,
          });
          if (!prepared.historyTarget.sharedHost) return false;
          return hosted === undefined || hosted.dispatches(cliView(prepared.params, prepared.origins, request.executionCwd ?? build.projectRoot), { runtimeNotices: trailingRuntimeNotices(request.messages) }, requested.totalContextLimit ?? requested.contextLimit);
        }),
      }),
    };
  }, async () => {
    const lifetime = build.providerSessionLifetime;
    const launch = cliLaunch(credentialForCandidate(build.connection, candidate), build.launcher, seams);
    switch (launch.kind) {
      case "no-login": throw new ApiError({ message: `No Claude login in the active auth profile. Run: ${CLAUDE_AGENT_SDK_LOGIN_COMMAND}`, recovery: { kind: "none" } });
      case "no-launcher": throw new ApiError({ message: `The ${CLAUDE_AGENT_SDK_LABEL} provider has no launch authority for the Claude engine`, recovery: { kind: "none" } });
      // An engine that this machine cannot run hands the request to the next candidate, as for a route that is down.
      case "no-host": throw normalizeProviderAttemptFailure(new RouteUnavailableError(`The ${CLAUDE_AGENT_SDK_LABEL} provider cannot start the Claude engine for this OS account: ${launch.reason}`));
      case "ready": break;
    }
    const capturedToken = launch.config.engineToken;
    // A headless run's own token has its folder outside the profile, so no login of the profile renews or removes it.
    const profileHoldsLogin = dirname(launch.config.configDir) === join(build.connection.authDir, LOGIN_ACCOUNTS_DIRECTORY);
    /** The setup token that the login holds now, or undefined when it holds none. The person can renew or disconnect
     *  the login while the client lives, also while a request of the client waits. */
    const currentToken = () => capturedToken === undefined || !profileHoldsLogin ? capturedToken
      : profileClaudeAccounts(build.connection.authDir, seams.account?.().home).find(({ configDir }) => configDir === launch.config.configDir)?.token;
    /** The login's launcher. An engine reads a setup token only when it starts, so each start takes the current one,
     *  and a login that the person disconnected starts none: the request goes to the next route. */
    const launcherOf = <Start, Started>(create: (config: QueryLauncherConfig) => (start: Start) => Started) =>
      capturedToken === undefined ? create(launch.config) : (start: Start) => {
        const engineToken = currentToken();
        if (engineToken === undefined) throw new RouteUnavailableError("The Claude login of this account was disconnected");
        return create({ ...launch.config, engineToken })(start);
      };
    const createLauncher = seams.createLauncher ?? createQueryLauncher;
    // A disconnected login is a generation of its own, not an error: the request then needs a new engine, whose start
    // fails where the provider walk can still take the next route. The walk also reads this while it prepares a retry,
    // where an error would end the request.
    const loginGeneration = capturedToken === undefined ? {} : { loginGeneration: () => {
      const token = currentToken();
      return token === undefined ? "disconnected" : tokenFingerprint(token);
    } };
    /** The recorder of one engine's usage reports. An engine keeps the token that it started with, so its reports
     *  state that token's usage also after the person renewed the login. */
    const usageRecorder = (): BridgeConfig["recordUsage"] => {
      const account = { configDir: launch.config.configDir, accountId: candidate.instanceId, token: currentToken() };
      return (windows) => { processUsageReadings.record(account, windows, Date.now()); };
    };
    const login = build.connection.subscriptionCredentials.get(candidate.providerId)?.find((entry) => entry.instanceId === candidate.instanceId);
    const selfTest: SelfTestConfig = { launcher: launch.config, launchQuery: createLauncher, wireModelId: build.wireModelId, contextLimit };
    const config: BridgeConfig = {
      launchQuery: launcherOf(createLauncher), configDir: launch.config.configDir, ...loginGeneration, inPlace: (seams.inPlaceGate ?? selfTestedGate)(selfTest),
      openingEnvironment: environmentFacts, engineShell: () => engineShell(launch.config), silentVersions: processSilentVersions, projectRoot: build.projectRoot, wireModelId: build.wireModelId,
      recordModelRefusal: (refusal) => { build.recordModelRefusal(build.wireModelId, refusal); },
      markQuotaExhausted: (resetsAtMs, cause) => cause === "extra-usage-stop" ? build.availability.markExtraUsageStop(candidate, resetsAtMs) : build.availability.markQuotaExhausted(candidate, resetsAtMs),
      extraUsage: extraUsageOf(candidate.spendMode),
      // A login that the CLI no longer holds states nothing, so its reports confirm no included usage. A token login
      // writes no account into its config, but its reports state the extra-usage state (engine 2.1.306:
      // `overageStatus` and `isUsingOverage` in each rate-limit event under a `claude setup-token` token).
      reportsExtraUsage: () => launch.config.engineToken !== undefined || cliLogin(launch.config.configDir)?.reportsExtraUsage === true,
      accountEmail: () => cliLogin(launch.config.configDir)?.email,
      onExtraUsageStop: (stop) => {
        build.notify({ type: "raise", profileId: build.connection.profileId, occurrence: extraUsageNotice(stop, { providerId: candidate.providerId, instanceId: candidate.instanceId, configDir: launch.config.configDir, name: login?.label ?? login?.identity ?? CLAUDE_AGENT_SDK_LABEL }) });
      },
      // The bridge and the agent host read this property once for each engine that they start.
      get recordUsage() { return usageRecorder(); },
      recordOutcome: (outcome) => { observationsOf(seams).recordRequest({ configDir: launch.config.configDir, accountId: candidate.instanceId }, outcome); },
      providerSessionKey: lifetime.providerSessionKey,
      ...(lifetime.demand === undefined ? {} : { demand: lifetime.demand }),
    };
    const ownEngine = () => Effect.runPromise(Scope.provide(lifetime.scope)(makeBridge(config)));
    if (sharedHost === undefined) return ownEngine();
    const agent = createHostedAgent({
      registry: seams.agentHosts ?? processAgentHosts, launchHost: launcherOf(seams.createHostLauncher ?? createHostLauncher), configDir: launch.config.configDir, ...loginGeneration,
      tree: sharedHost, login: accessProviderAccountKey(candidate), projectRoot: build.projectRoot, wireModelId: build.wireModelId,
      recordModelRefusal: build.recordModelRefusal, silentVersions: processSilentVersions,
      markQuotaExhausted: config.markQuotaExhausted, extraUsage: config.extraUsage, reportsExtraUsage: config.reportsExtraUsage, accountEmail: config.accountEmail, engineShell: config.engineShell,
      onExtraUsageStop: config.onExtraUsageStop, get recordUsage() { return usageRecorder(); }, recordOutcome: config.recordOutcome, ownEngine,
      ...(lifetime.demand === undefined ? {} : { demand: lifetime.demand }),
      ...(seams.dispatcherStepDeadlineMs === undefined ? {} : { dispatcherStepDeadlineMs: seams.dispatcherStepDeadlineMs }),
    });
    hosted = agent;
    // The lifetime's close waits for the host that the agent's use kept open, so a session's disposal and a drain
    // return only after its engine stopped.
    Effect.runSync(Scope.addFinalizerExit(lifetime.scope, (exit) => Effect.promise(() => agent.close(Exit.hasInterrupts(exit) ? "abort" : "lifetime-end"))));
    return agent.operationsFor;
  }, (operationsFor: (binding: HostedBinding) => AnthropicOperations, { attribution, accountOfferings }) => {
    // The adapter holds no connection of its own: the engine is the transport, so each request lowers on its own
    // metadata, and an engine, a host, or a dispatch that the request starts takes the window and the lineup of the
    // request's admission.
    const requested = requireModelMetadata(build.model, attribution.resolvedModelMetadata);
    return createAnthropicAdapter(Redacted.make(""), build.wireModelId, requested, {
      accessProvider: CLAUDE_AGENT_SDK_PROVIDER_ID, catalogId: "anthropic", candidate,
      operations: operationsFor({ contextLimit: requested.totalContextLimit ?? requested.contextLimit, eligibilityRevision: attribution.eligibilityRevision, lineup: accountOfferings }), toolPresentation: bridgePresentation,
      ...(sharedHost === undefined ? {} : { hosted: true }),
    });
  });
}
