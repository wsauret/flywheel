import type { CliCommandContext, CliNounContribution, CliVerb } from "../../../module-contract/cli-contribution.js"
import { REMOTE_USAGE } from "./usage.js"

type RemoteCli = typeof import("./index.js")

/** Load command implementations only after the module noun is admitted. */
function remoteVerb(syntax: string, description: string, run: (cli: RemoteCli, args: readonly string[], context: CliCommandContext) => Promise<void>): CliVerb {
  return { syntax, description, run: async (args, context) => run(await import("./index.js"), args, context) }
}

export const remoteNoun = {
  usage: REMOTE_USAGE,
  verbs: {
    pair: remoteVerb("pair [--relay <url>]", "Show a code that pairs a phone or a browser with this machine.", (cli, args, context) => cli.runPair(args, context)),
    devices: remoteVerb("devices [revoke <id>]", "List paired devices, or revoke one.", (cli, args, context) => cli.runDevices(args, context)),
    projects: remoteVerb("projects [forget <root>]", "List projects a paired device can open, or forget one.", (cli, args, context) => cli.runProjects(args, context)),
    status: remoteVerb("status", "Show relay, paired device, and process initiation status.", (cli, _args, { directories, launcher }) => cli.runStatus(directories, launcher)),
    // This terminal is the device here, which this machine's own remote
    // access setting does not govern.
    machines: {
      syntax: "machines [add <link>|forget <machine>]",
      description: "List, pair with, or forget the machines this terminal opens projects on.",
      forms: [{
        // The root help keeps every row within 80 columns, so the flags are in the description.
        syntax: "machines setup [options] [ssh <ssh arguments>]",
        description: "Set up another machine over SSH or --aws --region <region>: clone your local environment (--clone <project>) or start fresh (--fresh, --repository <repo>). --copy-env sends private files, --profile <profile> sends a profile, and --no-open leaves the project closed.",
      }, {
        syntax: "machines status|start|stop|remove --aws --region <region>",
        description: "Manage the AWS machine. Removal keeps the disk unless you specify --delete-disk.",
      }],
      runsWhileOff: true,
      // Setup has its own help, and a help flag after its `ssh` word is SSH's.
      answersHelp: true,
      run: async (args, context) => (await import("./machine-setup-command.js")).runMachinesCommand(args, context),
    },
    // Run on the machine that holds the profile, which is the device here.
    profile: {
      syntax: "profile send <profile> [--to <machine>] [--project <n|name>]",
      description: "Send an auth profile to a paired machine and make it the default profile there.",
      runsWhileOff: true,
      run: async (args, context) => (await import("./profile-send.js")).runProfileSendCommand(args, context),
    },
  },
} as const satisfies CliNounContribution
