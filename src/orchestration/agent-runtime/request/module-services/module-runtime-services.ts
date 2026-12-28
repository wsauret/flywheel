import type { LearningReviewRun } from "./review-types.js";
/**
 * The per-runner kernel service bag a module runtime factory is built from.
 * Runtime assembly names every field it closes over once, so a module reads
 * the same authorities the kernel does without receiving `AgentOptions`
 * wholesale. Every field is a kernel authority; a module-owned value lives in
 * that module's runtime instance instead.
 */

import { liveExecutionCwd } from "../../types.js";
import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js";
import type { AgentDefinition } from "../../../../infra/definitions/agent-definition.js";
import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js";
import type { ModelFamily } from "../../../../infra/providers/llm/models/model-family.js";
import type { ProviderRequestOptions } from "../../../../infra/providers/llm/access/provider-options.js";
import type { UsageEntry } from "../../../../infra/providers/llm/usage/usage-entry.js";
import type { OwnedCommandRunner } from "../../../../infra/owned-command.js";
import { backgroundLauncher, type LauncherScope } from "../../../../infra/process-supervisor.js";
import { NO_MODULE_SERVICES, type ModuleServices } from "../../../../infra/definitions/modules/module-service.js";
import type { RuntimeEvent } from "../../../../infra/substrate/runtime-facts/runtime-event-types.js";
import type { ProjectDefinitionRegistry } from "../../../../workflows/definitions/definition-registry.js";
import type { SkillRegistryRevision } from "../../../../workflows/skills/skill-schema.js";
import type { RoleResolver } from "../../../config/roles.js";
import type { FirstPartyModuleSnapshot } from "../../../module-contract/module-catalog.js";
import type { AskUserController } from "../../tools/sessions/ask-user-controller.js";
import type { ProviderRequestAuditFact } from "../../../session/runtime-facts/provider-request-audit-facts.js";
import type { RecallPort } from "../../../../protocol/transcript/conversation-recall.js"
import type { SessionFactWriter } from "../../../session/persistence/session-fact-writer.js";
import type { WorkflowsMode } from "../../../../protocol/runtime/module-protocol-types.js";
import type { BackgroundExecutionOwner } from "../../background-execution/background-execution-owner.js";
import type { ForegroundBashHoldController } from "../../../session/control/background-work/foreground-bash-hold.js";
import type { CaptureProviderConnection, LLMClientFactory } from "../model-runtime-capture.js";
import type { ModuleRequestAuditWriter } from "../../llm/provider-request-audit.js";
import type { CaptureRuntimeConfig } from "../../../config/request-config.js";
import type { ChildSlotRegistry } from "./child-slot-registry.js";
import type { PromptKind } from "../prompt/system-prompt.js";
import type { ExternalSkillChildGrant } from "../../tools/definitions/skill.js";
import type { ShellRuntimeClient } from "../../tools/bash/execution/shell-runtime-types.js";
import type { UsageSettlementContext } from "../usage/attempt-settlement.js";
import type { Agent, AgentOptions, AgentPurpose, CreateChildConversation, RuntimeToolSurfaces, RunnableAgentOptions } from "../../types.js";
import type { CapabilityAccess } from "../../tools/types.js";
import type { ServingModel } from "../../tools/kernel-tool-deps.js";
import type { CapabilityCheck } from "../../../../infra/definitions/capability-text.js";
import type { RuntimeConversation } from "../runtime-conversation.js";
import { deriveChildRuntimeSurfaces } from "../../tools/dispatch/tool-registry.js";
import { ownedCommandRunner } from "../../../../infra/owned-command.js";
import type { ChildSessionAuthority } from "../../../module-contract/module-seams.js";

