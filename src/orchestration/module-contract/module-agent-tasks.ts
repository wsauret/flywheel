import type { AgentDefinition } from "../../infra/definitions/agent-definition.js"
import type { CapabilityCheck } from "../../infra/definitions/capability-text.js"
import type { RuntimeEvent } from "../../infra/substrate/runtime-facts/runtime-event-types.js"
import type { HandoffToolSchema } from "../agent-runtime/tools/sessions/handoff-tool-schema.js"
import type { RuntimeTool } from "../agent-runtime/tools/types.js"
import type { FirstPartyModuleComposition } from "./module-catalog.js"
import type { ConversationMessage } from "../../infra/providers/llm/conversation/conversation-message.js"
import type { AsyncEventStateReadSurface } from "../../infra/substrate/store/event-store-types.js"

interface DispatchInput { readonly [key: string]: unknown }

/** A module's production task dialect, validation, and completed-text observer. */
export interface ModuleAgentTasks {
  readonly toolId: string
  readonly handoffSchema: HandoffToolSchema
  /** The agent-facing reminder for a task whose agent finished but whose outcome needs follow-up before the chat
   *  can close, for the agent check `has` of the request that reads it. The person never sees it. Undefined lets the
   *  turn end. */
  completionReminder?(reader: AsyncEventStateReadSurface, sessionId: string, messages: readonly ConversationMessage[], conversationId?: string, has?: CapabilityCheck): Promise<string | undefined>
  /** The session-tier roster section that names the agent types a dispatcher may use. */
  roster(agents: ReadonlyMap<string, AgentDefinition>): string
  /** The dispatch tool exactly as the model sees it, with `execute` in place of
   *  a real dispatch. It needs no session, so a stateless caller can offer it. */
  tool(execute: RuntimeTool["execute"]): RuntimeTool
  /** The task of a dispatched agent whose agent check is `has` (ARCH-CONTEXT-033). */
  task(instructions: string, has: CapabilityCheck, maxTurns: number): string
  validate(input: DispatchInput, agents: ReadonlyMap<string, AgentDefinition>): { readonly ok: true; readonly agentType: string } | { readonly ok: false }
  observe(agentType: string): { readonly onEvent: (event: RuntimeEvent) => void; readonly finalAssistantText: () => string }
}

/** Resolve the selected task provider. Missing support grants no dispatch. */
export function agentTasksFromComposition(composition: FirstPartyModuleComposition): ModuleAgentTasks | undefined {
  const providers = composition.contributions.flatMap((contribution) => contribution.domain === "agentTasks" ? [contribution.value] : [])
  if (providers.length > 1) throw new Error("Multiple modules provide agent task execution")
  return providers[0]
}
