import { createAskUserTool, type AskUserToolDeps } from "../agent-runtime/tools/sessions/ask-user.js"
import type { ToolDeclaration } from "../module-contract/module-seams.js"
import type { FirstPartyModule } from "../module-contract/module-catalog.js"

const askUser = {
  category: "opt-in",
  action: "ask_user",
  cloneInheritance: "reconstruct",
  learningReviewExecutable: false,
  semanticBundle: null,
  personaBaseline: false,
  registryOrder: 14,
  registrations: {
    ask_user: {
      capabilities: ["ask-user"],
      create: ({ kernel, modules }) => {
        const controller = kernel.askUser
        // Only a root chat holds a controller (PI-AGENT-024). Every other agent and side call of its tree omits the
        // tool rather than advertising it refused, so their shared tool list stays free of it (ARCH-CONTEXT-049).
        if (!controller) return { reason: "no ask-user controller available" }
        return {
          tool: createAskUserTool(controller, {}),
          // The decisions ask_user advertises belong to the tools that carry them,
          // so they are settled against the planned set, never the wired one.
          refine: (planned) => {
            const bindings: AskUserToolDeps = {}
            for (const contribution of kernel.moduleSnapshot.contributions) {
              if (contribution.domain !== "questionDecisions" || !planned.has(contribution.value.tool)) continue
              const decisions = contribution.value.create({ kernel, modules })
              for (const key of Object.keys(decisions)) {
                if (Object.hasOwn(bindings, key)) throw new Error(`Multiple modules provide the ${key} question decision`)
              }
              Object.assign(bindings, decisions)
            }
            return { tool: createAskUserTool(controller, bindings) }
          },
        }
      },
    },
  },
} as const satisfies ToolDeclaration

export const askUserModule = {
  id: "ask-user",
  dependencies: [],
  attended: true,
  contributions: [
    { domain: "tools", id: "ask_user", value: { kind: "tool", name: "ask_user", declaration: askUser } },
    { domain: "settings", id: "ask-user", value: { control: "binary", topic: "Agents & workflows", heading: "How agents work", shortcutRank: 190, label: "Ask user", description: "Let agents ask you questions with choices." } },
  ],
} as const satisfies FirstPartyModule
