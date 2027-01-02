/**
 * The inputs of a run's requests: what a send's loop and a pre-start's preparation both read. Building them
 * resolves the model selection and its route, reads the environment, the instructions, and memory, plans the tools,
 * and builds the system prompt, the turn reminders, the request context, and the conversation's seed. The resources
 * of a send's turn (usage, request audit, lifecycle hooks) are built around them in runtime-assembly.ts.
 */

import { liveExecutionCwd } from "../types.js";
import { Effect, Scope } from "effect";
import { ownedCommandRunner } from "../../../infra/owned-command.js";
import { sessionScratchDir } from "../../../infra/platform/files/paths.js";
import { loadEngineeringDoctrine, loadSystemPrompt } from "../../../infra/definitions/agent-assets/system-prompt.js";
import { canonicalize } from "../../../infra/providers/canonical-name.js";
import type { ReasoningEffort } from "../../../infra/providers/llm/models/models.js";
import { REASONING_EFFORTS } from "../../../infra/providers/llm/models/reasoning-effort.js";
import { composeModuleRuntimes, type ModuleRuntimes } from "../../../infra/definitions/modules/module-runtime.js";
import type { AgentLoopOptions } from "../agent-loop-types.js";
import type { ModelClient, ProviderSessionLifetime, ServingAttempt } from "../llm/types.js";
import type { ConversationMessage } from "../../../infra/providers/llm/conversation/conversation-message.js";
import { stableSystemPrompt, type SystemPromptTiers } from "../llm/system-prompt-tiers.js";
import { promptKindForPurpose } from "./prompt/agent-purpose.js";
import type { CaptureModelRuntime, LLMClientFactory } from "./model-runtime-capture.js";
import type { RuntimeConfigRequestCapture } from "../../config/request-config.js";
import type { ProjectDefinitionRegistry } from "../../../workflows/definitions/definition-registry.js";
import type { AgentDefinition } from "../../../infra/definitions/agent-definition.js";
import type { SkillDefinition } from "../../../workflows/skills/skill-schema.js";
import { type FirstPartyModule, type FirstPartyModuleComposition, disabledAgentTypes, installedModules } from "../../module-contract/module-catalog.js";
import { createToolRegistry } from "../tools/dispatch/tool-catalog.js";
import { skillLoadedFact } from "../../../workflows/skills/skill-facts.js";
import { executionEnvironmentOf } from "../tools/environment/local-environment.js";
import { selectedToolNames } from "../tools/dispatch/tool-dispatch.js";
import { callerToolGrant, planToolExposure, type ToolGrant } from "../tools/dispatch/tool-exposure-planner.js";
import { deriveChildRuntimeSurfaces, learningReviewToolNames, toolRegistryFromComposition } from "../tools/dispatch/tool-registry.js";
import type { KernelToolDeps, ServingModel } from "../tools/kernel-tool-deps.js";
import { promptSectionsOff } from "../../../protocol/settings/prompt-sections.js";
import { defaultCacheRetention, requestKernel, sharesTreeHost, type KernelRequestFacts, type KernelRunFacts } from "./request-kernel.js";
import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js";
import { createModuleRuntimeServices, type ChildCapabilityRun } from "./module-services/module-runtime-services.js";
import { createRequestToolSurface, requestCapabilities, requestModelSelectionKey, type PlannedRequest, type RequestCapture, type RequestModelSelection, type RequestProviderRuntime } from "./request-tool-surface.js";
import { resolveModelInteractionProfile } from "./prompt/model-interaction-profile.js";
import type { Agent, AgentOptions, RunnableAgentOptions, RuntimeToolSurfaces } from "../types.js";
import { createChildSlotRegistry } from "./module-services/child-slot-registry.js";
import { loadAgentInstructions } from "./prompt/instructions/project-instructions.js";
import { buildSystemPromptParts, type BuildSystemPromptOptions, type SystemPromptPart } from "./prompt/system-prompt.js";
import { createPromptBaseline } from "./prompt/prompt-baseline.js";
import { conversationPromptBaselines } from "../../session/conversation-records/conversation-prompt-baseline.js";
import { runningDisplayBuildId } from "../../../infra/update/distribution/running-build.js";
import { readModuleMemory, requestSystemPromptOptions } from "./prompt/request-system-prompt.js";
import { isPersonTurn, turnReminders, type TurnReminderState } from "./prompt/turn-reminders.js";
import { budgetStreamIdOf, prepareRuntimeUsage } from "./usage/runtime-usage.js";
import { ProviderRuntimeCache, providerRuntimeRoutingKey, providerRuntimeServingKey, type ProviderClientCache } from "./provider-runtime-cache.js";
import { createRuntimeRequestAudit, type RuntimeConversation } from "./runtime-conversation.js";
import { withTurnRequestScope } from "./usage/turn-request-model-client.js";
import { modelRequestRoute } from "./active-request-context.js";
import { assembleInitialRequestContextWithSessionNotes, createRuntimeSessionNotes } from "./runtime-session-notes.js";
import { resolveCapturedRole, type CapturedRoleSelection } from "../../config/models/role-resolution.js";
import { ModelUnavailable } from "../llm/routing/runtime-errors.js";
import { AllCandidatesExhaustedError } from "../llm/errors.js";
import { SAFE_RECHECK_MS } from "../llm/routing/quota-window-observation.js";
import { conversationOwner, NO_EFFORT, openRoleSetting, runRolePick } from "./roles/role-pick.js";
import { commitToolNotice, toolNotice } from "./tool-notice.js";
import { createCapabilityNarrowing, narrowingStatements, recordingNarrowings } from "./prompt/capability-narrowing.js";
import { agentTypesTurnedOffSince } from "../../config/policy/definition-availability.js";
import { chatSectionsOff, holdSharedTree, shareChatSections, treeLogin, type SharedTree, type SharedTreeCapture } from "./shared-tree.js";

