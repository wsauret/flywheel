import type { CommandOutcome } from "../../../../protocol/commands/command-catalog-protocol-types.js"
import { CLOUD_AGENTS_COMMAND, CLOUD_AGENTS_SETUP_ARGUMENT } from "../../../../protocol/modules/cloud-agents.js"
import { runtimeCommand } from "../../../app-service/runtime-executable.js"
import { isWindows, quoteBashSingle, quotePowerShell, type RuntimePlatform } from "../../../agent-runtime/tools/bash/bash-script.js"
import type { CommandHost, CommandSession } from "../../../app-service/definitions/commands/command-host.js"
import { createRuntimeConfigOwner } from "../../../config/runtime-config-owner.js"
import { cloudAgentsProjects } from "../config.js"

const SKILL = "cloud-agents-setup"

/** The command line that runs `words` in an agent's shell. PowerShell reads a quoted first word as text unless the call
 *  operator comes before it. */
const agentCommandLine = (words: readonly string[], platform: RuntimePlatform): string =>
  isWindows(platform) ? `& ${words.map(quotePowerShell).join(" ")}` : words.map(quoteBashSingle).join(" ")

/** Starts the setup method as the next turn of the chat in front (PI-CLOUD-002). An agent's shell finds the installed
 *  Flywheel under its usual name, which is another service than the one of a source run, so the turn names the command
 *  that reaches the service this chat runs on. */
export async function startSetupAgent(
  { session, directories }: Pick<CommandHost, "directories"> & { readonly session: Pick<CommandSession, "startMethod"> | undefined },
  platform: RuntimePlatform = process.platform,
): Promise<CommandOutcome> {
  if (!session) return { kind: "unavailable", message: "The setup agent works in a session. Open one, then start it again." }
  const config = await createRuntimeConfigOwner({ userDataRoot: directories.userDataRoot, watch: false })
  const project = cloudAgentsProjects(config).get(directories.projectRoot)
  await config.dispose()
  if (project === undefined) return { kind: "warning", message: "Set up the AWS account first: open Cloud agents." }
  const flywheel = agentCommandLine([...runtimeCommand(directories), "--project-root", directories.projectRoot], platform)
  return await session.startMethod({
    skill: SKILL,
    label: `/${CLOUD_AGENTS_COMMAND} ${CLOUD_AGENTS_SETUP_ARGUMENT}`,
    context: `FLYWHEEL is \`${flywheel}\`.\nACCOUNT is \`${project.account}\`.`,
  })
}
