import type { AgentDefinition } from "../../../../../infra/definitions/agent-definition.js"
import type { AsyncEventStateReadSurface } from "../../../../../infra/substrate/store/event-store-types.js"
import type { ModelFamily } from "../../../../../infra/providers/llm/models/model-family.js"
import type { ModelInfo, ModelsClient } from "../../../../../infra/providers/llm/models/models.js"
import type { ProviderRequestOptions } from "../../../../../infra/providers/llm/access/provider-options.js"
import type { ModuleId } from "../../../../../protocol/runtime/module-ids.js"
import type { SkillRegistryRevision } from "../../../../../workflows/skills/skill-schema.js"
import type { Agent, AgentOptions, RunnableAgentOptions, RuntimeToolSurfaces } from "../../../../agent-runtime/types.js"
import type { BackgroundWorkRegistry } from "../../../../session/control/background-work/background-work.js"
import type { ChildSlotRegistry } from "../../../../agent-runtime/request/module-services/child-slot-registry.js"
import type { SessionFactWriter } from "../../../../session/persistence/session-fact-writer.js"
import type { PromptKind } from "../../../../agent-runtime/request/prompt/system-prompt.js"
import type { BriefScope } from "../../../../config/models/role-selection.js"
import type { RoleResolver } from "../../../../config/roles.js"
import type { ChildSessionAuthority, ChildSessionConversation, ParentNotificationDelivery } from "../../../../module-contract/module-seams.js"
import type { DefinitionAvailabilitySnapshot } from "../../../../config/policy/definition-availability.js"
import type { ModuleRuntimeServices } from "../../../../agent-runtime/request/module-services/module-runtime-services.js"

export interface SubagentDispatchDeps {
  userDataRoot: string
  accountHome: string
  agentRegistry: ReadonlyMap<string, AgentDefinition>
  capabilityRequirements: readonly ModuleId[]
  allowedSubagentTypes?: ReadonlySet<string>
  skills: SkillRegistryRevision
  /** Definition availability under the dispatcher's live selection. A fresh
   *  dispatch refuses a persona that is unavailable here, and the child's
   *  opening material renders against it (ARCH-CONTEXT-033). */
  definitionAvailability: DefinitionAvailabilitySnapshot
  /** The agent check of a child as its own first request plans its tools (`ModuleRuntimeServices.planChildCapabilities`).
   *  A fresh dispatch keeps only the declared tools that it answers yes to, and renders the child's task from it. */
  planChildCapabilities: ModuleRuntimeServices["planChildCapabilities"]
  modelFamily: ModelFamily
  availableModels?: ReadonlySet<string>
  modelInfos?: ReadonlyMap<string, ModelInfo>
  modelsClient?: ModelsClient
  parentModel: string
  parentEffort?: AgentOptions["effort"]
  parentSpeed?: AgentOptions["speed"]
  parentProviderOptions?: ProviderRequestOptions
  parentPromptKind: PromptKind
  /** A general subagent can render the chat prompt without being the chat. */
  parentPurpose: ModuleRuntimeServices["purpose"]["kind"]
  resolveRoles: RoleResolver
  briefScope?: BriefScope
  /** The approved intent that the dispatcher inherited, which its child inherits when the dispatcher's own checkpoint
   *  holds none (PI-AGENT-092). */
  inheritedIntent?: string
  /** What the person said in the brief of a dispatching workflow agent (`launchPersonWords`). */
  briefedPersonWords?: string
  onRenderEvent: (event: import("../../../../../infra/substrate/runtime-facts/runtime-event-types.js").RuntimeEvent) => void
  onChildRenderEvent: (childSessionId: string, event: import("../../../../../infra/substrate/runtime-facts/runtime-event-types.js").RuntimeEvent) => void
  backgroundTasks: BackgroundWorkRegistry
  deliverParentNotification?: ParentNotificationDelivery
  childSlots: ChildSlotRegistry
  sessionDir?: string
  sessionId: string
  providerSessionKey: string
  createRunner: (opts: RunnableAgentOptions) => Agent
  sessionEventWriter?: SessionFactWriter
  usageProfile?: AgentOptions["usageProfile"]
  authProfileId: string
  awaitDurableFacts?: () => Promise<void>
  waitForEventCapacity?: AgentOptions["waitForEventCapacity"]
  auditObserver?: RunnableAgentOptions["auditObserver"]
  usageObserver?: RunnableAgentOptions["usageObserver"]
  sessionEventStore?: AsyncEventStateReadSurface
  proactiveCompactionThreshold?: () => number
  captureRuntimeConfig: RunnableAgentOptions["captureRuntimeConfig"]
  captureProviderConnection?: import("../../../../agent-runtime/request/model-runtime-capture.js").CaptureProviderConnection
  awaitModelAccessSettled: RunnableAgentOptions["awaitModelAccessSettled"]
  /** The dispatcher's environment resolver: the child states its own directory with it. */
  resolveEnvSnapshot?: RunnableAgentOptions["resolveEnvSnapshot"]
  inheritableRuntimeSurfaces: RuntimeToolSurfaces
  moduleSelection: NonNullable<AgentOptions["moduleSelection"]>
  keepAliveIntervalMs?: number
  createChildConversation?: (id: string) => ChildSessionConversation
  subagentSessions: ChildSessionAuthority
}
