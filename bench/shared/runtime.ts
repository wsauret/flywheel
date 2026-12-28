// The benchmark runtime composes from the installed module catalog, which
// loading both module registries publishes.
import "../../scripts/shipped-modules.js";
import { Schema } from "effect";
import { IncludedChatGPTSchema } from "../../src/orchestration/modules/development/benchmark/persona/native-persona-codec.js";
import { ApiError } from "../../src/orchestration/agent-runtime/llm/routing/runtime-errors.js";
import { ensureEventLoopLagSampler } from "../../src/infra/diagnostics/event-loop-lag.js";
import { createOwnedCredentialCommandRunner, createKeyResolver } from "../../src/infra/providers/auth/resolve-key.js";
import { selectStartupDirectories } from "../../src/infra/projects/startup-selection.js";
import type { StartupDirectories } from "../../src/infra/platform/files/directory-authorities.js";
import { findConfigFile } from "../../src/infra/platform/files/paths.js";
import {
  acquireSharedProviderAvailability,
  disposeSharedProviderAvailability,
} from "../../src/orchestration/agent-runtime/llm/routing/shared-provider-availability.js";
import { captureRuntimeConfigRequest } from "../../src/orchestration/config/request-config.js";
import { createRuntimeConfigOwner } from "../../src/orchestration/config/runtime-config-owner.js";
import { startModulePolicy } from "../../src/orchestration/config/policy/module-policy.js";
import { composeRealmModuleSnapshot, installedAccessProviderIds } from "../../src/orchestration/module-contract/module-composition.js";
import { type FirstPartyModuleComposition, type ModuleId, installedModules } from "../../src/orchestration/module-contract/module-catalog.js";
import { createAgentJudge, type JudgeModel } from "../../src/orchestration/modules/development/benchmark/scoring/judge.js";
import { prepareWorkflowDeps, type WorkflowDeps } from "../../src/orchestration/agent-runtime/runner/workflow-deps.js";
import { createCliLauncher } from "../../src/cli/account-service/runtime-launch.js";
import { createInstalledDefinitionRegistry } from "../../src/orchestration/app-service/definitions/definition-catalog.js";
import { createHeadlessProfileRuntime, resolveHeadlessAuth } from "../../src/orchestration/app-service/auth/headless/headless-profile-runtime.js";
import { getSharedModelsClient } from "../../src/orchestration/config/models/llm-clients.js";
import { createHeadlessUsageAuthorityOwner } from "../../src/orchestration/app-service/auth/headless/headless-usage-authority.js";
import { createBackgroundExecutionOwner, type BackgroundExecutionOwner } from "../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js";
import {
  createForegroundBashHoldController,
  type ForegroundBashHoldController,
} from "../../src/orchestration/session/control/background-work/foreground-bash-hold.js";
import { createBackgroundWorkRegistry } from "../../src/orchestration/session/control/background-work/background-work.js";
import type { UsageAuthorityGeneration } from "../../src/orchestration/session/history/usage-settlement.js";
import { createSubscriptionUsageService } from "../../src/orchestration/auth/provider-observations/subscription-usage-service.js";
import { createSubscriptionUsageServicePool } from "../../src/orchestration/auth/provider-observations/subscription-usage-service-pool.js";
import { createSubscriptionSpendConsentCaptureCache } from "../../src/orchestration/auth/subscription-spend-consent/capture-cache.js";
import { captureSubscriptionAdmission } from "../../src/orchestration/auth/subscription-spend-consent/admission-capture.js";
import type { SubscriptionSpendConsentCapture } from "../../src/orchestration/auth/subscription-spend-consent/subscription-spend-consent-service.js";
import type { LauncherScope } from "../../src/infra/process-supervisor.js";
import type { ShellRuntimeClient } from "../../src/orchestration/agent-runtime/tools/bash/execution/shell-runtime-types.js";
import { ownedCommandRunner, type OwnedCommandRunner } from "../../src/infra/owned-command.js";
import { accessProviderRegistry } from "../../src/orchestration/config/models/access-provider-registry.js";
import { composePortableModuleServices, type ComposedModuleServices } from "../../src/orchestration/app-service/executor/execution/module-service-host.js";
import type { ProjectDefinitionRegistry } from "../../src/workflows/definitions/definition-registry.js";
export interface OwnedBenchmarkRuntime extends AsyncDisposable {
  readonly deps: WorkflowDeps & Pick<BenchmarkRuntimeOptions, "includedChatGPT">;
  readonly profileId: string;
  readonly usageAuthority: UsageAuthorityGeneration;
  readonly background: BackgroundExecutionOwner;
  readonly foregroundBashHold: ForegroundBashHoldController;
  readonly launcher: LauncherScope;
  readonly shell: ShellRuntimeClient;
  readonly runOwnedCommand: OwnedCommandRunner;
  assertUsageAuthority(expected: UsageAuthorityGeneration): void;
}