/** What builds the inputs of a run's requests: the same for a send and for a pre-start. */
export interface RequestInputsSource {
  /** Completion is in the type: runtime surfaces are attached by the runner
   *  before assembly, never guessed here. */
  options: RunnableAgentOptions;
  /** Definition owner of this runner's project: its briefs, its workflow
   *  summaries, and the live skill revision the model-callable tools read. */
  definitions: ProjectDefinitionRegistry;
  conversation: RuntimeConversation;
  /** Personas this runner may dispatch, captured once for its whole lifetime.
   *  Assembly never reads the persona tree itself: a turn must compose from the
   *  same registry the run started with. */
  personas: ReadonlyMap<string, AgentDefinition>;
  loadedSkillIds?: Set<string>;
  captureModelRuntime: CaptureModelRuntime;
  createRunner: (options: RunnableAgentOptions) => Agent;
  providerRuntimeCache?: Pick<ProviderClientCache<ModelClient>, "resolve">;
  providerSessionLifetime: ProviderSessionLifetime;
  /** The scope that closes when this run ends, when its provider lifetime outlives it (`AgentOptions.providerSession`).
   *  What only the run needs, such as its hold of its chat tree's shared state, ends with it. Absent when the provider
   *  lifetime is the run's own. */
  runScope?: Scope.Scope;
}

/** The resources of a send's turn that its request inputs read while they are built: the usage that scopes each
 *  request's client, and the hooks that announce a captured configuration
 *  and a new module runtime generation. A pre-start has none of them, because it sends no request. */
interface TurnHooks {
  readonly usage: Awaited<ReturnType<typeof prepareRuntimeUsage>>;
  readonly auxiliaryRequestAudit: ReturnType<typeof createRuntimeRequestAudit>;
}

/** How the request inputs are built: for a send with its turn's hooks, or for a pre-start, which `signal` stops. */
export type RequestInputsUse =
  | { readonly kind: "send"; readonly turn: TurnHooks }
  | { readonly kind: "prestart"; readonly signal: AbortSignal };

/** What a run's requests are made of: the model selection and its route, the environment, the instructions and
 *  memory, the tool plan, the system prompt, the turn reminders, the request context, and the conversation's seed.
 *  A send's loop reads them (`AgentLoopOptions`), and so does a pre-start (`prepareRequest`). */
export type RequestInputs = Pick<AgentLoopOptions,
  | "client" | "initialPlannedAttempt" | "initialInteractionProfile" | "tools" | "systemPrompt" | "turnReminders" | "hostMessages" | "onContextReset"
  | "initialRequestContext" | "executionCwd" | "currentExecutionCwd" | "executionEnvironment" | "seed" | "standingPersonWords" | "persistence" | "reasoningEffort"
  | "providerOptions" | "speed" | "cacheRetention" | "providerSessionKey" | "promptCacheKey" | "sessionId" | "conversationId"
  | "sessionEventStore" | "sessionEventReader" | "artifactScopeId">;

interface AssembledRequestInputs {
  readonly request: RequestInputs;
  /** The serving attempt that the run's first request plans. */
  readonly planned: ServingAttempt;
  readonly moduleRuntimes: ModuleRuntimes;
  readonly checkpoint: AgentLoopOptions["checkpoint"];
  readonly scratchDir: string | undefined;
  /** Reads memory, project instructions, and the selected instruction sections again at the person's next turn. */
  readonly onPersonTurn: (() => void) | undefined;
}

// A learning review calls only the tools its registrations mark, ambient ones
// included; every other tool stays advertised and refuses its call.
const LEARNING_REVIEW_GRANT: ToolGrant = { tools: learningReviewToolNames(createToolRegistry()), ambient: false };
// A side call answers in text: it is advertised its tree's tools and calls none.
const SIDE_CALL_GRANT: ToolGrant = { tools: new Set(), ambient: false };

// Runner options carry effort as free-form config text (external boundary);
// the provider request takes the canonical vocabulary or nothing.
function mapEffort(effort: string | undefined): ReasoningEffort | undefined {
  if (!effort) return undefined;
  const normalized = canonicalize(effort);
  return REASONING_EFFORTS.find((tier) => tier === normalized);
}

function learningReview(options: AgentOptions) {
  return options.purpose.kind === "chat-learning-review" ? options.purpose.review : undefined;
}

/** What the runner may call: a side call's fixed grant, or the caller's (`callerToolGrant`). */
function toolGrantOf(options: AgentOptions): ToolGrant | undefined {
  switch (options.purpose.kind) {
    case "chat-learning-review":
      return LEARNING_REVIEW_GRANT;
    case "session-title":
    case "catch-up-summary":
    case "learning-review-audit":
    case "chat-side-call":
    case "script-model-call":
      return SIDE_CALL_GRANT;
    default:
      return options.toolGrant && callerToolGrant(options.toolGrant, options.withheldTools);
  }
}

/** The shared tree that each owner scope holds. A scope holds its tree once, however many assemblies read it, such as
 *  the turns of one run or the pre-starts of one shown session. */
const treeHolds = new WeakMap<Scope.Scope, SharedTree>();

/** The provider lifetime of a runner of the chat tree rooted at `rootSessionId`. Every such runner, the tree's chat
 *  included, prefers the login of the tree's live host; only a tree-hosted runner shares that host, and it holds the
 *  tree's shared state until `owner` closes: its run's scope (`runScope`), or else the scope of its provider lifetime,
 *  such as the provider session of a shown session, which a pre-start takes. A host that the run opened holds the tree
 *  while it lives. `sends` is false for a pre-start, which runs no agent. */
function treeLifetime(lifetime: ProviderSessionLifetime, owner: Scope.Scope, rootSessionId: string | undefined, treeHosted: boolean, capture: (treeRoot: string) => SharedTreeCapture, sends: boolean): ProviderSessionLifetime {
  if (rootSessionId === undefined) return lifetime;
  const routed: ProviderSessionLifetime = { ...lifetime, treeRootSessionId: rootSessionId, treeLogin: () => treeLogin(rootSessionId) };
  if (!treeHosted) return routed;
  let tree = treeHolds.get(owner);
  if (tree === undefined) {
    const hold = holdSharedTree(rootSessionId, () => capture(rootSessionId), sends);
    Effect.runSync(Scope.addFinalizer(owner, Effect.sync(hold.release)));
    tree = hold.tree;
    treeHolds.set(owner, tree);
  }
  return { ...routed, sharedHost: tree };
}

/** The fixed prompt of a run whose purpose carries one: a headless task, a learning review's audit, or a session title. */
function headlessPromptOf(purpose: AgentOptions["purpose"]) {
  return "prompt" in purpose ? purpose.prompt : undefined;
}

/** The failure of a request whose role keeps a saved model that no signed-in account or enabled provider offers:
 *  the agent waits for it and checks again after the safe recheck interval, or at once when a sign-in, a key, an
 *  account, or a model setting changes (PI-MODEL-039). An agent of an unattended run has no person who can change any
 *  of these, so its failure stands (PI-AGENT-128). An id that no catalog lists is no model that a wait can serve, so
 *  its failure also stands (PI-MODEL-095). Each failure names the providers that the person can reconnect to clear it. */
