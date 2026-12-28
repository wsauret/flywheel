import type { CliCommandContext, CliNounContribution, CliVerb } from "../../../module-contract/cli-contribution.js"
import { CLOUD_AGENTS_USAGE } from "./usage.js"

/** The code of a verb loads only when a person or an agent runs it. */
function verb(name: "status" | "setup" | "build" | "log" | "remove", syntax: string, description: string): CliVerb {
  return { syntax, description, run: async (args: readonly string[], context: CliCommandContext) => {
    await (await import("./verbs.js")).runCloudAgentsVerb(name, args, context)
  } }
}

export const cloudAgentsNoun = {
  usage: CLOUD_AGENTS_USAGE,
  async machineEnrollment(host, project, run) {
    const { enrollMachine } = await import("./machine-enrollment.js")
    await enrollMachine(host, project, { run, loginShellPath: () => undefined })
  },
  async machineEstimate(region) {
    const { machineHourPrice } = await import("../account/machine-price.js")
    const price = await machineHourPrice(region, fetch, new AbortController().signal)
    if (price === undefined) throw new Error(`Cloud agents are not available in ${region}. Choose another AWS region.`)
    return `Cloud agents in ${region}: about $${price.toFixed(2)}/hour per running worker at AWS list prices. Extra capacity costs more.`
  },
  verbs: {
    status: {
      ...verb("status", "status [--check-idle]", "Show where agents run, the machine image, and the running machines."),
      runsWhileOff: args => args.length === 1 && args[0] === "--check-idle",
    },
    setup: verb("setup", "setup [--account <number>] [--ensure-image]", "Show what a setup makes in your AWS account, or set it up."),
    build: verb("build", "build [--account <number>]", "Show what goes to AWS, or build the machine image."),
    log: verb("log", "log", "Show the end of the log of the last failed build."),
    remove: verb("remove", "remove [--account <number>]", "Remove Cloud agents resources only. Remote machines and their disks stay."),
  },
} as const satisfies CliNounContribution
