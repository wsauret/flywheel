import { moduleServiceHandle } from "../../../../../infra/definitions/modules/module-service.js"
import { errorMessage } from "../../../../../infra/diagnostics/error-message.js"
import type { ModuleProcessServices } from "../../../../app-service/executor/execution/module-service-host.js"
import { readSubagentRuns } from "../../history/subagent-run-projection.js"
import type { SubagentResult } from "../dispatch/control-actions.js"
import { parentHost } from "../../../../chat/children/parent-host.js"
import { subagentsRuntime } from "./runtime-binding.js"
import type { TurnBudget } from "../../../../../infra/definitions/turn-budget.js"
import { waitWithin, type ResumeWindow } from "../../../../session/control/resume-deadline.js"
import { subagentFinalRefusal } from "../../../../session/control/child-session-run-evidence.js"

/** The Resume's own `max_llm_calls`, when it sets one, and its deadline
 *  window (PI-AGENT-140). */
export interface SubagentResumeOptions {
  readonly turnBudget?: TurnBudget
  readonly window?: ResumeWindow
}

export interface SubagentContinuationService {
  resume(childSessionId: string, options?: SubagentResumeOptions): Promise<SubagentResult>
  /** The process-service contract requires disposal; this resolver holds no resources. */
  dispose(): void
}

export const subagentContinuationService = moduleServiceHandle<SubagentContinuationService>("subagents")

type ContinuationServices = Pick<ModuleProcessServices, "executionEnvironment" | "sessionManager" | "sessionStore" | "eventStore" | "projectionReader" | "directories" | "enabled">

/** Reattaches a child to its parent's live host without starting a parent turn.
 *  It is the one admission of every Resume of a subagent, a person's or its
 *  parent agent's, and of a message that continues one: a final child
 *  refuses before any host or sign-in is touched (PI-AGENT-072). */
export function createSubagentContinuationService(services: ContinuationServices): SubagentContinuationService {
  return {
    dispose() {},
    async resume(childSessionId, options = {}) {
      const { window } = options
      if (!services.enabled()) return { outcome: "error", content: "Subagent execution is unavailable" }
      try {
        const child = await waitWithin(window, "the child's saved state", services.sessionManager.read(childSessionId))
        if (child?.kind !== "subagent") return { outcome: "error", content: "Subagent session was not found" }
        const run = (await waitWithin(window, "the child's saved state", readSubagentRuns(services.projectionReader, childSessionId))).at(-1)
        const final = subagentFinalRefusal(run?.status)
        if (final !== undefined) return { outcome: "error", content: final }
        if (!run?.parentSessionId || !run.parentConversationId) return { outcome: "error", content: "Subagent recorded execution context is incomplete" }
        const host = await waitWithin(window, "the child's parent host", parentHost({
          manager: services.sessionManager, sessionStore: services.sessionStore, eventReader: services.eventStore,
          openChatRunner: (id) => services.executionEnvironment().openChatRunner(id),
        }, run.parentSessionId, run.parentConversationId))
        const runtime = (host ? await waitWithin(window, "the child's parent host", host.modules()) : undefined)?.get(subagentsRuntime)
        if (!runtime || runtime.conversationId !== run.parentConversationId) return {
          outcome: "error", content: `Resume parent '${run.parentSessionId}' first: the child's parent host is not running.`,
        }
        const environment = services.executionEnvironment()
        const initial = (await waitWithin(window, "the child's model sign-in", environment.authAdmission.admit(childSessionId))).workflowDeps
        const { bindWorkflowDepsToSession } = await import("../../../../agent-runtime/runner/workflow-deps.js")
        const deps = bindWorkflowDepsToSession(initial, {
          capture: async () => (await environment.authAdmission.admit(childSessionId)).workflowDeps,
          current: () => environment.authAdmission.current(childSessionId).workflowDeps,
        })
        const { createSessionRoleResolver } = await import("../../../../agent-runtime/request/roles/session-roles.js")
        const resolveRoles = createSessionRoleResolver({ reader: services.projectionReader, projectRoot: services.directories.projectRoot, sessionId: childSessionId, userDataRoot: deps.userDataRoot, capture: deps.captureProviderConnection })
        return runtime.resume(childSessionId, {
          createRunner: deps.createAgent,
          modelInfos: deps.modelInfos, modelsClient: deps.modelsClient,
          usageProfile: deps.usageProfile, authProfileId: deps.activeProfileId ?? "default",
          captureRuntimeConfig: deps.captureRuntimeConfig,
          captureProviderConnection: deps.captureProviderConnection,
          awaitModelAccessSettled: deps.awaitModelAccessSettled,
          resolveRoles,
          moduleSelection: deps.moduleSelection,
        }, options)
      } catch (error) {
        return { outcome: "error", content: `Subagent resume was not admitted: ${errorMessage(error)}` }
      }
    },
  }
}