function notOfferedFailure(options: AgentOptions, { role: { model }, listed, reconnect }: Extract<CapturedRoleSelection, { readonly kind: "unserved" }>, fixedModel?: boolean): Error {
  const remedy = reconnect.length === 0 ? undefined : `Reconnect ${new Intl.ListFormat("en").format(reconnect)} with /auth`;
  if (!listed) return new ModelUnavailable({
    missing: remedy === undefined ? "offering" : "login",
    message: `No provider catalog lists the model "${model}". ${remedy === undefined ? "Choose" : `${remedy}, or choose`} a model that a provider offers, or a tier: cheap, mid, or powerful.`,
  });
  const message = `No signed-in account or enabled provider offers "${model}".${remedy === undefined ? "" : ` ${remedy}.`}`;
  if (fixedModel || options.capabilityAccess?.unattended === true) return new ModelUnavailable({ missing: remedy === undefined ? "provider" : "login", message });
  return new AllCandidatesExhaustedError({
    message,
    recovery: { kind: "at", atMs: Date.now() + SAFE_RECHECK_MS, hold: { kind: "recheck" } },
    unserved: { model, reason: "not_offered", ...(remedy === undefined ? {} : { answer: `${remedy}.` }) },
  });
}

/** What plans the tools of a run's requests: the run's source, the shared state of its chat tree when it is
 *  tree-hosted, and its turn when it sends. */
interface RunToolsSource {
  readonly input: Omit<RequestInputsSource, "providerRuntimeCache" | "providerSessionLifetime" | "runScope">;
  readonly tree: SharedTree | undefined;
  readonly turn?: TurnHooks;
  /** The serving model that the module runtimes read; absent for a capability plan. */
  readonly servingModel?: ServingModel;
  /** What a request's provider runtime gives its kernel: its serving model and its file-edit contract. A capability
   *  plan has no provider runtime and gives neither. */
  readonly serving: (providerRuntime: RequestProviderRuntime | undefined) => Pick<KernelRequestFacts, "servingModel" | "fileEditContract">;
}

/** The modules that a request's plan admits, and the modules that its own selection enables (`live`). A tree-hosted
 *  request plans from the tree's capture and narrows to its own selection. */
function requestModulesOf(options: RunnableAgentOptions, tree: SharedTree | undefined) {
  return {
    requestModules: tree === undefined ? options.moduleSelection : () => tree.modules,
    liveModules: (requestModuleSnapshot: FirstPartyModuleComposition): FirstPartyModuleComposition => tree === undefined ? requestModuleSnapshot : options.moduleSelection(),
  };
}

const configuredSectionsOff = (options: RunnableAgentOptions): readonly string[] => promptSectionsOff(options.captureRuntimeConfig().disabledPromptSections);

function treeCaptureOf(options: RunnableAgentOptions, treeRoot: string): SharedTreeCapture {
  const config = options.captureRuntimeConfig();
  return { modules: options.moduleSelection(), shellWriteGuard: config.shellWriteGuard, allowPersistentProcesses: config.allowPersistentProcesses, disabledTypes: disabledAgentTypes(config.moduleSections), promptSectionsOff: chatSectionsOff(treeRoot) ?? promptSectionsOff(config.disabledPromptSections) };
}

async function runtimeIdentityOf(options: RunnableAgentOptions, sessionId: string | undefined): Promise<Awaited<ReturnType<NonNullable<RuntimeToolSurfaces["sessions"]>["identity"]>> | undefined> {
  return sessionId && options.runtimeSurfaces.sessions ? await options.runtimeSurfaces.sessions.identity(sessionId) : undefined;
}

// The handoff that a child gets once it is published. A capability plan reads only that it is there, and never calls it.
const PLANNED_CHILD_HANDOFF: NonNullable<RuntimeToolSurfaces["handoff"]> = { onContent: () => { throw new Error("A capability plan runs no tool.") } };

/** The options that the first request of a child that `options` start plans from: this run's options with the
 *  child's purpose and grant, and the runtime surfaces that a child gets (`deriveChildRuntimeSurfaces`). */
export function childRunOptions(options: RunnableAgentOptions, child: ChildCapabilityRun): RunnableAgentOptions {
  const { toolNames: _names, toolActions: _actions, toolProfile: _profile, toolGrant: _grant, withheldTools: _withheld, savedWorkToolGrant: _savedWork, readOnly: _readOnly, allowedSubagentTypes: _types, ...run } = options;
  const surfaces = options.runtimeSurfaces;
  return {
    ...run, ...child,
    runtimeSurfaces: deriveChildRuntimeSurfaces(surfaces, { handoff: PLANNED_CHILD_HANDOFF, ...(surfaces.background ? { background: surfaces.background } : {}) }),
  };
}

/** The prompt build of a run's requests. A request whose prompt options equal the previous request's gets the same
 *  parts, so the conversation's fixed prompt compares nothing new; tools compare by the fields that the prompt reads,
 *  and everything else by value, with functions such as the capability check by identity. Every input that can
 *  change, such as a module fragment or the instructions of a new person turn, is a value of the options, so a changed
 *  input always builds again. */
function heldPromptBuild(): (options: BuildSystemPromptOptions) => readonly SystemPromptPart[] {
  let held: { readonly key: unknown; readonly parts: readonly SystemPromptPart[] } | undefined;
  return (options) => {
    const key = {
      ...options,
      tools: options.tools.map((tool) => ({
        name: tool.name, action: tool.action, description: tool.description, promptGuidelines: tool.promptGuidelines,
        livePromptGuidelines: tool.livePromptGuidelines?.(), promptCatalog: tool.promptCatalog, promptCatalogSections: tool.promptCatalogSections, promptExamples: tool.promptExamples,
      })),
    };
    if (held && sameValue(held.key, key)) return held.parts;
    held = { key, parts: buildSystemPromptParts(options) };
    return held.parts;
  };
}

/** What renders the prompt again when it changes: the code, the serving model, the tool definitions that the request
 *  sends, and the sections that the person turned off (ARCH-CONTEXT-044). */
function promptIdentity(model: string, surface: { definitionsIdentity(): string; readonly kernel: Pick<KernelToolDeps, "promptSectionsOff"> }): string {
  return [runningDisplayBuildId(), model, surface.definitionsIdentity(), ...surface.kernel.promptSectionsOff].join("\n");
}

