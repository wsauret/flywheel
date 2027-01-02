import { fileURLToPath } from "node:url"
import { triggersProtocol } from "../../../protocol/modules/triggers.js"
import { moduleProtocol } from "../../app-service/module-protocol-host.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { triggerRetention } from "./facts.js"
import { createTriggerProtocol } from "./protocol.js"
import { createTriggerService, triggerService } from "./service.js"
import { createTriggerTool, triggerRuntime } from "./tool.js"

export const triggersModule = {
  id: "triggers",
  dependencies: [],
  attended: true,
  service: { handle: triggerService, create: createTriggerService },
  runtime: {
    handle: triggerRuntime,
    create({ modules, purpose }) {
      const service = modules.get(triggerService)
      return purpose.kind === "interactive-chat" && service?.available ? service : undefined
    },
  },
  protocol: moduleProtocol({ contract: triggersProtocol, create: createTriggerProtocol }),
  facts: { prefixes: ["trigger."] },
  sessionRetention: triggerRetention,
  contributions: [
    { domain: "settings", id: "triggers", value: { control: "binary", topic: "Agents & workflows", heading: "Watches", shortcutRank: 146, label: "Watches", keywords: "chats", description: "Let sessions schedule work and watch pull requests." } },
    { domain: "definitions", id: "triggers", value: { kind: "bundle", root: fileURLToPath(new URL("definitions", import.meta.url)), requires: ["bash"] } },
    { domain: "tools", id: "trigger", value: { kind: "tool", name: "trigger", declaration: {
      category: "opt-in", action: "ui_meta", cloneInheritance: "reconstruct", learningReviewExecutable: false,
      semanticBundle: null, personaBaseline: false, registryOrder: 96,
      registrations: { trigger: {
        capabilities: ["triggers"],
        create: ({ kernel, modules }) => modules.get(triggerRuntime) ? {
          tool: createTriggerTool(kernel.treeCapabilities),
          refine: (planned) => ({ tool: createTriggerTool(kernel.treeCapabilities, planned.has("ask_user") ? kernel.askUser : undefined) }),
        } : { reason: "Watches require an interactive chat." },
      } },
    } } },
  ],
} as const satisfies FirstPartyModule
