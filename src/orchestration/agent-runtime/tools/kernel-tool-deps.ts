/**
 * The kernel half of what a tool factory receives: the per-request facts and
 * host authorities every module may read. Nothing here is owned by a module;
 * a module reaches its own per-runner state through its runtime handle.
 */

import type { AgentDefinition } from "../../../infra/definitions/agent-definition.js";
import type { ModelFamily } from "../../../infra/providers/llm/models/model-family.js";
import type { ProviderRequestOptions } from "../../../infra/providers/llm/access/provider-options.js";
import type { ModelSpeed } from "../../../infra/providers/llm/models/model-speed.js";
import type { SkillRegistryRevision, SkillDefinition } from "../../../workflows/skills/skill-schema.js";
import type { AskUserController } from "./sessions/ask-user-controller.js";
import type { HandoffToolSchema } from "./sessions/handoff-tool-schema.js";
import type { RecallPort } from "../../../protocol/transcript/conversation-recall.js"
import type { BackgroundWorkRegistry } from "../../session/control/background-work/background-work.js";
import type { ExecutionEnvironment } from "./environment/execution-environment.js";
import type { ForegroundBashHoldController } from "../../session/control/background-work/foreground-bash-hold.js";
import type { ShellRuntimeClient } from "./bash/execution/shell-runtime-types.js";
import type { ExternalSkillChildGrant } from "./definitions/skill.js";
import type { CapabilityAccess } from "./types.js";
import type { FirstPartyModuleComposition } from "../../module-contract/module-catalog.js";
import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js";
import type { DefinitionAvailabilitySnapshot } from "../../config/policy/definition-availability.js";
import type { RuntimeConfigRequestCapture } from "../../config/request-config.js";
import type { AgentPurpose } from "../types.js";
import type { ModelInteractionProfile } from "../request/prompt/model-interaction-profile.js";
import type { SessionMessaging } from "../../session/control/messaging/session-messaging.js";
import type { CaptureProviderConnection } from "../request/model-runtime-capture.js";
import type { ConversationCheckpointOwner } from "../../session/conversation-records/conversation-checkpoint.js";

/** The model one request is served with. Per request, because the provider
 *  chain that serves a request is resolved per request. */
export interface ServingModel {
  readonly model: string;
  readonly modelFamily: ModelFamily;
  readonly availableModels?: ReadonlySet<string>;
  /** Absent when the model takes no effort. */
  readonly effort?: string;
  readonly speed?: ModelSpeed;
  readonly providerOptions?: ProviderRequestOptions;
}