/** Deep equality of plain data, with functions and other leaves compared by identity. */
function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null || Array.isArray(left) !== Array.isArray(right)) return false;
  const leftEntries = Object.entries(left);
  const rightEntries = new Map(Object.entries(right));
  return leftEntries.length === rightEntries.size
    && leftEntries.every(([key, value]) => rightEntries.has(key) && sameValue(value, rightEntries.get(key)));
}

/** Plans the tools of a run's requests: the one path that a send, a pre-start, and a capability plan
 *  (`planRunCapabilities`) take. It builds the run's module runtimes and its kernel for each request. */
function runToolPlanner(source: RunToolsSource) {
  const { input, tree, turn } = source;
  const { options, definitions, conversation, createRunner } = input;
  const promptKind = promptKindForPurpose(options.purpose);
  const sessionId = conversation.sessionId;
  const review = learningReview(options);
  const { liveModules } = requestModulesOf(options, tree);
  // Module auxiliary work can outlive this run. Its caller supplies any retained provider lifetime.
  const createLLMClient: LLMClientFactory = async (model, moduleSnapshot, runtimeConfig, lifetime) => {
    const capture = await input.captureModelRuntime();
    return capture.createLLMClient(model, moduleSnapshot, runtimeConfig, lifetime);
  };
  const runtimeSurfaces = options.runtimeSurfaces;
  const background = runtimeSurfaces.background;
  const childSlots = options.childSlots ?? createChildSlotRegistry();
  const registry = input.personas;
  const selected = selectedToolNames(options);
  const granted = toolGrantOf(options);
  const allowedNow = options.savedWorkToolGrant;
  const grantedSavedWork = granted && allowedNow ? { ...granted, tools: new Set(allowedNow.filter((name) => granted.tools.has(name))) } : granted;
  // Dispatching a subagent starts work that outlives this turn, so it takes a
  // host that owns it. No owner, no dispatch surface.
  const dispatchOwner = registry.size > 0 ? background : undefined;
  const checkpointOwner = conversation.requestAccounting?.owner ?? (sessionId ? { kind: "session" as const, sessionId } : undefined);
  const checkpointConversationId = review?.reviewRunId ?? conversation.aggregateId;
  const checkpoint = createRuntimeSessionNotes(options, checkpointConversationId, checkpointOwner);

  // Loads survive every wake of this retained runner, and learning review reads them.
  const { loadedSkillIds = new Set<string>() } = input;

  // A child plans from this run's conversation: the tree it shares and the
  // checkpoint it gets are this run's tree and a checkpoint of its own.
  const planChildCapabilities = (child: ChildCapabilityRun): Promise<CapabilityCheck> => planRunCapabilities({
    options: childRunOptions(options, child), definitions, conversation, personas: registry,
    captureModelRuntime: input.captureModelRuntime, createRunner,
  });
  const services = createModuleRuntimeServices({
    options, conversation, definitions, promptKind, personas: registry, childSlots,
    ...(source.servingModel ? { servingModel: source.servingModel } : {}),
    createRunner, planChildCapabilities, createLLMClient, loadedSkillIds,
    budgetStreamId: budgetStreamIdOf(conversation),
    auxiliaryRequestAudit: turn?.auxiliaryRequestAudit ?? createRuntimeRequestAudit(options, conversation),
    ...(turn?.usage.usageSettlement ? { usageSettlement: turn.usage.usageSettlement } : {}),
    ...(review ? { review } : {}),
    ...(dispatchOwner ? { dispatchOwner } : {}),
  });
  // Module runtimes follow each request's module snapshot (ARCH-STRUCTURE-027). A
  // module's runtime is built the first time a request finds the module
  // enabled and lives as long as the runner; a module that was never enabled
  // never runs its factory. Each generation holds only the modules its
  // request enables, and the host hears every new generation before the
  // request that planned it is sent.
  const runtimeInstances = new Map<string, unknown>();
  let runtimeGeneration: { readonly key: string; readonly modules: ModuleRuntimes } | undefined;
  const moduleRuntimesFor = async (requestModuleSnapshot: FirstPartyModuleComposition): Promise<ModuleRuntimes> => {
    const enabledModuleIds = new Set(requestModuleSnapshot.enabledModuleIds);
    const enabled = installedModules().flatMap((module: FirstPartyModule) => module.runtime && enabledModuleIds.has(module.id) ? [{ id: module.id, runtime: module.runtime }] : []);
    const key = enabled.map(({ id }) => id).join("\u0000");
    if (runtimeGeneration?.key === key) return runtimeGeneration.modules;
    for (const { id, runtime } of enabled) if (!runtimeInstances.has(id)) runtimeInstances.set(id, runtime.create(services));
    const modules = composeModuleRuntimes(enabled.map(({ id }) => [id, runtimeInstances.get(id)] as const));
    runtimeGeneration = { key, modules };
    if (turn) await options.lifecycle.onRuntimeAssembled?.({ modules });
    return modules;
  };
  // Tool execution reads the generation that its request planned.
  const moduleRuntimes: ModuleRuntimes = { get: (handle) => runtimeGeneration?.modules.get(handle) };

  const onSkillLoad = async (skill: SkillDefinition): Promise<void> => {
    if (review && !options.sessionEventWriter) throw new Error("self-review skill loads require a durable fact writer");
    if (options.sessionEventWriter) {
      const stored = await options.sessionEventWriter.record(skillLoadedFact({ name: skill.id }));
      if (!stored) throw new Error("skill load fact writer was disposed before the load landed");
    }
    loadedSkillIds.add(skill.id);
  };
  // What every request of the run gives its kernel (`requestKernel`).
  const kernelRun: KernelRunFacts = {
    options,
    surfaces: runtimeSurfaces,
    sessionId,
    personas: registry,
    ...(background ? { background } : {}),
    ...(checkpoint ? { checkpoint } : {}),
    treeHosted: sharesTreeHost(options.purpose),
    captureProviderConnection: async () => {
      const runtime = await input.captureModelRuntime();
      if (!runtime.captureProviderConnection) throw new Error("This runtime has no model access capture.");
      return runtime.captureProviderConnection();
    },
    onSkillLoad,
  };
  // A change of the person's selection applies from the chat's next message (PI-CAP-037), so a turn reads it once and
  // every request of the turn keeps it, as the turn keeps its memory and instructions.
  let sectionsOff = tree?.promptSectionsOff ?? configuredSectionsOff(options);
  const planRequestTools = async (request: RequestCapture): Promise<PlannedRequest> => {
    const requestModuleSnapshot = request.moduleSnapshot;
    const live = liveModules(requestModuleSnapshot);
    // Read now, not captured at assembly: the skill tool must observe the
    // revision published when this request is planned.
    const { runtimeConfig, providerRuntime, savedWork } = request;
    const grant = savedWork ? grantedSavedWork : granted;
    const kernel = requestKernel(kernelRun, {
      moduleSnapshot: requestModuleSnapshot, live, runtimeConfig, definitions: definitions.captureRevision(),
      shellWriteGuard: tree?.shellWriteGuard ?? runtimeConfig.shellWriteGuard,
      persistentProcessesAdvertised: tree?.allowPersistentProcesses ?? runtimeConfig.allowPersistentProcesses,
      treeDisabledTypes: tree?.disabledTypes ?? disabledAgentTypes(runtimeConfig.moduleSections),
      promptSectionsOff: sectionsOff,
      ...source.serving(providerRuntime),
    });
    const plan = await planToolExposure({
      kernel,
      modules: await moduleRuntimesFor(requestModuleSnapshot),
      registry: toolRegistryFromComposition(requestModuleSnapshot),
      ...(live === requestModuleSnapshot ? {} : { live }),
      ...(selected ? { selected } : {}),
      ...(grant ? { granted: grant } : {}),
      ...(options.toolProfile ? { profile: options.toolProfile } : {}),
    });
    return { ...plan, kernel };
  };
  return {
    planRequestTools, moduleRuntimesFor, moduleRuntimes, checkpoint,
    sectionsOff: () => sectionsOff,
    onPersonTurn: () => { sectionsOff = configuredSectionsOff(options); },
  };
}