export interface ModuleRuntimeServices {
  readonly userDataRoot: string;
  readonly accountHome: string;
  readonly projectRoot: string;
  readonly stateDir: ProjectStateDir;
  readonly executionCwd: string;
  readonly sessionDir?: string;
  readonly sessionId?: string;
  readonly conversation: {
    readonly providerSessionKey: string;
    readonly aggregateId?: string;
    readonly artifactScopeId: string;
    readonly awaitDurableFacts?: () => Promise<void>;
  };
  readonly purpose: AgentPurpose;
  readonly promptKind: PromptKind;
  readonly effort?: AgentOptions["effort"];
  readonly speed?: AgentOptions["speed"];
  readonly providerOptions?: ProviderRequestOptions;
  /** The model the runner was assembled around, as the kernel serves it to tools. Absent for a capability plan
   *  (`planRunCapabilities`), which plans the run's tools with no model route and runs nothing. */
  readonly servingModel?: ServingModel;
  readonly availableModels?: ReadonlyMap<ModelFamily, ReadonlySet<string>>;
  /** The capability boundary this runner was admitted on, for module work
   *  that starts outside a tool call and must still be admitted. */
  readonly capabilityAccess?: CapabilityAccess;
  readonly resolveRoles?: RoleResolver;
  readonly allowedSubagentTypes?: ReadonlySet<string>;
  readonly personas: ReadonlyMap<string, AgentDefinition>;
  readonly childSlots: ChildSlotRegistry;
  readonly definitions: ProjectDefinitionRegistry;
  /** Skill revision this runner's deterministic required-skill composition
   *  reads. A workflow passes the revision its host bound; absent, the
   *  current revision is captured at each dispatch. */
  readonly boundSkills?: SkillRegistryRevision;
  readonly createRunner: (options: RunnableAgentOptions) => Agent;
  /** The agent check of a child that this runner starts (ARCH-CONTEXT-033), as the child's first request plans its
   *  tools (`planChildCapabilities`), so text that only the child reads renders before the child runs. */
  readonly planChildCapabilities: (child: ChildCapabilityRun) => Promise<CapabilityCheck>;
  readonly createLLMClient: LLMClientFactory;
  readonly captureRuntimeConfig: CaptureRuntimeConfig;
  readonly captureProviderConnection?: CaptureProviderConnection;
  readonly awaitModelAccessSettled: RunnableAgentOptions["awaitModelAccessSettled"];
  /** The environment resolver of this runner's generation, which a child that this runner starts renders its own
   *  `<env>` block from. */
  readonly resolveEnvSnapshot?: RunnableAgentOptions["resolveEnvSnapshot"];
  readonly usageProfile?: AgentOptions["usageProfile"];
  readonly activeProfileId?: string;
  /** Where a request that a module starts in this runner's turn settles, as the loop's own requests do. */
  readonly usageSettlement?: UsageSettlementContext;
  readonly budgetStreamId: string;
  readonly auxiliaryRequestAudit: ModuleRequestAuditWriter;
  readonly auditObserver?: (fact: ProviderRequestAuditFact) => void;
  readonly usageObserver?: (entry: UsageEntry) => void;
  readonly onEvent: (event: RuntimeEvent) => void;
  readonly onBackgroundEvent?: (event: RuntimeEvent) => void;
  readonly onChildEvent?: (childSessionId: string, event: RuntimeEvent) => void;
  readonly waitForEventCapacity?: AgentOptions["waitForEventCapacity"];
  readonly createChildConversation?: CreateChildConversation;
  readonly subagentSessions?: ChildSessionAuthority;
  readonly sessionEventWriter?: SessionFactWriter;
  readonly sessionEventStore?: AsyncEventStateReadSurface;
  readonly projectionReader?: AsyncEventStateReadSurface;
  /** The learning review this runner serves, when it is one. */
  readonly review?: LearningReviewRun;
  /** Skill ids loaded over every wake of this retained runner. */
  readonly loadedSkillIds: Set<string>;
  readonly moduleSelection: FirstPartyModuleSnapshot;
  /** Runs a command for a module's tool, at background priority. */
  readonly runOwnedCommand?: OwnedCommandRunner;
  /** Launches at normal priority, for a process that serves the turn itself, such as a provider's engine. */
  readonly launcher?: LauncherScope;
  readonly background?: BackgroundExecutionOwner;
  /** The background owner a dispatch may hand work to. Absent when this
   *  runner has no persona to dispatch, so nothing can outlive its turn. */
  readonly dispatchOwner?: BackgroundExecutionOwner;
  readonly foregroundBashHold?: ForegroundBashHoldController;
  readonly shell?: ShellRuntimeClient;
  readonly startWorkflow?: RuntimeToolSurfaces["startWorkflow"];
  readonly workflowMode?: () => WorkflowsMode;
  readonly webSearch?: RuntimeToolSurfaces["webSearch"];
  readonly accountRequests: RuntimeToolSurfaces["accountRequests"];
  readonly externalSkillChildGrant?: ExternalSkillChildGrant;
  readonly askUser?: AskUserController;
  readonly recall?: RecallPort;
  /** The process-scoped module services, so a per-runner runtime reads its own module's service through its handle. */
  readonly modules: ModuleServices;
  readonly inheritableRuntimeSurfaces: RuntimeToolSurfaces;
}

