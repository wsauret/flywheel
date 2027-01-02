import { assertNever } from "../../../infra/guards/assert-never.js";
import type { SkillDefinition } from "../../../workflows/skills/skill-schema.js";
import { attendedClosureMembers } from "../../../workflows/skills/skill-closure.js";
import type { ProjectDefinitionRegistryRevision } from "../../../workflows/definitions/definition-registry.js";
import { definitionAvailabilityOf } from "../../config/policy/definition-availability.js";
import { canonicalModuleIds } from "../../../protocol/runtime/module-ids.js";
import { disabledAgentTypes, type FirstPartyModuleComposition, type ModuleId } from "../../module-contract/module-catalog.js";
import { contributedToolIdentities, treeCapabilityCheck } from "./prompt/capability-checks.js";
import type { CapabilityAccess } from "../tools/types.js";
import type { AgentDefinition } from "../../../infra/definitions/agent-definition.js";
import type { BackgroundExecutionOwner } from "../background-execution/background-execution-owner.js";
import type { ModelInteractionProfile } from "./prompt/model-interaction-profile.js";
import type { RuntimeConfigRequestCapture } from "../../config/request-config.js";
import type { KernelToolDeps } from "../tools/kernel-tool-deps.js";
import type { AgentOptions, HostToolSurfaces, RunnableAgentOptions } from "../types.js";

/** Whether a session may share its provider process with the other such sessions of its chat tree (ARCH-PROVIDERS-006):
 *  a workflow agent or a subagent, whatever children it can start, and every side call of the tree (a title, a learning
 *  review and its audit, a side question, or a model call of a script). A chat keeps its own engine process. The price: a side
 *  call carries the tree's full tool list (about 53 KB, about 13k tokens, measured 2026-10-26) so that it can share the
 *  host process. */
export function sharesTreeHost(purpose: AgentOptions["purpose"]): boolean {
  switch (purpose.kind) {
    case "workflow-agent":
    case "subagent":
    case "session-title":
    case "catch-up-summary":
    case "chat-learning-review":
    case "learning-review-audit":
    case "chat-side-call":
    case "script-model-call":
      return true;
    case "interactive-chat":
    case "unattended-chat":
    case "workflow-follow-up":
    case "headless-task":
    case "chat-routing-benchmark":
    case "persona-benchmark":
      return false;
    default:
      return assertNever(purpose);
  }
}

/** The prompt-cache lifetime that a session's requests ask for where Flywheel sets one (ARCH-PROVIDERS-078): one hour
 *  for a root conversation, which waits on its children and on the person, and five minutes for every other purpose.
 *  Replayed on 30 days of requests (2026-11-10), five minutes priced a chat's input at 1.40 times one hour, a workflow
 *  agent's at 0.79 times, and a subagent's at 0.90 times. A person's `cache_retention` policy for the provider
 *  replaces it (`resolveCacheRetention`). */
export function defaultCacheRetention(purpose: AgentOptions["purpose"]): "5m" | "1h" {
  switch (purpose.kind) {
    case "interactive-chat":
    case "unattended-chat":
    case "headless-task":
      return "1h";
    case "workflow-agent":
    case "workflow-follow-up":
    case "subagent":
    case "session-title":
    case "catch-up-summary":
    case "chat-learning-review":
    case "learning-review-audit":
    case "chat-side-call":
    case "script-model-call":
    case "chat-routing-benchmark":
    case "persona-benchmark":
      return "5m";
    default:
      return assertNever(purpose);
  }
}

/** What every request of one run gives its kernel: the run's options and surfaces and the owners that the run holds. */
export interface KernelRunFacts {
  readonly options: Pick<RunnableAgentOptions, "userDataRoot" | "purpose" | "readOnly" | "allowedSubagentTypes" | "capabilityAccess">;
  readonly surfaces: HostToolSurfaces;
  readonly sessionId?: string | undefined;
  readonly personas: ReadonlyMap<string, AgentDefinition>;
  readonly background?: Pick<BackgroundExecutionOwner, "tasks" | "shell">;
  readonly checkpoint?: KernelToolDeps["checkpoint"];
  readonly treeHosted: boolean;
  readonly captureProviderConnection?: KernelToolDeps["captureProviderConnection"];
  readonly onSkillLoad?: (skill: SkillDefinition) => void | Promise<void>;
}

