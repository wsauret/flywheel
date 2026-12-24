import type { ProviderRequestAuditHandle, ProviderRequestAuditWriter } from "../llm/provider-request-audit.js"
import type { RunnableAgentOptions } from "../types.js"
import type { RequestToolSurfaceOwner } from "../request/request-tool-surface.js"
import type { ToolAttributionIdentity } from "../tools/types.js"

export interface RequestAttributionRegistry {
  register(input: Parameters<ProviderRequestAuditWriter["recordRequest"]>[0], handle: ProviderRequestAuditHandle): void
  resolve(requestId: string): ToolAttributionIdentity | undefined
  retire(requestId: string): void
}

export function createRequestAttribution(options: RunnableAgentOptions, conversationId: string | undefined, surface: RequestToolSurfaceOwner): RequestAttributionRegistry | undefined {
  const service = options.runtimeSurfaces.gitAiAttribution
  if (!service || !conversationId) return undefined
  const requests = new Map<string, ToolAttributionIdentity>()
  return {
    register(input, handle): void {
      if (!surface.current().runtimeConfig.gitAiAttribution) return
      requests.set(handle.requestId, Object.freeze({ service, model: input.attribution.model, conversationId }))
    },
    resolve: (requestId) => requests.get(requestId),
    retire: (requestId) => { requests.delete(requestId) },
  }
}

export function composeAttributionAudit(audit: ProviderRequestAuditWriter, registry: RequestAttributionRegistry | undefined): ProviderRequestAuditWriter {
  if (!registry) return audit
  return {
    ...audit,
    async recordRequest(input) {
      const handle = await audit.recordRequest(input)
      registry.register(input, handle)
      return handle
    },
    async recordResponse(handle, input) {
      try { await audit.recordResponse(handle, input) }
      finally { registry.retire(handle.requestId) }
    },
  }
}
