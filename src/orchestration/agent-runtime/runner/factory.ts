import type { AuthContext, ProviderConnection } from "../../../infra/providers/auth/auth-context.js";
import type { AccessProviderCandidate, AccessProviderModelEligibility } from "../../../infra/providers/llm/access/access-provider.js";
import type { RequestAdmission } from "../llm/routing/provider-availability-types.js";
import type { ModelsClient } from "../../../infra/providers/llm/models/models.js";
import { getSharedModelsClient } from "../../config/models/llm-clients.js";
import { captureAccountConnection, createAdmittedClient, createClient, type AdmittedClientOptions, type CreateClientOptions, type EffectiveProviderConnection } from "../llm/routing/client-factory.js";
import { LiveAgent } from "./runner.js";
import { planCapabilitiesOfRun, prepareRunRequest, previewPromptSectionsOfRun, type CapabilityPlanner, type PromptSectionPreviewer, type RequestPreparer } from "../loop/turn/preparation/request-preparation.js";
import type { AgentFactory, AgentOptions, HostToolSurfaces, RunnableAgentOptions, RuntimeToolSurfaces } from "../types.js";
import type { ModuleServices } from "../../../infra/definitions/modules/module-service.js";
import type { EnvCaptureResolver } from "../../../infra/environment/env-detection.js";
import type { LauncherScope } from "../../../infra/process-supervisor.js";
import type { CommandHandoverAuthority } from "../background-execution/command-handover.js";
import type { PersistentProcessClient } from "../../../infra/supervision/persistent/persistent-process-manager.js";
import type { BridgedPersistentProcessClient } from "../../../infra/supervision/persistent/persistent-process-bridge.js";
import type { ProjectDefinitionRegistry } from "../../../workflows/definitions/definition-registry.js";
import { createBreadcrumbMaintenance, type BreadcrumbMaintenance } from "../../session/persistence/storage/session-artifacts.js";
import { createWebSearch, createWebSearchProviderResolver } from "../web-search/select.js";
import type { WebSearchProviderId } from "../web-search/types.js";
import type { FirstPartyModuleComposition, FirstPartyModuleSnapshot } from "../../module-contract/module-catalog.js";
import type { CaptureRuntimeConfig, RuntimeConfigRequestCapture } from "../../config/request-config.js";
import type { StreamingEditValidationService } from "../tools/edit/streaming-edit-validation.js";
import { requestAdmissionFromCaptures } from "../llm/routing/request-admission.js";
import { createAccountRequests } from "../llm/routing/account-requests.js";
import { createRoutingDecisions } from "../llm/routing/routing-decisions.js";
import type { AuthConditionOwner } from "../../../infra/providers/auth/store/auth-condition-owner.js";
import type { UsageAuthorityGeneration } from "../../session/history/usage-settlement.js";
import { accessProviderRegistry, type AccessProviderRegistry } from "../../config/models/access-provider-registry.js";
import type { CaptureProviderConnection, CaptureSubscriptionAdmission, LLMClientFactory } from "../request/model-runtime-capture.js";
import { accessProviderAccountKey } from "../../../infra/providers/auth/provider-account.js";

interface GenerationRuntimeToolSurfaces {
  moduleServices?: ModuleServices;
  webSearch?: RuntimeToolSurfaces["webSearch"];
  accountRequests: RuntimeToolSurfaces["accountRequests"];
  launcher?: LauncherScope;
  commandHandover?: CommandHandoverAuthority;
  persistentProcesses?: PersistentProcessClient | BridgedPersistentProcessClient;
  allowPersistentProcesses?: () => boolean | Promise<boolean>;
  enforcedShellWriteGuard?: RuntimeToolSurfaces["enforcedShellWriteGuard"];
  gitAiAttribution?: RuntimeToolSurfaces["gitAiAttribution"];
  streamingEditValidation?: StreamingEditValidationService;
  /** Runtime authority for current auth storage conditions and settled mutation refusals. */
  authConditions?: Pick<AuthConditionOwner, "snapshot" | "observeMutation">;
  headless?: true;
}

