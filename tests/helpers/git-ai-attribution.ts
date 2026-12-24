import type { GitAiAttributionService } from "../../src/orchestration/agent-runtime/git-ai-attribution-service.js"
import type { ToolAttributionIdentity } from "../../src/orchestration/agent-runtime/tools/types.js"

/** The identity of one attributed request, whose service only records the operations that it is offered. */
export function recordingAttribution(): { readonly service: GitAiAttributionService; readonly identity: ToolAttributionIdentity; readonly offered: Array<Parameters<GitAiAttributionService["direct"]>[0]> } {
  const offered: Array<Parameters<GitAiAttributionService["direct"]>[0]> = []
  const service: GitAiAttributionService = {
    status: () => ({ kind: "available" }),
    subscribe: () => () => {},
    checkAvailability: async () => ({ kind: "available" }),
    direct: (operation) => { offered.push(operation) },
    readyForCommit: async () => {},
    dispose: async () => {},
  }
  return { service, identity: Object.freeze({ service, model: "model-1", conversationId: "conversation-1" }), offered }
}
