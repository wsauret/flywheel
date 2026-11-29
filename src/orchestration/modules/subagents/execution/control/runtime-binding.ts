import { moduleRuntimeHandle } from "../../../../../infra/definitions/modules/module-runtime.js"
import type { ServingModel } from "../../../../agent-runtime/tools/kernel-tool-deps.js"
import type { DefinitionAvailabilitySnapshot } from "../../../../config/policy/definition-availability.js"
import type { SubagentDispatchDeps } from "../dispatch/dispatch-deps.js"
import type { SubagentResult } from "../dispatch/control-actions.js"
import type { SubagentResumeOptions } from "./continuation-service.js"

type ChildServingAdmission = Pick<SubagentDispatchDeps,
  "createRunner" | "modelInfos" | "modelsClient" |
  "usageProfile" | "authProfileId" | "captureRuntimeConfig" | "captureProviderConnection" | "awaitModelAccessSettled" | "resolveRoles" | "moduleSelection">

/** The dispatch and completion ports of one attached conversation. */
export interface SubagentsRuntime {
  readonly conversationId: string
  /** The dispatch dependencies of one request: the model it serves and the
   *  definition availability of its live selection. */
  readonly toolDeps: (serving: ServingModel, definitionAvailability: DefinitionAvailabilitySnapshot) => SubagentDispatchDeps
  resume(childSessionId: string, admission: ChildServingAdmission, options?: SubagentResumeOptions): Promise<SubagentResult>
}

export const subagentsRuntime = moduleRuntimeHandle<SubagentsRuntime>("subagents")