export interface KernelToolDeps {
  /** The session whose agent makes the calls. Absent for a run without a session, which only plans its tools. */
  readonly sessionId?: string;
  /** Startup-selected account data root (ARCH-DIRECTORIES-001). The account-global skill
   *  store every skill surface of this turn resolves against lives under it. */
  readonly userDataRoot: string;
  /** Fresh session-profile accounts and eligibility for model inspection and line rankers, never the request's pinned capture. */
  readonly captureProviderConnection?: CaptureProviderConnection;
  readonly checkpoint?: ConversationCheckpointOwner;
  readonly handoff?: { readonly schema?: HandoffToolSchema };
  readonly askUser?: AskUserController;
  readonly recall?: RecallPort;
  /** The project's session messaging authority behind `message_session`
   *  and `list_sessions`. */
  readonly sessions?: SessionMessaging;
  /** Session-scoped authority for targeted background cancellation. */
  readonly backgroundTasks?: BackgroundWorkRegistry;
  /** The session's shell runtime, which runs every shell tool command as managed work of `backgroundTasks`. */
  readonly shell?: ShellRuntimeClient;
  /** What the agent works in, which runs its workspace tools. Absent means the project's computer. */
  readonly executionEnvironment?: ExecutionEnvironment;
  /** Session-scoped authority for foreground commands transferred to managed work. */
  readonly foregroundBashHold?: ForegroundBashHoldController;
  /** Captured cap for a foreground Bash call before managed transfer. */
  readonly foregroundBashHoldSeconds?: number;
  /** Effective host permission for unmanaged processes, read once per request. */
  readonly persistentProcesses?: boolean;
  /** Whether the shell's description states the write roots of the guard
   *  (PI-AGENT-068). A tree-hosted request reads its tree's capture, so every
   *  agent of the tree advertises the same shell bytes (ARCH-CONTEXT-018). */
  readonly shellWriteGuard: boolean;
  /** Reads the person's current `shell_write_guard` when the shell checks a
   *  command, so that a writing agent's refusals follow Settings whatever its
   *  description captured. Without it the shell enforces `shellWriteGuard`. */
  readonly enforcedShellWriteGuard?: () => Promise<boolean>;
  /** Whether the shell schema offers `persist_after_exit`, from the persistent-process policy that the tree
   *  captured, so every agent of the tree advertises the same shell bytes. `persistentProcesses` is the live
   *  policy that execution enforces. */
  readonly persistentProcessesAdvertised: boolean;
  /** The request-pinned file edit grammar of the serving model. */
  readonly fileEditContract?: ModelInteractionProfile["fileEditContract"];
  /** Capability boundary of the request being planned (ARCH-TOOLS-002). A tool whose
   *  required capabilities this context does not hold is not advertised, and
   *  its omission names policy. */
  readonly capabilities: Pick<CapabilityAccess, "available">;
  /** Definition availability of this request's definitions: `tree` under the modules of `moduleSnapshot` (for a
   *  tree-hosted request, its tree's capture), and `live` under the modules this agent's own selection holds. */
  readonly definitionAvailability: {
    readonly tree: DefinitionAvailabilitySnapshot;
    readonly live: DefinitionAvailabilitySnapshot;
  };
  /** The tree check that tool text renders from (ARCH-CONTEXT-033). Its tool terms are the tools that
   *  `moduleSnapshot` contributes, because tool text is built before planning settles the advertised set; its
   *  definition terms are `definitionAvailability.tree`. Every agent of one tree reads the same answers. */
  readonly treeCapabilities: CapabilityCheck;
  /** The sections of the built-in instructions that are off for this request (`promptSectionsOff`): the tree's
   *  captured selection for a tree-hosted request, else the selection of the chat's current turn
   *  (ARCH-CONTEXT-051). */
  readonly promptSectionsOff: readonly string[];
  /** The skill revision this request advertises and executes. Read once when
   *  the request is planned, so the catalog and the tool agree. */
  readonly skills?: SkillRegistryRevision;
  /** Records successful skill body loads. */
  readonly onSkillLoad?: (skill: SkillDefinition) => void | Promise<void>;
  /** Attempt-bounded captured external child package authority. */
  readonly externalSkillChildGrant?: ExternalSkillChildGrant;
  /** Immutable module composition that admitted this request. */
  readonly moduleSnapshot: FirstPartyModuleComposition;
  /** Next-request policy captured at the same admission boundary as tools and providers. */
  readonly runtimeConfig: RuntimeConfigRequestCapture;
  readonly purpose: AgentPurpose;
  /** Set when no person reads this request's tree: the root's capability boundary is unattended, and every agent and
   *  side call of the tree inherits it. Tool words that serve a person read this, never the agent's own purpose, so
   *  every agent of one tree advertises the same bytes (ARCH-CONTEXT-018, PI-AGENT-121). */
  readonly unattendedTree?: true;
  /** The model that serves this request. Absent for a capability plan (`planRunCapabilities`), which plans the run's
   *  tools with no model route and makes no request, so its tools are never called. */
  readonly servingModel?: ServingModel;
  /** The agent's definition marks it read-only: its shell tool refuses a
   *  command that writes a project file. */
  readonly readOnly?: boolean;
  /** The persona registry this runner dispatches from, and the agent types its
   *  grant allows; an absent grant allows every type. */
  readonly personas?: ReadonlyMap<string, AgentDefinition>;
  readonly allowedSubagentTypes?: ReadonlySet<string>;
  /** The request is served by the one agent host of its chat tree, whose key
   *  holds the tool list byte for byte. A tool whose per-agent surface is
   *  missing stays advertised and its call is refused, so every agent of the
   *  tree sends the same tool list. Absent or false: such a tool is omitted,
   *  as the chat's own engine needs no shared list. */
  readonly treeHosted?: boolean;
  /** The runtime has no client that reviews file changes, so its shell
   *  offers no mutating declaration (PI-AGENT-119). */
  readonly headless?: true;
}

/** How long a command or a script may hold its call when no setting says otherwise. */
export const DEFAULT_FOREGROUND_HOLD_MS = 240_000;

/** How long a command or a script of one agent's request may hold its call, from the captured setting. */
export function foregroundHoldMs({ foregroundBashHoldSeconds: seconds }: Pick<KernelToolDeps, "foregroundBashHoldSeconds">): number {
  return seconds === undefined ? DEFAULT_FOREGROUND_HOLD_MS : seconds * 1_000;
}
