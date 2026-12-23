import type { SessionManager } from "../../src/orchestration/session/manager.js"
import type { WorkflowLaunchBinding } from "../../src/orchestration/session/control/children/child-session-publication.js"

/** Answers the launch binding of a workflow published under a chat. Every
 *  workflow has a chat parent: the manager refuses a publication whose parent
 *  is not the chat conversation the binding names. Without `parentSessionId`,
 *  the helper creates an inactive parent chat first. */
export async function workflowParentBinding(
  manager: Pick<SessionManager, "createChat" | "read">,
  input: {
    readonly workflowDefinitionId: string
    readonly description?: string
    readonly toolUseId?: string
    readonly parentSessionId?: string
  },
): Promise<WorkflowLaunchBinding> {
  const parentSessionId = input.parentSessionId ?? await manager.createChat({ name: "Parent chat", initialState: "inactive" })
  const parent = await manager.read(parentSessionId)
  if (parent?.kind !== "chat") throw new Error(`Workflow parent ${parentSessionId} is not a chat`)
  return {
    parentSessionId,
    conversationId: parent.conversationId,
    workflowDefinitionId: input.workflowDefinitionId,
    toolUseId: input.toolUseId ?? `workflow-${crypto.randomUUID()}`,
    ...(input.description !== undefined ? { description: input.description } : {}),
  }
}