/** Completes runner-local surfaces with the authorities pinned to one runtime
 *  generation. Every runner-local surface passes through as the host set it,
 *  so a surface added later, such as a workflow attempt's child-skill grant,
 *  cannot be lost here; a generation authority replaces a local one. */
function completeRuntimeToolSurfaces(
  local: HostToolSurfaces,
  generation: GenerationRuntimeToolSurfaces,
): RuntimeToolSurfaces {
  return {
    ...local,
    ...(generation.moduleServices ? { moduleServices: generation.moduleServices } : {}),
    ...(generation.webSearch ? { webSearch: generation.webSearch } : {}),
    accountRequests: generation.accountRequests,
    ...(generation.launcher ? { launcher: generation.launcher } : {}),
    ...(generation.commandHandover ? { commandHandover: generation.commandHandover } : {}),
    ...(generation.persistentProcesses ? { persistentProcesses: generation.persistentProcesses } : {}),
    ...(generation.allowPersistentProcesses ? { allowPersistentProcesses: generation.allowPersistentProcesses } : {}),
    ...(generation.enforcedShellWriteGuard ? { enforcedShellWriteGuard: generation.enforcedShellWriteGuard } : {}),
    ...(generation.gitAiAttribution ? { gitAiAttribution: generation.gitAiAttribution } : {}),
    ...(generation.streamingEditValidation ? { streamingEditValidation: generation.streamingEditValidation } : {}),
    ...(generation.headless ? { headless: true } : {}),
  };
}

/** Shared dependencies for runner construction. The runner factory and the
 *  standalone client factory close over the same auth + modelsClient so that
 *  callers outside the agent loop (e.g. manual compaction) hit the same
 *  models cache and credential surface. */
