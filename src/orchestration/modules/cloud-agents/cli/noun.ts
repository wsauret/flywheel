import type { CliCommandContext, CliNounContribution, CliVerb } from "../../../module-contract/cli-contribution.js"
import { CLOUD_AGENTS_USAGE } from "./usage.js"

/** The code of a verb loads only when a person or an agent runs it. */
function verb(name: "status" | "setup" | "build" | "log" | "remove", syntax: string, description: string): CliVerb {
  return { syntax, description, run: async (args: readonly string[], context: CliCommandContext) => {
    // The SSH caller can relay an SSO device code. Other logins need a shell on the machine.
    if (name === "setup" && args.length === 3 && args[0] === "--resolve-sign-in" && args[1] === "--profile" && args[2]) {
      const { ownedCommandRunner } = await import("../../../../infra/owned-command.js")
      const { createAwsCli } = await import("../aws/aws-cli.js")
      const cli = createAwsCli({ run: ownedCommandRunner(context.launcher.scope), loginShellPath: () => undefined })
      const { command, profile } = await cli.signInOf(args[2])
      if (command[1] === "sso") console.log(profile)
      else {
        console.error(`Sign in on the machine with aws login for profile ${profile}.`)
        process.exitCode = 1
      }
      return
    }
    await (await import("./verbs.js")).runCloudAgentsVerb(name, args, context)
  } }
}

export const cloudAgentsNoun = {
  usage: CLOUD_AGENTS_USAGE,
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
