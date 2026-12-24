import { moduleRuntimeHandle } from "../../../infra/definitions/modules/module-runtime.js"
import type { ModuleRuntimeServices } from "../../agent-runtime/request/module-services/module-runtime-services.js"
import type { RuntimeTool } from "../../agent-runtime/tools/types.js"
import type { CodeNamespace } from "../../module-contract/module-seams.js"
import { createMcpNestedTool } from "./nested-tool.js"
import { mcpService } from "./service.js"

/** What one runner holds of MCP: the code-only tools the connected servers
 *  list now, built from the process service's ports, a namespace for each
 *  configured server whether it has connected or not, and the generation of both lists. A
 *  runner in a composition without the service has no runtime and so exposes
 *  no server tool. */
export interface McpRuntime {
  readonly nestedTools: () => readonly RuntimeTool[]
  readonly namespaces: () => readonly CodeNamespace[]
  readonly toolsGeneration: () => number
  /** Settles once each server connected or failed to. */
  readonly started: () => Promise<void>
}

export const mcpRuntime = moduleRuntimeHandle<McpRuntime>("mcp")

export function createMcpRuntime(services: Pick<ModuleRuntimeServices, "modules">): McpRuntime | undefined {
  const service = services.modules.get(mcpService)
  if (!service) return undefined
  const { ports } = service
  return {
    nestedTools: () => ports.tools().map((hit) => createMcpNestedTool(ports, hit)),
    namespaces: () => ports.namespaces(),
    toolsGeneration: () => ports.toolsGeneration(),
    started: async () => { await service.settleStartup() },
  }
}
