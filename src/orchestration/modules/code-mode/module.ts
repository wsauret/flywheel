import type { ToolDeclaration } from "../../module-contract/module-seams.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { awaitWithAbortSignal } from "../../../infra/timing/abort.js"
import { foregroundHoldMs } from "../../agent-runtime/tools/kernel-tool-deps.js"
import { createScriptModelCall, modelCallWith } from "./model-call.js"
import { codeModeRuntime, codeToolFactory } from "./runtime.js"
import { codeModeService, createCodeModeService } from "./service.js"

/** How long a script that an earlier build saved waits for external servers that connect as the runtime starts. */
const READY_MS = 30_000

const code = {
  category: "opt-in",
  action: "shell_exec",
  cloneInheritance: "inherit",
  learningReviewExecutable: false,
  semanticBundle: null,
  personaBaseline: true,
  personaOrder: 11,
  registryOrder: 16,
  registrations: {
    code: {
      capabilities: [],
      create: ({ kernel, modules }) => {
        const runtime = modules.get(codeModeRuntime)
        if (!runtime) return { reason: "code mode is not wired" }
        const codeTools = kernel.moduleSnapshot.contributions.flatMap((contribution) => contribution.domain === "codeTools" ? [contribution] : [])
        // Each contribution's generation names its tool and namespace lists in
        // the composition, so the module ids with their generations name the
        // whole surface. One contribution with no generation leaves it unnamed.
        const parts = codeTools.map((contribution) => {
          const generation = contribution.value.generation?.({ kernel, modules })
          return generation === undefined ? undefined : `${contribution.module}:${generation}`
        })
        const revision = parts.every((part) => part !== undefined) ? parts.join(" ") : undefined
        const ready = async () => {
          const over = AbortSignal.timeout(READY_MS)
          await awaitWithAbortSignal(Promise.all(codeTools.map(({ value }) => value.started?.({ kernel, modules }))), over).catch((error: unknown) => { if (!over.aborted) throw error })
        }
        return { deferred: runtime.createTool(revision, foregroundHoldMs(kernel), kernel.treeCapabilities, ready) }
      },
    },
    "code.llm": {
      capabilities: [],
      scriptFunction: "llm",
      safeToRepeat: true,
      callSummary: ({ label }) => ({ label }),
      create: ({ kernel, modules }) => {
        const runtime = modules.get(codeModeRuntime)
        return runtime ? { tool: modelCallWith(runtime.callModel, kernel.treeCapabilities) } : { reason: "code mode is not wired" }
      },
    },
  },
} as const satisfies ToolDeclaration<never>

/** Scripts that orchestrate tools: the `code` tool over each request's file,
 *  shell, and code-only tools, and the `llm()` function of its scripts, run one invocation at a time on each Worker of
 *  a pool of reusable Workers behind the executor's four-invocation
 *  admission (ARCH-TOOLS-042, ARCH-TOOLS-009). */
export const codeModeModule = {
  id: "code-mode",
  dependencies: [],
  service: { handle: codeModeService, portable: true, create: () => createCodeModeService() },
  runtime: {
    handle: codeModeRuntime,
    create: (services) => {
      const service = services.modules.get(codeModeService)
      return service && { createTool: codeToolFactory(service), callModel: createScriptModelCall(services) }
    },
  },
  contributions: [
    { domain: "tools", id: "code", value: { kind: "tool", name: "code", declaration: code } },
    { domain: "promptSections", id: "code-catalog", value: { name: "Code mode services", description: "The external services that a script can call.", because: "It goes away with the Code mode switch in Tools & permissions." } },
    { domain: "settings", id: "code-mode", value: { control: "binary", topic: "Tools & permissions", heading: "Commands", headingRank: 3, shortcutRank: 190, label: "Code mode", description: "Let agents run several tools in one step." } },
  ],
} as const satisfies FirstPartyModule
