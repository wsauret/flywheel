import type { CliCommandContext, CliNounContribution, CliVerb } from "../../../module-contract/cli-contribution.js"
import { CLOUD_AGENTS_USAGE } from "./usage.js"

/** The code of a verb loads only when a person or an agent runs it. */
function verb(name: "status" | "setup" | "build" | "log" | "remove", syntax: string, description: string): CliVerb {
  return { syntax, description, run: async (args: readonly string[], context: CliCommandContext) => (await import("./verbs.js")).runCloudAgentsVerb(name, args, context) }
}

export const cloudAgentsNoun = {
  usage: CLOUD_AGENTS_USAGE,
  verbs: {
    status: verb("status", "status", "Show where agents run, the machine image, and the running machines."),
    setup: verb("setup", "setup [--account <number>]", "Show what a setup makes in your AWS account, or set it up."),
    build: verb("build", "build [--account <number>]", "Show what goes to AWS, or build the machine image."),
    log: verb("log", "log", "Show the end of the log of the last failed build."),
    remove: verb("remove", "remove [--account <number>]", "Show what a removal takes, or remove it from AWS."),
  },
} as const satisfies CliNounContribution