export interface PreparedBenchmarkRuntime {
  readonly deps: WorkflowDeps;
  readonly profileId: string;
  readonly usageAuthority: UsageAuthorityGeneration;
  readonly background: BackgroundExecutionOwner;
  readonly foregroundBashHold: ForegroundBashHoldController;
  readonly launcher: LauncherScope;
  readonly shell: ShellRuntimeClient;
  /** The portable services of the enabled modules, such as the Google
   *  Antigravity engine runtime, composed but not started. The runtime starts
   *  them before its first cell and disposes them before `dispose`. */
  readonly moduleServices: ComposedModuleServices;
  assertUsageAuthority(expected: UsageAuthorityGeneration): void;
  dispose(): Promise<void>;
}

export interface BenchmarkRuntimeComposition {
  acquireAvailability(userDataRoot: string): void;
  disposeAvailability(): Promise<void>;
  /** `authProfile` selects the profile as `FLYWHEEL_AUTH_PROFILE` would; a stored generation's profile wins.
   *  `excludedModules` stay off whatever the account's selection states. */
  prepare(directories: StartupDirectories, options: Omit<BenchmarkRuntimeOptions, "composition" | "accountHome">): Promise<PreparedBenchmarkRuntime>;
}

function includedChatGPTModules(
  modules: FirstPartyModuleComposition,
  profileId: string,
  { models, maxRequests }: typeof IncludedChatGPTSchema.Type,
): FirstPartyModuleComposition {
  const provider = modules.contributions.find(entry => entry.domain === "providers" && entry.id === "chatgpt");
  if (provider?.domain !== "providers" || provider.value.definition.billing !== "subscription") {
    throw new Error("The benchmark requires an enabled ChatGPT subscription");
  }
  const checkModel = (model: string): void => {
    if (!models.includes(model)) throw new ApiError({ message: "Benchmark model not approved", recovery: { kind: "none" } });
  };
  let remaining = maxRequests;
  const reserveTransportRequest = (model: string): void => {
    checkModel(model);
    if (remaining === 0) throw new ApiError({ message: "Benchmark request budget exhausted", recovery: { kind: "none" } });
    remaining--;
  };
  // Numeric provider settings must have a matching enabled provider in the registry.
  const contributions = modules.contributions.filter(entry =>
    entry.domain !== "providers" && !(entry.domain === "settings" && entry.value.control === "number" && entry.module !== provider.module)
  );
  contributions.push({
    ...provider,
    value: {
      ...provider.value,
      definition: { ...provider.value.definition, paidModes: [] },
      async createClient(build) {
        if (build.candidate.providerId !== provider.id || build.candidate.spendMode !== "included") {
          throw new ApiError({ message: "Benchmark requires included ChatGPT use", recovery: { kind: "none" } });
        }
        if (build.connection.profileId !== profileId) {
          throw new ApiError({ message: "Benchmark profile changed", recovery: { kind: "none" } });
        }
        checkModel(build.model);
        checkModel(build.wireModelId);
        return provider.value.createClient({ ...build, reserveTransportRequest });
      },
    },
  });
  return Object.freeze({ ...modules, contributions: Object.freeze(contributions) });
}

