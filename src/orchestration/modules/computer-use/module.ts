import { moduleRuntimeHandle } from "../../../infra/definitions/modules/module-runtime.js"
import type { RuntimeTool } from "../../agent-runtime/tools/types.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import type { ToolDeclaration } from "../../module-contract/module-seams.js"
import { computerDefinition, computerRequirements, createComputerTool } from "./tool.js"

const computerRuntime = moduleRuntimeHandle<RuntimeTool>("computer-use")

const computer = {
  category: "opt-in",
  action: "shell_exec",
  cloneInheritance: "inherit",
  learningReviewExecutable: false,
  semanticBundle: null,
  personaBaseline: false,
  registryOrder: 25,
  shortForm: { trees: "always", summary: "Inspect and control open apps on the computer serving this project." },
  registrations: {
    computer: {
      capabilities: computerRequirements,
      create: ({ kernel, modules }) => {
        const tool = modules.get(computerRuntime)
        if (kernel.readOnly) return { unusable: { tool: computerDefinition, reason: "read-only agents cannot use the desktop" } }
        if (!tool) return { unusable: { tool: computerDefinition, reason: "this runner has no desktop launch authority or module policy" } }
        return { tool }
      },
    },
  },
} as const satisfies ToolDeclaration<"computer-use">

export const computerUseModule = {
  id: "computer-use",
  dependencies: [],
  headless: { order: 2 },
  runtime: { handle: computerRuntime, create: createComputerTool },
  contributions: [
    { domain: "tools", id: "computer", value: { kind: "tool", name: "computer", declaration: computer } },
    { domain: "settings", id: "computer-use", value: {
      control: "binary", topic: "Tools & permissions", heading: "Apps, images and MCP", shortcutRank: 190, label: "Computer use",
      description: "Let agents control apps across projects. App content and unmasked screenshots go to model providers and can stay in session history.",
    } },
  ],
} as const satisfies FirstPartyModule