/** What a capability plan reads: the run's options and conversation and the authorities that build its runs. */
export type RunCapabilitySource = Pick<RequestInputsSource, "options" | "definitions" | "conversation" | "personas" | "captureModelRuntime" | "createRunner">;

/** The tool plan of a run's first request, the module runtimes that it plans with, and who the run's session is. */
interface FirstRequestPlan {
  readonly request: PlannedRequest;
  readonly moduleSnapshot: FirstPartyModuleComposition;
  readonly modules: ModuleRuntimes;
  readonly sessionIdentity: Awaited<ReturnType<typeof runtimeIdentityOf>>;
}

/**
 * The tool plan of the first request of the run that `options` describe, through the path that the request takes, with
 * no model route. It resolves no model and no provider client, so it never waits for model access, and it sends no
 * request and writes no fact. A tool's logical identity does not depend on the serving model: the registrations that a
 * model's interaction profile selects between, such as `edit` and `apply_patch`, are one tool. A tree-hosted run plans
 * from its chat tree's shared state and holds that state only while it plans. The module runtimes that it creates live
 * only as long as the plan, and no `onRuntimeAssembled` announces them.
 */
export async function planFirstRequest(input: RunCapabilitySource): Promise<FirstRequestPlan> {
  const { options, conversation } = input;
  const runtimeIdentity = await runtimeIdentityOf(options, conversation.sessionId);
  const treeRoot = runtimeIdentity?.rootSessionId ?? options.treeRootSessionId;
  const hold = sharesTreeHost(options.purpose) && treeRoot !== undefined ? holdSharedTree(treeRoot, () => treeCaptureOf(options, treeRoot), true) : undefined;
  try {
    const { planRequestTools, moduleRuntimesFor } = runToolPlanner({ input, tree: hold?.tree, serving: () => ({}) });
    const moduleSnapshot = requestModulesOf(options, hold?.tree).requestModules();
    const request = await planRequestTools({ moduleSnapshot, runtimeConfig: options.captureRuntimeConfig() });
    return { request, moduleSnapshot, modules: await moduleRuntimesFor(moduleSnapshot), sessionIdentity: runtimeIdentity };
  } finally {
    hold?.release();
  }
}

/** The agent check of the first request of the run that `options` describe (ARCH-CONTEXT-033), from that request's tool
 *  plan (`planFirstRequest`). The text that only the run's agent reads, such as its opening turn, renders from it. */
export async function planRunCapabilities(input: RunCapabilitySource): Promise<CapabilityCheck> {
  return requestCapabilities((await planFirstRequest(input)).request);
}

/** The inputs of a run's requests, opened: the serving attempt that the run's first request plans, which the model
 *  selection and the resolve of the session's client decided, and the build of the rest. */
interface OpenedRequestInputs {
  readonly planned: ServingAttempt;
  /** Reads the environment, the conversation's seed, the instructions, and memory, plans the tools, and builds the
   *  system prompt and the turn reminders (`RequestInputs`). */
  build(): Promise<AssembledRequestInputs>;
}

/** Opens the inputs of a run's requests (`RequestInputs`): it resolves the model selection and the session's client,
 *  and builds the rest only when `build` is called, so a pre-start can stop before it reads the environment, the
 *  history, the tools, or the prompt. For a pre-start, the module runtimes that tool planning creates live only as long
 *  as the returned inputs, and no `onRuntimeAssembled` announces them: that hook announces a generation before a
 *  request that is sent, and a pre-start sends none. */