const PRODUCTION_COMPOSITION: BenchmarkRuntimeComposition = {
  acquireAvailability: (userDataRoot) => { acquireSharedProviderAvailability(userDataRoot, installedAccessProviderIds); },
  disposeAvailability: disposeSharedProviderAvailability,
  async prepare(directories, { stored, authProfile: selected, authSnapshot, excludedModules = [], definitions: definitionOwner, watchConfig = false, includedChatGPT }) {
    await using resources = new AsyncDisposableStack();
    // The request timing facts of the run read the lag of this process.
    resources.use(ensureEventLoopLagSampler());
    const definitions = definitionOwner ?? createInstalledDefinitionRegistry(directories);
    const launcher = await createCliLauncher();
    resources.defer(async () => { await launcher.dispose(); });
    const configLocation = { configPath: findConfigFile(directories.userDataRoot), userDataRoot: directories.userDataRoot };
    const configOwner = await createRuntimeConfigOwner({ ...configLocation, watch: watchConfig });
    resources.defer(async () => { await configOwner.dispose(); });
    // The modules the account enables less the modules the caller leaves out,
    // through the entry that a headless run with these excluded modules starts
    // its policy through (headless-bootstrap.ts), so the obsolete-setting
    // migration and an invalid file's fallback give both one selection.
    const modulePolicy = await startModulePolicy(configLocation, configOwner, { excluded: excludedModules });
    resources.defer(async () => { await modulePolicy.dispose(); });
    const modules = composeRealmModuleSnapshot({ moduleIds: modulePolicy.policy.state().moduleIds });
    const profileSelector = stored?.profileId ?? selected;
    const { profile: authProfile, snapshot } = await resolveHeadlessAuth(
      { userDataRoot: directories.userDataRoot, projectRoot: directories.projectRoot },
      { ...(profileSelector === undefined ? {} : { profile: profileSelector }), ...(authSnapshot === undefined ? {} : { snapshotPath: authSnapshot }) },
      accessProviderRegistry(modules).selection.definitions,
    );
    if (snapshot) resources.defer(() => { snapshot.release(); });
    const moduleComposition = includedChatGPT ? includedChatGPTModules(modules, authProfile.id, includedChatGPT) : modules;
    const moduleSelection = () => moduleComposition;
    const moduleServices = composePortableModuleServices(installedModules(), () => moduleComposition.enabledModuleIds, {
      directories,
      config: configOwner,
      launcher: launcher.scope,
      // A benchmark process holds one selection for its whole life.
      onSelectionChanged: () => () => {},
    });
    const usagePool = createSubscriptionUsageServicePool({
      create: (profile, thresholds) => createSubscriptionUsageService({
        profile: () => profile,
        registry: () => accessProviderRegistry(moduleComposition),
        thresholds: () => thresholds,
        monitor: false,
      }),
    });
    const consentCache = createSubscriptionSpendConsentCaptureCache<SubscriptionSpendConsentCapture>();
    resources.defer(async () => {
      usagePool.closeAdmission();
      consentCache.clear();
      await usagePool.settled();
    });
    const residentUsage = await usagePool.acquire(authProfile);
    resources.defer(async () => { await residentUsage.release(); });
    // A run whose usage cannot be recorded does not start.
    await residentUsage.service.authority.call("metadata");
    const usageOwner = createHeadlessUsageAuthorityOwner(authProfile);
    resources.defer(async () => { await usageOwner.settled(); });
    const resolveKey = createKeyResolver(createOwnedCredentialCommandRunner(launcher.scope));
    const profileRuntime = await createHeadlessProfileRuntime({
      userDataRoot: directories.userDataRoot,
      modelsClient: getSharedModelsClient(directories.userDataRoot),
      profile: authProfile,
      allowTrainingRoutes: configOwner.snapshot().config.profiles[authProfile.id]?.allow_training_routes ?? false,
      captureRuntimeConfig: () => captureRuntimeConfigRequest(configOwner.snapshot(), authProfile.id),
      moduleSelection,
      resolveKey,
      ...(snapshot ? { connection: snapshot.connection } : {}),
      workflowPreparation: {
        ...directories,
        definitions,
        moduleSelection,
        moduleServices: moduleServices.services,
        launcher: launcher.scope,
        resolveKey,
        ...(snapshot ? { overrides: { connection: snapshot.connection } } : {}),
      },
      captureSubscriptionAdmission: (candidates, providerSettings) => captureSubscriptionAdmission({
        candidates,
        providerSettings,
        registry: accessProviderRegistry(moduleComposition),
        profile: authProfile,
        residentLease: residentUsage,
        pool: usagePool,
        consentCache,
      }),
      acquireUsageSettlementAuthority: usageOwner.acquire,
      prepareWorkflowDeps,
    });
    resources.defer(async () => { await profileRuntime.dispose(); });
    const deps = await profileRuntime.prepare();
    const generation = profileRuntime.generation();
    if (stored) profileRuntime.assertGeneration(stored);
    const background = createBackgroundExecutionOwner(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }));
    const foregroundBashHold = createForegroundBashHoldController(() => {});
    const generationResources = resources.move();
    return {
      deps,
      profileId: authProfile.id,
      usageAuthority: generation,
      background,
      foregroundBashHold,
      launcher: launcher.scope,
      shell: background.shell,
      moduleServices,
      assertUsageAuthority: profileRuntime.assertGeneration,
      dispose: async () => { await generationResources.disposeAsync(); },
    };
  },
};

