import { moduleRuntimeHandle } from "../../../infra/definitions/modules/module-runtime.js"
import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js"
import { DEFAULT_FOREGROUND_HOLD_MS } from "../../agent-runtime/tools/kernel-tool-deps.js"
import type { RuntimeTool } from "../../agent-runtime/tools/types.js"
import type { DeferredToolFactory } from "../../module-contract/module-seams.js"
import { describeCodeModeTools } from "./descriptors.js"
import type { CodeModeService } from "./service.js"
import { createCodeTool } from "./tool.js"

/** What one runner holds of Code Mode. A process without the service has no
 *  runtime, so its runners plan no `code` tool. */
export interface CodeModeRuntime {
  /** The deferred `code` factory over the process service. It takes the
   *  revision of the code-only tools and namespaces that the tree's capture
   *  contributes, how long this agent's scripts may hold their call, the
   *  tree check that the tool's description reads, and what settles once the
   *  sources of those tools have started. */
  readonly createTool: (revision: string | undefined, holdMs?: number, has?: CapabilityCheck, ready?: () => Promise<void>) => DeferredToolFactory
  /** Runs one `llm()` call of this agent's scripts. */
  readonly callModel: RuntimeTool["execute"]
}

export const codeModeRuntime = moduleRuntimeHandle<CodeModeRuntime>("code-mode")

export function codeToolFactory(service: CodeModeService): CodeModeRuntime["createTool"] {
  return (revision, holdMs = DEFAULT_FOREGROUND_HOLD_MS, has = () => true, ready = async () => {}) => (eligible, namespaces, denied, functions) => {
    const tools = describeCodeModeTools(eligible, revision, denied, namespaces, functions)
    return {
      tool: createCodeTool({ tools, service, holdMs, has, ready }),
      omissions: tools.omissions.map(({ path, reason }) => ({ name: path, reason })),
    }
  }
}