/** What one request gives its kernel: its module snapshot and the modules that its own selection enables (`live`),
 *  its configuration capture, the shell write guard that its tool bytes state, its definition revision, its serving
 *  model, and its file-edit contract. */
export interface KernelRequestFacts {
  readonly moduleSnapshot: FirstPartyModuleComposition;
  readonly live: FirstPartyModuleComposition;
  readonly runtimeConfig: RuntimeConfigRequestCapture;
  /** The described shell write guard: the tree's captured value for a tree-hosted request, else the request's
   *  configuration (`SharedTreeCapture`). */
  readonly shellWriteGuard: boolean;
  /** The persistent-process policy that the shell schema states: the tree's captured value for a tree-hosted
   *  request, else the request's configuration (`SharedTreeCapture`). */
  readonly persistentProcessesAdvertised: boolean;
  /** The agent types turned off for the tree's shared text: the tree's captured value for a tree-hosted request, else
   *  the request's configuration (`SharedTreeCapture`). */
  readonly treeDisabledTypes: readonly string[];
  /** The sections of the built-in instructions that are off: the tree's captured selection for a tree-hosted request,
   *  else the one that the run's current turn took (`SharedTreeCapture`). */
  readonly promptSectionsOff: readonly string[];
  /** The definitions this request advertises and executes, read once when the request is planned. */
  readonly definitions: ProjectDefinitionRegistryRevision;
  /** Absent for a capability plan, which plans the run's tools with no model route (`planRunCapabilities`). */
  readonly servingModel?: KernelToolDeps["servingModel"];
  /** Absent for a capability plan, like `servingModel`; the tools then plan the default contract's registration. */
  readonly fileEditContract?: ModelInteractionProfile["fileEditContract"];
}

const unattendedRevisions = new WeakMap<ProjectDefinitionRegistryRevision, ProjectDefinitionRegistryRevision>();

/** The revision that every agent of an unattended chat's tree plans under: no person reads the tree, so a method that
 *  a person answers or approves (`attended: true`) is not model-invocable there, and neither is a skill that composes
 *  one, because its load renders the whole closure (PI-AGENT-121). The catalog, every `skill:<id>` capability term,
 *  and every rule that reads one, such as the shell's worktree rule, then agree. Memoized per revision, because the
 *  definition graph is memoized per revision object, so every agent of the tree reads the same catalog bytes. */
function withoutAttendedSkills(revision: ProjectDefinitionRegistryRevision): ProjectDefinitionRegistryRevision {
  const memoized = unattendedRevisions.get(revision);
  if (memoized) return memoized;
  // A published revision holds only skills whose closure resolves: the loader drops the rest.
  const attended = new Set([...revision.skills.skills.values()]
    .filter((skill) => attendedClosureMembers([skill.id], revision.skills, `Skill "${skill.id}"`).length > 0)
    .map((skill) => skill.id));
  const skills = new Map([...revision.skills.skills].map(([id, definition]) => [id, attended.has(id) ? { ...definition, modelInvocable: false } : definition]));
  const unattended = { ...revision, skills: { ...revision.skills, skills, modelInvocable: revision.skills.modelInvocable.filter((definition) => !attended.has(definition.id)) } };
  unattendedRevisions.set(revision, unattended);
  return unattended;
}

/** What an agent's own selection holds now: a module that `live` enables and its capability access admits, and the
 *  definitions those modules make available while its configuration turns `disabledTypes` off. */
