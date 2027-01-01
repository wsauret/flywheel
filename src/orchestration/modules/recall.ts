import { createRecallTool } from "../agent-runtime/tools/sessions/recall.js"
import type { ToolDeclaration } from "../module-contract/module-seams.js"
import type { FirstPartyModule } from "../module-contract/module-catalog.js"

const recall = {
  category: "opt-in",
  action: "ui_meta",
  cloneInheritance: "reconstruct",
  learningReviewExecutable: false,
  semanticBundle: null,
  personaBaseline: false,
  registryOrder: 11,
  registrations: {
    recall: {
      capabilities: [],
      safeToRepeat: true,
      // Only a root chat holds a recall port (PI-AGENT-145). Every other agent and side call of its tree omits the
      // tool rather than advertising it refused, so their shared tool list stays free of it (ARCH-CONTEXT-049).
      create: ({ kernel }) => kernel.recall ? { tool: createRecallTool(kernel.recall) } : { reason: "no conversation history available" },
    },
  },
} as const satisfies ToolDeclaration

export const recallModule = {
  id: "recall",
  dependencies: [],
  contributions: [
    { domain: "tools", id: "recall", value: { kind: "tool", name: "recall", declaration: recall } },
    { domain: "settings", id: "recall", value: { control: "binary", topic: "Agents & workflows", heading: "Memory and skills", shortcutRank: 190, label: "Recall", description: "Let agents search this session and earlier ones." } },
  ],
} as const satisfies FirstPartyModule
