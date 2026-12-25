import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import type { ModuleRuntimeServices } from "../../agent-runtime/request/module-services/module-runtime-services.js"
import { renderToolContract } from "../../agent-runtime/tools/dispatch/short-form.js"
import { refuseDisabledToolCall, type AdvertisedTool, type RuntimeTool } from "../../agent-runtime/tools/types.js"
import { changesApp, computerAction, computerDescription, computerInputSchema } from "./actions.js"
import type { createDesktop } from "./desktop.js"

export const computerRequirements = ["computer-use"] as const

const ALONE = "An action must be the only call of its message, so that you see its effect before you choose the next one."

export const computerDefinition: AdvertisedTool = {
  name: "computer",
  action: "shell_exec",
  description: computerDescription,
  inputSchema: computerInputSchema,
  isConcurrencySafe: false,
  // An interrupted action can already have changed the app. Record the call before touching the desktop. Only a
  // recorded message also knows how many calls it holds.
  deferUntilAssistantCommitted: true,
  directOnly: (input) => changesApp(input) ? ALONE : undefined,
}

/** One runner owns one desktop session. No action starts without fresh policy admission, even on a pinned request. */
export function createComputerTool({ runOwnedCommand, capabilityAccess }: Pick<ModuleRuntimeServices, "runOwnedCommand" | "capabilityAccess">): RuntimeTool | undefined {
  if (!runOwnedCommand || !capabilityAccess) return undefined
  let desktop: ReturnType<typeof createDesktop> | undefined
  return {
    ...computerDefinition,
    async execute(input, context) {
      let action: ReturnType<typeof computerAction>
      try {
        action = computerAction(input)
      } catch (error) {
        return { content: `${errorMessage(error)}\n\n${renderToolContract(computerDefinition)}`, outcome: "error" }
      }
      if (changesApp(input) && (context.messageCallCount?.() ?? 1) > 1) {
        return { content: `Nothing was sent. ${ALONE} Call it again alone.`, outcome: "error" }
      }
      try {
        const admission = await capabilityAccess.admit({ operation: "the computer tool", required: computerRequirements })
        if (!admission.ok) return { content: refuseDisabledToolCall("computer", admission.reason), outcome: "error" }
        desktop ??= (await import("./desktop.js")).createDesktop(runOwnedCommand)
        return await desktop.execute(action, context)
      } catch (error) {
        if (context.signal?.aborted) return { content: "Computer use was interrupted. Inspect the app before repeating the action.", outcome: "interrupted" }
        return { content: errorMessage(error), outcome: "error" }
      }
    },
  }
}