function liveSelection(live: FirstPartyModuleComposition, capabilityAccess: CapabilityAccess | undefined, definitions: ProjectDefinitionRegistryRevision, disabledTypes: readonly string[]) {
  const moduleIds = new Set(live.enabledModuleIds);
  const available = (capability: ModuleId): boolean => moduleIds.has(capability) && (capabilityAccess?.available(capability) ?? true);
  return { available, definitions: definitionAvailabilityOf(definitions, canonicalModuleIds(live.enabledModuleIds).filter(available), disabledTypes) };
}

/** The kernel facts of one request (`KernelToolDeps`). A run builds them per request, not per turn, because the tools
 *  that a request advertises reflect the capabilities in force when that request is made. A prompt dump builds them
 *  from the same facts, so it advertises what a live request advertises. */
export function requestKernel(run: KernelRunFacts, request: KernelRequestFacts): KernelToolDeps {
  const { options, surfaces } = run;
  const definitions = options.capabilityAccess?.unattended ? withoutAttendedSkills(request.definitions) : request.definitions;
  const { available, definitions: live } = liveSelection(request.live, options.capabilityAccess, definitions, disabledAgentTypes(request.runtimeConfig.moduleSections));
  const tree = definitionAvailabilityOf(definitions, request.moduleSnapshot.enabledModuleIds, request.treeDisabledTypes);
  return {
    ...(run.sessionId === undefined ? {} : { sessionId: run.sessionId }),
    userDataRoot: options.userDataRoot,
    ...(run.captureProviderConnection ? { captureProviderConnection: run.captureProviderConnection } : {}),
    ...(run.checkpoint ? { checkpoint: run.checkpoint } : {}),
    ...(surfaces.handoff ? { handoff: surfaces.handoff } : {}),
    ...(surfaces.askUser ? { askUser: surfaces.askUser } : {}),
    ...(surfaces.recall ? { recall: surfaces.recall } : {}),
    ...(surfaces.sessions ? { sessions: surfaces.sessions } : {}),
    ...(run.background ? { backgroundTasks: run.background.tasks, shell: run.background.shell } : {}),
    ...(surfaces.foregroundBashHold ? { foregroundBashHold: surfaces.foregroundBashHold } : {}),
    ...(request.runtimeConfig.foregroundBashHoldSeconds !== undefined ? { foregroundBashHoldSeconds: request.runtimeConfig.foregroundBashHoldSeconds } : {}),
    ...(surfaces.executionEnvironment ? { executionEnvironment: surfaces.executionEnvironment } : {}),
    persistentProcesses: request.runtimeConfig.allowPersistentProcesses,
    shellWriteGuard: request.shellWriteGuard,
    ...(surfaces.enforcedShellWriteGuard ? { enforcedShellWriteGuard: surfaces.enforcedShellWriteGuard } : {}),
    persistentProcessesAdvertised: request.persistentProcessesAdvertised,
    ...(request.fileEditContract ? { fileEditContract: request.fileEditContract } : {}),
    capabilities: { available },
    definitionAvailability: { tree, live },
    treeCapabilities: treeCapabilityCheck(request.moduleSnapshot, tree, contributedToolIdentities(request.moduleSnapshot), request.promptSectionsOff),
    promptSectionsOff: request.promptSectionsOff,
    skills: definitions.skills,
    ...(run.onSkillLoad ? { onSkillLoad: run.onSkillLoad } : {}),
    ...(surfaces.externalSkillChildGrant ? { externalSkillChildGrant: surfaces.externalSkillChildGrant } : {}),
    moduleSnapshot: request.moduleSnapshot,
    runtimeConfig: request.runtimeConfig,
    purpose: options.purpose,
    ...(options.capabilityAccess?.unattended ? { unattendedTree: true } : {}),
    ...(run.treeHosted ? { treeHosted: true } : {}),
    ...(surfaces.headless ? { headless: true } : {}),
    ...(options.readOnly ? { readOnly: true } : {}),
    personas: run.personas,
    ...(options.allowedSubagentTypes ? { allowedSubagentTypes: options.allowedSubagentTypes } : {}),
    ...(request.servingModel ? { servingModel: request.servingModel } : {}),
  };
}