export async function openRequestInputs(input: RequestInputsSource, use: RequestInputsUse): Promise<OpenedRequestInputs> {
  const { options } = input;
  const conversation = input.conversation;
  const sessionId = conversation.sessionId;
  const conversationAggregateId = conversation.aggregateId;
  const headlessPrompt = headlessPromptOf(options.purpose);
  const turn = use.kind === "send" ? use.turn : undefined;

  const { runtimeSurfaces } = options;
  const providerRuntimeCache = input.providerRuntimeCache ?? new ProviderRuntimeCache<ModelClient>();
  const rolePick = runRolePick(options, conversation);
  const captureSelection = async (runtimeConfig: RuntimeConfigRequestCapture, moduleSnapshot: FirstPartyModuleComposition): Promise<RequestModelSelection> => {
    const runtime = await input.captureModelRuntime();
    const connection = await runtime.captureProviderConnection?.(runtimeConfig, liveModules(moduleSnapshot));
    const roles = await options.resolveRoles?.(connection) ?? new Map();
    const selected = options.requestSelection ? await options.requestSelection(roles) : {
      model: options.model,
      effort: typeof options.effort === "function" ? await options.effort() : options.effort,
      speed: options.speed,
      providerOptions: options.providerOptions,
    };
    return { ...selected, effort: mapEffort(selected.effort), capture: { runtime, connection } };
  };
  const prepareProviderRuntime = async (requestModuleSnapshot: FirstPartyModuleComposition, requestedConfig: RuntimeConfigRequestCapture, capturedSelection?: RequestModelSelection): Promise<RequestProviderRuntime> => {
    const authored = capturedSelection ?? await captureSelection(requestedConfig, requestModuleSnapshot);
    const modelRuntime = authored.capture?.runtime ?? await input.captureModelRuntime();
    const capture = authored.capture?.connection;
    const runtimeConfig = capture?.runtimeConfig ?? requestedConfig;
    if (turn && options.onRuntimeConfigCapture) await options.onRuntimeConfigCapture(runtimeConfig);
    const setting = authored.setting ?? authored;
    const roleId = authored.roleId ?? "chat";
    const openSetting = capture !== undefined && options.requestSelection !== undefined ? openRoleSetting(authored) : undefined;
    const held = openSetting && await rolePick.held(openSetting);
    const resolved = capture && options.requestSelection
      ? await resolveCapturedRole(roleId, held === undefined
        ? { model: setting.model, effort: setting.effort, speed: setting.speed, provider_options: setting.providerOptions, defaultEffort: authored.setting?.defaultEffort, fixedModel: authored.fixedModel }
        : { model: held.model, effort: held.effort, speed: setting.speed, provider_options: setting.providerOptions, fixedModel: true },
      { selection: capture.providers.selection, connection: capture.connection, eligibility: capture.eligibility, allowTrainingRoutes: runtimeConfig.allowTrainingRoutes }, options.userDataRoot)
      : undefined;
    if (resolved && (resolved.kind === "access-pending" || resolved.kind === "no-selection")) throw new ModelUnavailable({
      missing: resolved.kind === "access-pending" ? "access" : "provider",
      message: resolved.kind === "access-pending" ? "Model access is still being checked." : "The active profile has no reachable model.",
    });
    // Only a send records the pick: a pre-start sends nothing, and the send after it picks again from the same capture.
    if (openSetting !== undefined && resolved !== undefined && held === undefined && turn !== undefined) await rolePick.record(openSetting, resolved.role);
    if (resolved?.kind === "unserved") throw notOfferedFailure(options, resolved, authored.fixedModel);
    const selection = resolved?.kind === "selected" ? { ...resolved.role, effort: mapEffort(resolved.role.effort ?? NO_EFFORT) } : authored;
    const { model, providerOptions, speed } = selection;
    if (!model) throw new ModelUnavailable({ missing: "provider", message: "The active profile has no reachable model." });
    const capturedCreateLLMClient = resolved?.kind === "selected" && capture
      ? capture.admit(new Map([[model, resolved.plan]])).createLLMClient
      : modelRuntime.createLLMClient;
    const routingKey = providerRuntimeRoutingKey(model, providerOptions, runtimeConfig.providerSettings);
    const servingPlan = resolved?.kind === "selected" ? resolved.plan : capture?.providers.selection.plan(model, capture.connection, capture.eligibility, runtimeConfig.allowTrainingRoutes);
    const servingKey = capture && servingPlan?.kind === "admitted" ? providerRuntimeServingKey(servingPlan, capture.connection) : modelRuntime.generation;
    const providerModules = liveModules(requestModuleSnapshot);
    // A pre-start that its owner stopped, as when the chat's turn started, never replaces the client that a send uses.
    if (use.kind === "prestart") use.signal.throwIfAborted();
    const cachedClient = await providerRuntimeCache.resolve(providerModules, servingKey, routingKey, (lifetime) => capturedCreateLLMClient(model, providerModules, runtimeConfig, lifetime),
      { lifetime: providerSessionLifetime });
    const client = turn ? withTurnRequestScope(cachedClient, turn.usage.usageTracker) : cachedClient;
    const interactionProfile = resolveModelInteractionProfile(cachedClient.model, cachedClient.modelFamily);
    // The cached client can outlive the eligibility, the training-route permission, and the spend admission that it was
    // built on, so this request admits on its own capture of each, the one that its role selection read.
    const admittedRequest = await client.admitRequest({
      speed, providerOptions,
      ...(capture === undefined ? {} : { eligibility: capture.eligibility, allowTrainingRoutes: runtimeConfig.allowTrainingRoutes, requestAdmission: capture.requestAdmission }),
    });
    const plannedAttempt = await admittedRequest.plannedAttempt(providerOptions);
    const mainRoute = modelRequestRoute(client, providerOptions, speed);
    return {
      mainRoute,
      plannedAttempt,
      admittedRequest,
      interactionProfile,
      role: { model, effort: selection.effort, providerOptions },
      selectionKey: requestModelSelectionKey(authored),
      selectionGeneration: capture ? modelRuntime.generation : undefined,
      selectionEligibility: capture?.eligibility,
      runtimeConfig,
    };
  };
  // Resolve independent prompt inputs before capturing the first request's
  // immutable auth, quota, and consent evidence. A pre-start reads the
  // environment only once it builds the rest of its request.
  const { resolveEnvSnapshot } = options;
  const readEnvSnapshot = () => resolveEnvSnapshot && executionEnvironmentOf(runtimeSurfaces).snapshot({ projectRoot: options.projectRoot, executionCwd: liveExecutionCwd(options) }, resolveEnvSnapshot);
  const [sendEnvSnapshot, runtimeIdentity] = await Promise.all([
    use.kind === "send" ? readEnvSnapshot() : undefined,
    runtimeIdentityOf(options, sessionId),
  ]);
  // Memory and project instructions take effect when the run starts and, in a
  // chat, when the person starts a turn with a message or a Resume
  // (ARCH-LEARNING-009, PI-AGENT-037). The prompt build reads them, the first
  // build after the boundary loads the current bytes, and every later request
  // of that turn reuses them, so one turn keeps one system prompt. A
  // background notice starts no reload. An override is fixed by its owner and
  // never reloads, such as a workflow's frozen memory. A subagent takes no
  // override: it loads the chain for its own directory at its start, so an
  // edit reaches a child that starts later in the dispatcher's turn.
  // A move of the chat selects the instructions of its new directory at once (ARCH-CONTEXT-024): the prompt
  // baseline then states the changed part once, where the move applies (ARCH-CONTEXT-044).
  let turnAgentsMd: { readonly value: string | undefined; readonly executionCwd: string } | undefined;
  let turnMemory: { readonly value: string | null } | undefined;
  const agentsMd = (): string | undefined => {
    if (options.agentsMd !== undefined) return options.agentsMd;
    const executionCwd = liveExecutionCwd(options);
    if (turnAgentsMd?.executionCwd !== executionCwd) turnAgentsMd = { executionCwd, value: loadInstructions(executionCwd) };
    return turnAgentsMd.value;
  };
  const loadInstructions = (executionCwd: string): string | undefined => loadAgentInstructions({
    executionCwd,
    projectRoot: options.projectRoot,
    stateDir: options.stateDir,
    accountHome: options.accountHome,
    userDataRoot: options.userDataRoot,
    ...(runtimeSurfaces.launcher ? { runCommand: ownedCommandRunner(runtimeSurfaces.launcher) } : {}),
  });
  // Participation is decided per request (`requestSystemPromptOptions`): a
  // request that does not hold Learning carries no memory, whatever the turn
  // captured.
  const memory = (requestModuleSnapshot: FirstPartyModuleComposition): string | null => options.memorySnapshot !== undefined
    ? options.memorySnapshot
    : (turnMemory ??= { value: readModuleMemory(requestModuleSnapshot, options) }).value;
  const refreshesAtPersonTurn = options.purpose.kind === "interactive-chat";
  const onPersonTurn = (): void => {
    turnAgentsMd = undefined;
    turnMemory = undefined;
  };
  const treeHosted = sharesTreeHost(options.purpose);
  // A tree-hosted runner holds its tree's shared state for its provider
  // lifetime and plans every request from the tree's capture, so its
  // tools match every other agent of the tree host byte for byte. Its own
  // selection (`live`) narrows what it may call and alone admits providers:
  // the capture fixes advertised tools, never provider admission
  // (ARCH-RUNTIME-068). The tree's first tree-hosted runner takes the capture,
  // whatever provider serves it, because a failover can move any request of
  // the tree onto the host, and the host must then see the same tools.
  const treeRoot = runtimeIdentity?.rootSessionId ?? options.treeRootSessionId;
  const runScope = input.runScope ?? input.providerSessionLifetime.scope;
  const providerSessionLifetime = treeLifetime(input.providerSessionLifetime, runScope, treeRoot, treeHosted, (root) => treeCaptureOf(options, root), turn !== undefined);
  const tree = providerSessionLifetime.sharedHost;
  const { requestModules, liveModules } = requestModulesOf(options, tree);
  const moduleSnapshot = requestModules();
  const initialProviderRuntime = await prepareProviderRuntime(moduleSnapshot, options.captureRuntimeConfig());
  return {
    planned: initialProviderRuntime.plannedAttempt,
    async build(): Promise<AssembledRequestInputs> {
      // A fresh context states the date on which it opens (PI-MODEL-093), so a compaction reads the environment again.
      let envSnapshot: Promise<Awaited<ReturnType<typeof readEnvSnapshot>>> | undefined = Promise.resolve(use.kind === "send" ? sendEnvSnapshot : await readEnvSnapshot());
      const initialRuntimeConfig = initialProviderRuntime.runtimeConfig ?? options.captureRuntimeConfig();
      const client = initialProviderRuntime.mainRoute.client;
      const planned = initialProviderRuntime.plannedAttempt;
      const planner = runToolPlanner({
        input, tree, ...(turn ? { turn } : {}),
        servingModel: {
          model: client.model,
          modelFamily: client.modelFamily,
          ...(planned.availableModels ? { availableModels: planned.availableModels } : {}),
        },
        serving: (providerRuntime) => {
          const requestClient = providerRuntime?.mainRoute.client ?? client;
          const requestPlan = providerRuntime?.plannedAttempt ?? planned;
          return {
            fileEditContract: providerRuntime?.interactionProfile.fileEditContract ?? initialProviderRuntime.interactionProfile.fileEditContract,
            servingModel: {
              model: requestClient.model,
              modelFamily: requestClient.modelFamily,
              ...(providerRuntime?.role?.effort === undefined || providerRuntime.role.effort === NO_EFFORT ? {} : { effort: providerRuntime.role.effort }),
              ...(providerRuntime?.mainRoute.speed ? { speed: providerRuntime.mainRoute.speed } : {}),
              ...(providerRuntime?.mainRoute.providerOptions ? { providerOptions: providerRuntime.mainRoute.providerOptions } : {}),
              ...(requestPlan.availableModels ? { availableModels: requestPlan.availableModels } : {}),
            },
          };
        },
      });
      const { planRequestTools, moduleRuntimesFor, moduleRuntimes, checkpoint } = planner;
      // The root chat of a tree decides the sections of the agents that it starts. A pre-start is no turn of the chat.
      if (turn && !treeHosted && treeRoot !== undefined && treeRoot === sessionId) {
        Effect.runSync(Scope.addFinalizer(runScope, Effect.sync(shareChatSections(treeRoot, planner.sectionsOff))));
      }
      const scratchDir = options.sessionDir ? sessionScratchDir(options.sessionDir) : undefined;
      await moduleRuntimesFor(moduleSnapshot);

      const toolSurface = await createRequestToolSurface(
        planRequestTools,
        requestModules,
        options.captureRuntimeConfig,
        prepareProviderRuntime,
        captureSelection,
        { moduleSnapshot, runtimeConfig: initialRuntimeConfig, providerRuntime: initialProviderRuntime },
      );

      // Request-stable prompt ingredients are assembled and transformed once. The
      // serving attempt appends only provider interaction notes after transformation.
      const corePrompt = headlessPrompt?.kind === "assembled" ? headlessPrompt.corePrompt : loadSystemPrompt(options);
      const engineeringDoctrine = headlessPrompt?.kind === "literal" || options.engineeringDoctrine === false ? undefined : loadEngineeringDoctrine(options);
      const buildPrompt = heldPromptBuild();
      const literalPrompt = headlessPrompt?.kind === "literal" ? stableSystemPrompt(headlessPrompt.systemPrompt) : undefined;
      // A durable conversation keeps its fixed prompt beside it, so every later run of it sends the same bytes. A
      // pre-start reads it and records nothing.
      const owner = conversationOwner(conversation);
      const recordedBaselines = owner && conversationAggregateId && options.sessionEventWriter
        ? conversationPromptBaselines(options.sessionEventReader, options.sessionEventWriter, owner, conversationAggregateId)
        : undefined;
      const promptBaseline = createPromptBaseline(
        recordedBaselines && (use.kind === "send" ? recordedBaselines : { read: recordedBaselines.read }),
        { sessionId, conversationId: conversationAggregateId },
      );
      const systemPrompt = async (attempt: ServingAttempt, interactionProfile: ReturnType<typeof resolveModelInteractionProfile>, messages: readonly ConversationMessage[]): Promise<SystemPromptTiers> => {
        const request = toolSurface.current();
        if (literalPrompt) return literalPrompt;
        return promptBaseline.prompt(buildPrompt(await requestSystemPromptOptions({
          purpose: options.purpose,
          corePrompt,
          engineeringDoctrine,
          agentsMd: agentsMd(),
          envBlock: (await (envSnapshot ??= Promise.resolve(readEnvSnapshot())))?.envBlock,
          scratchDir,
          checkpoint: checkpoint !== undefined,
          selfDebug: Boolean(options.sessionEventStore && conversationAggregateId),
          // Read once for the runtime: the identity changes only when another parent
          // adopts the session, so every request of this runtime carries one text.
          sessionIdentity: runtimeIdentity,
          interactionProfile,
          moduleSnapshot: request.moduleSnapshot,
          tools: request.tools,
          registrationIdentities: request.registrationIdentities,
          kernel: request.kernel,
          modules: await moduleRuntimesFor(request.moduleSnapshot),
          memory,
        })), promptIdentity(attempt.model, request), messages);
      };

      // A literal headless prompt carries no module guidance, so it carries no
      // module reminder either. A disabled module's reminder still reads the
      // history, so its `off` statement reaches the model.
      const turnReminderStates = async (): Promise<readonly TurnReminderState[]> => {
        if (headlessPrompt?.kind === "literal") return [];
        const request = toolSurface.current();
        const reminderInput = {
          kernel: request.kernel,
          modules: await moduleRuntimesFor(request.moduleSnapshot),
          tools: request.tools,
        };
        return request.moduleSnapshot.installedContributions.flatMap((contribution) => contribution.domain === "turnReminders" ? [{
          ...contribution.value, id: contribution.id,
          holds: request.moduleSnapshot.enabledModuleIds.includes(contribution.module) && contribution.value.holds(reminderInput),
        }] : []);
      };

      // The resolved conversation owns seed and persistence together.
      const persistence = { ...conversation.persistence, history: recordingNarrowings(conversation.persistence.history, sessionId) };
      // A tree-hosted agent learns from its first plan which advertised tools it
      // may not call: committed once into a durable conversation's opening turn,
      // or turn context that the first request records for a conversation that keeps no durable tree. A committed
      // notice also states the modules that the first plan turned off.
      const notice = treeHosted ? toolNotice(toolSurface.current(), options.readOnly === true) : undefined;
      // The narrowing reads the modules that the current request's plan refuses
      // as turned off, and the agent types that its live availability refuses
      // while the tree's text offers them, so the statement and the refusals of
      // one request agree.
      const narrowing = treeHosted ? createCapabilityNarrowing(() => toolSurface.current().moduleSnapshot) : undefined;
      const narrowingOf = (messages: readonly ConversationMessage[]) => {
        const request = toolSurface.current();
        const { definitionAvailability } = request.kernel;
        return narrowing?.due(messages, { moduleIds: request.turnedOff, types: agentTypesTurnedOffSince(definitionAvailability.tree, definitionAvailability.live) });
      };
      const opening = await conversation.seed();
      const seed = notice === undefined ? opening : await commitToolNotice(conversation, opening, notice, narrowingOf(opening.kind === "resume" ? opening.priorMessages : []));

      const standingPersonWords = "briefedPersonWords" in options.purpose ? options.purpose.briefedPersonWords : undefined;

      const sessionRequestContext = assembleInitialRequestContextWithSessionNotes(headlessPrompt, options.requestContext, checkpoint, toolSurface, options.purpose);
      const initialRequestContext = notice !== undefined && !persistence.committedTree
        ? [sessionRequestContext, notice].filter((text) => text !== undefined).join("\n\n")
        : sessionRequestContext;
      return {
        request: {
          client,
          initialPlannedAttempt: initialProviderRuntime.plannedAttempt,
          initialInteractionProfile: initialProviderRuntime.interactionProfile,
          tools: toolSurface,
          systemPrompt,
          // Only a person turn takes a reminder, so a tool hop reads no reminder state.
          turnReminders: async (messages) => [
            ...isPersonTurn(messages.at(-1)) ? turnReminders(messages, await turnReminderStates(), toolSurface.current().capabilities) : [],
            ...narrowingStatements(narrowingOf(messages)),
            ...promptBaseline.updates(messages),
          ],
          // The model of a script's call sees only what the script passed (PI-AGENT-184), and that of a catch-up only its evidence.
          ...(options.purpose.kind === "script-model-call" || options.purpose.kind === "catch-up-summary" ? { hostMessages: false as const } : {}),
          onContextReset: () => {
            promptBaseline.reset();
            envSnapshot = undefined;
          },
          ...(initialRequestContext !== undefined ? { initialRequestContext } : {}),
          executionCwd: options.executionCwd,
          ...(options.currentExecutionCwd ? { currentExecutionCwd: options.currentExecutionCwd } : {}),
          ...(runtimeSurfaces.executionEnvironment ? { executionEnvironment: runtimeSurfaces.executionEnvironment } : {}),
          seed,
          standingPersonWords,
          persistence,
          reasoningEffort: async () => mapEffort(typeof options.effort === "function" ? await options.effort() : options.effort),
          providerOptions: options.providerOptions,
          speed: options.speed,
          cacheRetention: defaultCacheRetention(options.purpose),
          providerSessionKey: conversation.providerSessionKey,
          artifactScopeId: conversation.artifactScopeId,
          // A run outside any chat tree is a tree of its own.
          promptCacheKey: treeRoot ?? conversation.providerSessionKey,
          sessionId,
          conversationId: conversationAggregateId,
          sessionEventStore: options.sessionEventStore,
          sessionEventReader: options.sessionEventReader,
        },
        planned,
        moduleRuntimes,
        checkpoint,
        scratchDir,
        onPersonTurn: refreshesAtPersonTurn ? () => { onPersonTurn(); planner.onPersonTurn(); } : undefined,
      };
    },
  };
}

