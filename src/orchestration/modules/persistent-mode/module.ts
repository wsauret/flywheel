import { moduleRuntimeHandle } from "../../../infra/definitions/modules/module-runtime.js"
import { persistentProtocol } from "../../../protocol/modules/persistent-mode.js"
import type { ModuleRuntimeServices } from "../../agent-runtime/request/module-services/module-runtime-services.js"
import { moduleProtocol } from "../../app-service/module-protocol-host.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { persistentCommand } from "./command.js"
import { persistentGuidance, persistentReminder } from "./guidance.js"
import { createPersistentProtocol } from "./protocol.js"
import { createPersistentProjection, PersistentFactSchemas } from "./state.js"

interface PersistentRuntime {
  render(): Promise<string | undefined>
  readonly holds: boolean
}

const persistentRuntime = moduleRuntimeHandle<PersistentRuntime>("persistent-mode")

function createPersistentRuntime({ purpose, sessionId, projectionReader }: ModuleRuntimeServices): PersistentRuntime | undefined {
  const agent = purpose.kind === "subagent" || purpose.kind === "workflow-agent"
  if ((!agent && purpose.kind !== "interactive-chat") || !sessionId || !projectionReader) return undefined
  const projection = createPersistentProjection(projectionReader, sessionId)
  // Request preparation renders the prompt before reading the reminder. A choice
  // committed between those steps belongs to the next request, not this one.
  let holds = false
  return {
    async render() {
      const guidance = persistentGuidance(await projection.replay(), agent ? "agent" : "chat")
      holds = guidance !== undefined
      return guidance
    },
    get holds() { return holds },
  }
}

export const persistentModule = {
  id: "persistent-mode",
  dependencies: [],
  attended: true,
  runtime: { handle: persistentRuntime, create: createPersistentRuntime },
  protocol: moduleProtocol({ contract: persistentProtocol, create: createPersistentProtocol }),
  facts: { prefixes: ["persistent."], sessionSchemas: () => PersistentFactSchemas },
  contributions: [
    { domain: "commands", id: "persistent", value: persistentCommand },
    { domain: "settings", id: "persistent-mode", value: {
      control: "binary", topic: "Agents & workflows", heading: "How agents work", headingRank: 1, shortcutRank: 160, label: "Persistent mode",
      description: "Add /persistent, which sets how deeply agents check their work.",
    } },
    { domain: "promptSections", id: "persistent", value: { name: "Persistent mode", description: "How deeply the agent verifies its work.", because: "It goes away with the Persistent mode switch, or with /persistent off." } },
    { domain: "promptFragments", id: "persistent", value: {
      order: 3,
      render: ({ modules }) => modules.get(persistentRuntime)?.render(),
    } },
    { domain: "turnReminders", id: "persistent", value: {
      ...persistentReminder,
      holds: ({ modules }) => modules.get(persistentRuntime)?.holds === true,
    } },
  ],
} as const satisfies FirstPartyModule