/** What a child's run takes from the runner that starts it, beyond what it inherits: its purpose and its grant. */
export type ChildCapabilityRun = Pick<RunnableAgentOptions, "purpose" | "toolGrant" | "withheldTools" | "readOnly" | "allowedSubagentTypes">;

export interface ModuleRuntimeServicesInput {
  readonly options: RunnableAgentOptions;
  readonly servingModel?: ServingModel;
  readonly conversation: RuntimeConversation;
  readonly definitions: ProjectDefinitionRegistry;
  readonly promptKind: PromptKind;
  readonly personas: ReadonlyMap<string, AgentDefinition>;
  readonly childSlots: ChildSlotRegistry;
  readonly createRunner: (options: RunnableAgentOptions) => Agent;
  readonly planChildCapabilities: ModuleRuntimeServices["planChildCapabilities"];
  readonly createLLMClient: LLMClientFactory;
  readonly usageSettlement?: UsageSettlementContext;
  readonly budgetStreamId: string;
  readonly auxiliaryRequestAudit: ModuleRequestAuditWriter;
  readonly review?: LearningReviewRun;
  readonly loadedSkillIds: Set<string>;
  readonly dispatchOwner?: BackgroundExecutionOwner;
}

/** Names every kernel authority a runner's module runtimes may read, once. */
export function createModuleRuntimeServices(input: ModuleRuntimeServicesInput): ModuleRuntimeServices {
  const { options, conversation, definitions, promptKind, childSlots, createRunner, planChildCapabilities, createLLMClient, usageSettlement, budgetStreamId, auxiliaryRequestAudit, review, loadedSkillIds, dispatchOwner, servingModel } = input;
  const registry = input.personas;
  const { runtimeSurfaces, moduleSelection } = options;
  const background = runtimeSurfaces.background;
  const sessionId = conversation.sessionId;
  const conversationAggregateId = conversation.aggregateId;
  const usageProfile = options.usageProfile;
  return {
    userDataRoot: options.userDataRoot,
    accountHome: options.accountHome,
    projectRoot: options.projectRoot,
    stateDir: options.stateDir,
    // Read at each use, so a workflow or child that a chat starts after a move starts in its new directory.
    get executionCwd() { return liveExecutionCwd(options) },
    ...(options.sessionDir ? { sessionDir: options.sessionDir } : {}),
    ...(sessionId ? { sessionId } : {}),
    conversation: {
      providerSessionKey: conversation.providerSessionKey,
      ...(conversationAggregateId ? { aggregateId: conversationAggregateId } : {}),
      artifactScopeId: conversation.artifactScopeId,
      ...(conversation.awaitDurableFacts ? { awaitDurableFacts: conversation.awaitDurableFacts } : {}),
    },
    purpose: options.purpose,
    promptKind,
    ...(options.effort !== undefined ? { effort: options.effort } : {}),
    ...(options.speed === undefined ? {} : { speed: options.speed }),
    ...(options.providerOptions ? { providerOptions: options.providerOptions } : {}),
    ...(servingModel ? { servingModel } : {}),
    ...(options.availableModels ? { availableModels: options.availableModels } : {}),
    ...(options.capabilityAccess ? { capabilityAccess: options.capabilityAccess } : {}),
    ...(options.resolveRoles ? { resolveRoles: options.resolveRoles } : {}),
    ...(options.allowedSubagentTypes ? { allowedSubagentTypes: options.allowedSubagentTypes } : {}),
    personas: registry,
    childSlots,
    definitions,
    ...(options.skills ? { boundSkills: options.skills } : {}),
    createRunner,
    planChildCapabilities,
    createLLMClient,
    captureRuntimeConfig: options.captureRuntimeConfig,
    ...(options.captureProviderConnection ? { captureProviderConnection: options.captureProviderConnection } : {}),
    awaitModelAccessSettled: options.awaitModelAccessSettled,
    ...(options.resolveEnvSnapshot ? { resolveEnvSnapshot: options.resolveEnvSnapshot } : {}),
    ...(usageProfile ? { usageProfile } : {}),
    ...(options.activeProfileId ? { activeProfileId: options.activeProfileId } : {}),
    ...(usageSettlement ? { usageSettlement } : {}),
    budgetStreamId,
    auxiliaryRequestAudit,
    ...(options.auditObserver ? { auditObserver: options.auditObserver } : {}),
    ...(options.usageObserver ? { usageObserver: options.usageObserver } : {}),
    onEvent: options.onEvent,
    ...(options.onBackgroundEvent ? { onBackgroundEvent: options.onBackgroundEvent } : {}),
    ...(options.onChildEvent ? { onChildEvent: options.onChildEvent } : {}),
    ...(options.waitForEventCapacity ? { waitForEventCapacity: options.waitForEventCapacity } : {}),
    ...(options.createChildConversation ? { createChildConversation: options.createChildConversation } : {}),
    ...(options.subagentSessions ? { subagentSessions: options.subagentSessions } : {}),
    ...(options.sessionEventWriter ? { sessionEventWriter: options.sessionEventWriter } : {}),
    ...(options.sessionEventStore ? { sessionEventStore: options.sessionEventStore } : {}),
    ...(options.sessionEventReader ? { projectionReader: options.sessionEventReader } : {}),
    ...(review ? { review } : {}),
    loadedSkillIds,
    moduleSelection,
    ...(runtimeSurfaces.launcher ? { runOwnedCommand: ownedCommandRunner(backgroundLauncher(runtimeSurfaces.launcher)), launcher: runtimeSurfaces.launcher } : {}),
    ...(background ? { background } : {}),
    ...(dispatchOwner ? { dispatchOwner } : {}),
    ...(runtimeSurfaces.foregroundBashHold ? { foregroundBashHold: runtimeSurfaces.foregroundBashHold } : {}),
    ...(runtimeSurfaces.shell ?? background?.shell ? { shell: runtimeSurfaces.shell ?? background?.shell } : {}),
    ...(runtimeSurfaces.startWorkflow ? { startWorkflow: runtimeSurfaces.startWorkflow } : {}),
    ...(runtimeSurfaces.workflowMode ? { workflowMode: runtimeSurfaces.workflowMode } : {}),
    ...(runtimeSurfaces.webSearch ? { webSearch: runtimeSurfaces.webSearch } : {}),
    accountRequests: runtimeSurfaces.accountRequests,
    ...(runtimeSurfaces.externalSkillChildGrant ? { externalSkillChildGrant: runtimeSurfaces.externalSkillChildGrant } : {}),
    ...(runtimeSurfaces.askUser ? { askUser: runtimeSurfaces.askUser } : {}),
    ...(runtimeSurfaces.recall ? { recall: runtimeSurfaces.recall } : {}),
    modules: runtimeSurfaces.moduleServices ?? NO_MODULE_SERVICES,
    inheritableRuntimeSurfaces: deriveChildRuntimeSurfaces(runtimeSurfaces),
  };
}
