import type { CapabilityCheck } from "../../src/infra/definitions/capability-text.js"
import type { ComposeAttemptBrief } from "../../src/workflows/vm/host/attempt-runner.js"
import type { ContextFilesLocation } from "../../src/workflows/context-bundle/context-files.js"

/** A brief that composes the same user prompt and task for every check of the agent's run. */
export function attemptBrief(userPrompt: string, task = ""): ComposeAttemptBrief {
  return async () => ({ userPrompt, task })
}

/** The check of an agent that can call every tool and load every definition. */
export const EVERY_CAPABILITY: CapabilityCheck = () => true

/** A capability planner for a worker under test: every agent can call every tool. */
export const planEveryCapability = async (): Promise<CapabilityCheck> => EVERY_CAPABILITY

/** Where the files of a brief would go when no worker writes them: composing
 *  a brief writes nothing, and its base does not exist. */
export const UNWRITTEN_SCRATCH: ContextFilesLocation = { baseDir: "/scratch-unwritten", relativeDir: "scratch/context/attempt" }
