import { moduleRuntimeHandle } from "../../../infra/definitions/modules/module-runtime.js"
import type { ModuleRuntimeServices } from "../../agent-runtime/request/module-services/module-runtime-services.js"
import { DEFAULT_FOREGROUND_HOLD_MS } from "../../agent-runtime/tools/kernel-tool-deps.js"
import type { DeferredToolFactory } from "../../module-contract/module-seams.js"
import { createCatalogRenderer } from "./catalog.js"
import { describeCodeModeTools } from "./descriptors.js"
import { codeModeService } from "./service.js"
import { createCodeTool } from "./tool.js"

/** What one runner holds of Code Mode: the deferred `code` factory over the
 *  process service, with this runner's own catalog renderer. The factory takes
 *  the revision of the code-only tools and namespaces that the tree's capture
 *  contributes, so every agent of one tree advertises the same bytes
 *  (ARCH-CONTEXT-018), and how long this agent's scripts may hold their call. A
 *  process without the service has no runtime, so its runners plan no `code` tool. */
export interface CodeModeRuntime {
  readonly createTool: (revision: string | undefined, holdMs?: number) => DeferredToolFactory
}

export const codeModeRuntime = moduleRuntimeHandle<CodeModeRuntime>("code-mode")

export function createCodeModeRuntime(services: Pick<ModuleRuntimeServices, "modules">): CodeModeRuntime | undefined {
  const service = services.modules.get(codeModeService)
  if (!service) return undefined
  const renderCatalog = createCatalogRenderer()
  return {
    createTool: (revision, holdMs = DEFAULT_FOREGROUND_HOLD_MS) => (eligible, namespaces, denied, functions) => {
      const tools = describeCodeModeTools(eligible, revision, denied, functions)
      // Only the guest's revision includes the agent's grant. The provider catalog depends on the external generation.
      const catalog = renderCatalog({ descriptors: tools.descriptors, revision }, namespaces)
      return {
        tool: createCodeTool({ catalog, tools, service, holdMs }),
        omissions: tools.omissions.map(({ path, reason }) => ({ name: path, reason })),
      }
    },
  }
}