export interface BenchmarkRuntimeOptions {
  /** Restrict this invocation to included ChatGPT use and share its transport allowance across all clients. */
  readonly includedChatGPT?: typeof IncludedChatGPTSchema.Type;
  readonly composition?: BenchmarkRuntimeComposition;
  /** Definition owner captured before provider connections and runner factories are built. */
  readonly definitions?: ProjectDefinitionRegistry;
  /** Account authority when the process HOME belongs to an isolated cell. */
  readonly accountHome?: string;
  /** The usage authority generation a resumed run must still hold. */
  readonly stored?: UsageAuthorityGeneration;
  /** The auth profile the runtime selects; the process environment's selection by default. */
  readonly authProfile?: string;
  /** A one-use auth snapshot of that profile, consumed at preparation, whose captured connection serves every
   *  request instead of the profile's auth files. */
  readonly authSnapshot?: string;
  /** Persona campaigns inherit profile edits in later cells; historical harnesses retain a fixed capture. */
  readonly watchConfig?: boolean;
  /** Installed modules the runtime leaves off whatever the account's selection
   *  states, such as the provider modules other than a benchmark arm's own. */
  readonly excludedModules?: readonly ModuleId[];
}

/** Compose the production runtime dependencies one benchmark process owns. */
export async function createBenchmarkRuntime(projectRoot: string, options: BenchmarkRuntimeOptions = {}): Promise<OwnedBenchmarkRuntime> {
  const { composition = PRODUCTION_COMPOSITION, accountHome, ...preparation } = options;
  if (preparation.includedChatGPT !== undefined) {
    preparation.includedChatGPT = Schema.decodeUnknownSync(IncludedChatGPTSchema)(preparation.includedChatGPT);
  }
  const directories = selectStartupDirectories({ projectRootOption: projectRoot, env: process.env, cwd: projectRoot, home: accountHome });
  composition.acquireAvailability(directories.userDataRoot);
  let prepared: PreparedBenchmarkRuntime;
  try {
    prepared = await composition.prepare(directories, preparation);
  } catch (error) {
    await composition.disposeAvailability();
    throw error;
  }
  let disposal: Promise<void> | undefined;
  const dispose = (): Promise<void> => {
    disposal ??= (async () => {
      // Availability is released even when the prepared generation's own
      // disposal fails: a leaked availability lease outlives the process
      // that took it, and the rejection still reaches the caller.
      try {
        const failures: Error[] = [];
        const attempt = async (operation: () => void | Promise<void>): Promise<void> => {
          try {
            await operation();
          } catch (cause) {
            failures.push(cause instanceof Error ? cause : new Error(String(cause)));
          }
        };
        await attempt(() => prepared.background.close());
        await attempt(() => prepared.foregroundBashHold.awaitSettlement());
        await attempt(() => prepared.foregroundBashHold.dispose());
        await attempt(() => prepared.moduleServices.dispose());
        await attempt(() => prepared.dispose());
        if (failures.length > 0) {
          throw new AggregateError(failures, `Benchmark runtime cleanup failed: ${failures.map((failure) => failure.message).join("; ")}`);
        }
      } finally {
        await composition.disposeAvailability();
      }
    })();
    return disposal;
  };
  try {
    prepared.moduleServices.start();
    for (const notice of await prepared.moduleServices.settleStartup()) process.stderr.write(`${notice}\n`);
  } catch (error) {
    await dispose().catch(() => {});
    throw error;
  }
  return {
    deps: preparation.includedChatGPT ? { ...prepared.deps, includedChatGPT: preparation.includedChatGPT } : prepared.deps,
    profileId: prepared.profileId,
    usageAuthority: prepared.usageAuthority,
    background: prepared.background,
    foregroundBashHold: prepared.foregroundBashHold,
    launcher: prepared.launcher,
    shell: prepared.shell,
    runOwnedCommand: ownedCommandRunner(prepared.launcher),
    assertUsageAuthority: prepared.assertUsageAuthority,
    [Symbol.asyncDispose]: dispose,
  };
}

/** Build the tool-free, one-call Agent judge shared by every standalone harness. */
export async function createJudge(
  source: Pick<WorkflowDeps, "createAgent" | "captureProviderConnection" | "userDataRoot" | "accountHome" | "activeProfileId"> | OwnedBenchmarkRuntime,
  model: string,
  systemPrompt = "",
  evidenceDirectory?: string,
): Promise<JudgeModel> {
  const deps = "deps" in source ? source.deps : source;
  return createAgentJudge({
    createAgent: deps.createAgent,
    captureProviderConnection: deps.captureProviderConnection,
    model,
    systemPrompt,
    evidenceDirectory,
    userDataRoot: deps.userDataRoot,
    accountHome: deps.accountHome,
    ...(deps.activeProfileId ? { profileId: deps.activeProfileId } : {}),
    ...("deps" in source
      ? {
          profileId: source.profileId,
          authorityIncarnation: source.usageAuthority.authorityIncarnation,
          runtimeSurfaces: {
            launcher: source.launcher,
            background: source.background,
            foregroundBashHold: source.foregroundBashHold,
            shell: source.shell,
          },
        }
      : {}),
  });
}