export function createAgentRuntime(deps: {
  getAuth: () => AuthContext;
  /** The project's definition owner. Every runner this factory builds composes
   *  its briefs, workflow summaries, and skill revisions from it. */
  definitions: ProjectDefinitionRegistry;
  /** Live realm composition, or one immutable composition for an admitted realm. */
  moduleSelection: FirstPartyModuleComposition | FirstPartyModuleSnapshot;
  /** Returns the current effective credential directory without I/O. */
  authDirectory: () => string;
  /** Stable profile identity captured with this runtime's credential directory. */
  profileId: string;
  /** Complete in-memory account capture. Absence selects the active profile. */
  connection?: EffectiveProviderConnection;
  /** Startup-selected user data root (ARCH-DIRECTORIES-002), the models.dev snapshot's home. */
  userDataRoot: string;
  modelsClient?: ModelsClient;
  moduleServices?: ModuleServices;
  /** The breadcrumb sweep owner of the project runtime that this factory serves, which every runner it builds asks
   *  when its run ends. Absent outside a project runtime, such as in a headless task: the factory then owns one that
   *  sweeps on the calling thread. */
  breadcrumbMaintenance?: BreadcrumbMaintenance;
  /** Launch authority of the runtime generation this factory serves. Every
   *  runner it builds hands it to its tools, so a tool's process ends with the
   *  generation rather than with the process. */
  launcher?: LauncherScope;
  /** The executor's command handover, which every child a runner of this
   *  factory dispatches inherits for its own background owner. */
  commandHandover?: CommandHandoverAuthority;
  persistentProcesses?: PersistentProcessClient | BridgedPersistentProcessClient;
  allowPersistentProcesses?: () => boolean | Promise<boolean>;
  enforcedShellWriteGuard?: RuntimeToolSurfaces["enforcedShellWriteGuard"];
  /** Resolves the `<env>` block every runner this factory builds carries, so
   *  one generation probes its environment once. */
  resolveEnvSnapshot?: EnvCaptureResolver;
  /** Current immutable profile-bound provider-model eligibility. */
  getProviderModelEligibility?: AdmittedClientOptions["getProviderModelEligibility"];
  captureModelAccess?: () => Promise<{ readonly worker: AccessProviderModelEligibility; readonly auth?: AuthContext }>;
  /** Synchronous immutable policy capture used at each request admission. */
  captureRuntimeConfig: CaptureRuntimeConfig;
  /** Captures allowance and profile-bound consent together for each provider request. */
  captureSubscriptionAdmission?: CaptureSubscriptionAdmission;
  acquireUsageSettlementAuthority?: (profile: { readonly profileDir: string; readonly profileId: string }) => Promise<import("../../session/history/usage-settlement.js").UsageSettlementAuthorityLease>;
  usageAuthority?: UsageAuthorityGeneration;
  /** Learns which route served each request that a run of this runtime charges to its profile. */
  observeServed?: NonNullable<AgentOptions["usageProfile"]>["observeServed"];
  gitAiAttribution?: RuntimeToolSurfaces["gitAiAttribution"];
  streamingEditValidation?: StreamingEditValidationService;
  authConditions?: Pick<AuthConditionOwner, "snapshot" | "observeMutation">;
  /** Receives every refusal of a model that a request of this runtime proved. */
  recordModelRefusal?: AdmittedClientOptions["recordModelRefusal"];
  /** The composition's notify seam, which every provider client of this runtime receives (`AccessProviderBuild.notify`). */
  notify: AdmittedClientOptions["notify"];
  /** Enables account login waiting only for an interactive executor. */
  waitForLogin?: true;
  /** No client reviews this runtime's file changes (`RuntimeToolSurfaces.headless`). */
  headless?: true;
  /** The profile's wait for its model discovery to settle, which every runner this factory builds carries. */
  awaitModelAccessSettled: (signal: AbortSignal) => Promise<void>;
}) {
  const modelsClient = deps.modelsClient ?? getSharedModelsClient(deps.userDataRoot);
  const breadcrumbMaintenance = deps.breadcrumbMaintenance ?? createBreadcrumbMaintenance(deps.definitions.stateDir);
  const moduleSelection: FirstPartyModuleSnapshot = typeof deps.moduleSelection === "function"
    ? deps.moduleSelection
    : (() => {
        const composition = deps.moduleSelection;
        return () => composition;
      })();
  const accountAuth = (): AuthContext => deps.connection?.auth ?? deps.getAuth();
  const webSearchFor = (connection?: ProviderConnection) => {
    const resolveWebSearchProviders = createWebSearchProviderResolver({
      authDir: connection?.authDir ?? deps.authDirectory(),
      getAuth: accountAuth,
      ...(connection ? { connection } : {}),
    });
    return (moduleSnapshot: FirstPartyModuleComposition, preference: WebSearchProviderId) => createWebSearch({
      providers: resolveWebSearchProviders(moduleSnapshot),
      preference,
    });
  };
  const webSearch = webSearchFor(deps.connection);
  const accountRouting = createRoutingDecisions();
  const accountRequestsFor = (captured?: EffectiveProviderConnection): RuntimeToolSurfaces["accountRequests"] => (moduleSnapshot, runtimeConfig) => {
    const providers = accessProviderRegistry(moduleSnapshot);
    return createAccountRequests({
      providers,
      routing: accountRouting,
      connection: () => captured ?? captureAccountConnection(accountAuth(), deps.authDirectory(), providers, deps.profileId),
      requestAdmission: (connection) => requestAdmission(connection, runtimeConfig),
      ...(deps.authConditions === undefined ? {} : { observeAuthConditions: deps.authConditions.observeMutation }),
    });
  };
  const generationSurfaces: GenerationRuntimeToolSurfaces = {
    ...(deps.moduleServices ? { moduleServices: deps.moduleServices } : {}),
    webSearch,
    accountRequests: accountRequestsFor(deps.connection),
    ...(deps.launcher ? { launcher: deps.launcher } : {}),
    ...(deps.commandHandover ? { commandHandover: deps.commandHandover } : {}),
    ...(deps.persistentProcesses ? { persistentProcesses: deps.persistentProcesses } : {}),
    ...(deps.allowPersistentProcesses ? { allowPersistentProcesses: deps.allowPersistentProcesses } : {}),
    ...(deps.enforcedShellWriteGuard ? { enforcedShellWriteGuard: deps.enforcedShellWriteGuard } : {}),
    ...(deps.gitAiAttribution ? { gitAiAttribution: deps.gitAiAttribution } : {}),
    ...(deps.streamingEditValidation ? { streamingEditValidation: deps.streamingEditValidation } : {}),
    ...(deps.headless ? { headless: true } : {}),
  };
  const requestAdmission = (connection: EffectiveProviderConnection, runtimeConfig: RuntimeConfigRequestCapture): AdmittedClientOptions["requestAdmission"] => {
    return async (candidates) => {
      const capture = await deps.captureSubscriptionAdmission?.(candidates, runtimeConfig.providerSettings);
      return requestAdmissionFromCaptures(capture, connection);
    };
  };
  // The definition owner names the project this runtime serves, so every client
  // it builds writes provider diagnostics into its state directory and never resolves one.
  const admittedClientOptions = (providers: AccessProviderRegistry, connection: EffectiveProviderConnection, runtimeConfig: RuntimeConfigRequestCapture, eligibility: AdmittedClientOptions["eligibility"], providerSessionLifetime: AdmittedClientOptions["providerSessionLifetime"]): AdmittedClientOptions => {
    const admission = requestAdmission(connection, runtimeConfig);
    return {
      providers,
      projectRoot: deps.definitions.projectRoot,
      stateDir: deps.definitions.stateDir,
      requestAdmission: admission,
      allowTrainingRoutes: runtimeConfig.allowTrainingRoutes,
      providerSessionLifetime,
      notify: deps.notify,
      ...(deps.launcher === undefined ? {} : { launcher: deps.launcher }),
      ...(deps.authConditions === undefined ? {} : { observeAuthConditions: deps.authConditions.observeMutation }),
      ...(deps.recordModelRefusal === undefined ? {} : { recordModelRefusal: deps.recordModelRefusal }),
      ...(deps.waitForLogin === undefined ? {} : { waitForLogin: deps.waitForLogin }),
      ...(eligibility === undefined ? {} : { eligibility }),
    };
  };
  const clientOptions = (moduleSnapshot: FirstPartyModuleComposition, runtimeConfig: RuntimeConfigRequestCapture, connection: EffectiveProviderConnection, providerSessionLifetime: AdmittedClientOptions["providerSessionLifetime"]): CreateClientOptions => ({
    ...admittedClientOptions(accessProviderRegistry(moduleSnapshot), connection, runtimeConfig, undefined, providerSessionLifetime),
    authDir: connection.authDir,
    profileId: connection.profileId,
    getProviderModelEligibility: deps.getProviderModelEligibility,
  });
  const usageAuthority = deps.usageAuthority
  const profileId = usageAuthority?.profileId
  const acquireUsageSettlementAuthority = deps.acquireUsageSettlementAuthority
  const usageProfile: AgentOptions["usageProfile"] = usageAuthority === undefined || profileId === undefined || acquireUsageSettlementAuthority === undefined ? undefined : {
        profileId,
        authorityIncarnation: usageAuthority.authorityIncarnation,
        ...(deps.observeServed ? { observeServed: deps.observeServed } : {}),
        acquireAuthority: async (requestedProfileId: string) => {
          if (requestedProfileId !== profileId) throw new Error(`Usage settlement profile mismatch: expected ${profileId}, received ${requestedProfileId}`)
          const lease = await acquireUsageSettlementAuthority({ profileDir: deps.authDirectory(), profileId: requestedProfileId })
          if (lease.profileId !== profileId) {
            await lease.release()
            throw new Error(`Usage authority profile mismatch: expected ${profileId}, received ${lease.profileId}`)
          }
          if (lease.authorityIncarnation !== usageAuthority.authorityIncarnation) {
            await lease.release()
            throw new Error(`Usage authority incarnation changed for profile ${profileId}`)
          }
          return lease
        },
      }
  /** A caller's own module selection wins; `fallbackSelection` serves a caller
   *  that names none. */
  const hostedOptions = (
    options: AgentOptions,
    auth: AuthContext,
    surfaces: GenerationRuntimeToolSurfaces = generationSurfaces,
    fallbackSelection: FirstPartyModuleSnapshot = moduleSelection,
  ): RunnableAgentOptions => {
    return {
      ...options,
      auth,
      runtimeSurfaces: completeRuntimeToolSurfaces(options.runtimeSurfaces ?? {}, surfaces),
      resolveEnvSnapshot: options.resolveEnvSnapshot ?? deps.resolveEnvSnapshot,
      moduleSelection: options.moduleSelection ?? fallbackSelection,
      captureRuntimeConfig: deps.captureRuntimeConfig,
      awaitModelAccessSettled: deps.awaitModelAccessSettled,
      ...(usageProfile ? { usageProfile } : {}),
    }
  }
  const createLLMClient: LLMClientFactory = async (model, requestedSnapshot, requestedConfig, providerSessionLifetime) => {
    const moduleSnapshot = requestedSnapshot ?? moduleSelection();
    const runtimeConfig = requestedConfig ?? deps.captureRuntimeConfig();
    const auth = deps.connection?.auth ?? accountAuth();
    const providers = accessProviderRegistry(moduleSnapshot);
    const connection = deps.connection ?? captureAccountConnection(auth, deps.authDirectory(), providers, deps.profileId);
    if (!deps.connection) return createClient(model, modelsClient, auth, {
      ...clientOptions(moduleSnapshot, runtimeConfig, connection, providerSessionLifetime),
      connection,
      eligibility: deps.getProviderModelEligibility?.(),
    });
    const eligibility = deps.getProviderModelEligibility?.();
    const plan = providers.selection.plan(model, connection, eligibility, runtimeConfig.allowTrainingRoutes);
    return createAdmittedClient(plan, modelsClient, connection, admittedClientOptions(providers, connection, runtimeConfig, eligibility, providerSessionLifetime));
  };
  const captureProviderConnection: CaptureProviderConnection = async (requestedConfig, moduleSnapshot = moduleSelection()) => {
    const access = await deps.captureModelAccess?.();
    const runtimeConfig = requestedConfig?.profileId === deps.profileId ? requestedConfig : deps.captureRuntimeConfig();
    const providers = accessProviderRegistry(moduleSnapshot);
    const connection = deps.connection ?? captureAccountConnection(access?.auth ?? accountAuth(), deps.authDirectory(), providers, deps.profileId);
    const eligibility = access?.worker ?? deps.getProviderModelEligibility?.();
    const admissions = new Map<string, Promise<RequestAdmission>>();
    const capturedAdmission = (candidates: readonly AccessProviderCandidate[]): Promise<RequestAdmission> => {
      const key = JSON.stringify(candidates.map((candidate) => [accessProviderAccountKey(candidate), candidate.spendMode]));
      let admission = admissions.get(key);
      if (admission === undefined) {
        admission = requestAdmission(connection, runtimeConfig)(candidates);
        admissions.set(key, admission);
      }
      return admission;
    };
    return {
      connection,
      providers,
      eligibility,
      runtimeConfig,
      requestAdmission: capturedAdmission,
      admit(plans) {
        const createAdmittedLLMClient: LLMClientFactory = (model, _moduleSnapshot, requestConfig, providerSessionLifetime) => {
          const requestRuntimeConfig = requestConfig ?? runtimeConfig;
          const plan = plans.get(model);
          if (!plan) throw new Error(`Model "${model}" was not admitted for this run`);
          return createAdmittedClient(plan, modelsClient, connection, admittedClientOptions(providers, connection, requestRuntimeConfig, eligibility, providerSessionLifetime));
        };
        return {
          createLLMClient: createAdmittedLLMClient,
          createAgent: (options) => new LiveAgent(
            hostedOptions(
              options,
              connection.auth,
              { ...generationSurfaces, webSearch: webSearchFor(connection), accountRequests: accountRequestsFor(connection) },
              () => providers.composition,
            ),
            createAdmittedLLMClient,
            deps.definitions,
            breadcrumbMaintenance,
            undefined,
            options.captureModelRuntime ?? (async () => ({
              generation: deps,
              createLLMClient: createAdmittedLLMClient,
              captureProviderConnection: options.captureProviderConnection,
            })),
          ),
        };
      },
    };
  };
  /** The options, the client factory, and the model runtime of one agent that `options` describe, on `auth`. */
  const agentParts = (options: AgentOptions) => {
    const auth = deps.connection?.auth ?? options.auth ?? deps.getAuth();
    const agentClient: LLMClientFactory = async (model, requestedSnapshot, requestedConfig, providerSessionLifetime) => {
      const moduleSnapshot = requestedSnapshot ?? moduleSelection();
      const runtimeConfig = requestedConfig ?? deps.captureRuntimeConfig();
      const providers = accessProviderRegistry(moduleSnapshot);
      const connection = deps.connection ?? captureAccountConnection(auth, deps.authDirectory(), providers, deps.profileId);
      if (!deps.connection) return createClient(model, modelsClient, auth, {
        ...clientOptions(moduleSnapshot, runtimeConfig, connection, providerSessionLifetime),
        connection,
        eligibility: deps.getProviderModelEligibility?.(),
      });
      const eligibility = deps.getProviderModelEligibility?.();
      const plan = providers.selection.plan(model, connection, eligibility, runtimeConfig.allowTrainingRoutes);
      return createAdmittedClient(plan, modelsClient, connection, admittedClientOptions(providers, connection, runtimeConfig, eligibility, providerSessionLifetime));
    };
    return {
      runnable: { ...hostedOptions(options, auth), captureProviderConnection: options.captureProviderConnection ?? captureProviderConnection },
      agentClient,
      captureModelRuntime: options.captureModelRuntime ?? (async () => ({ generation: deps, createLLMClient, captureProviderConnection })),
    };
  };
  const createAgent: AgentFactory = (options) => {
    const { runnable, agentClient, captureModelRuntime } = agentParts(options);
    return new LiveAgent(runnable, agentClient, deps.definitions, breadcrumbMaintenance, undefined, captureModelRuntime);
  };
  /** The authorities that build the requests of the session run that `options` describe, without its Agent. */
  const runSource = (options: AgentOptions) => {
    const { runnable, agentClient, captureModelRuntime } = agentParts(options);
    return {
      options: runnable,
      definitions: deps.definitions,
      captureModelRuntime,
      createRunner: (childOptions: RunnableAgentOptions) => new LiveAgent(childOptions, agentClient, deps.definitions, breadcrumbMaintenance, undefined, captureModelRuntime),
    };
  };
  const prepareRequest: RequestPreparer = (options, preparation) => {
    const source = runSource(options);
    return prepareRunRequest({ ...preparation, ...source, options: { ...source.options, providerSession: options.providerSession } });
  };
  const planCapabilities: CapabilityPlanner = (options) => planCapabilitiesOfRun(runSource(options));
  const previewPromptSections: PromptSectionPreviewer = (options) => previewPromptSectionsOfRun(runSource(options));
  return { moduleSelection, createAgent, prepareRequest, planCapabilities, previewPromptSections, createLLMClient, captureProviderConnection, usageProfile };
}
