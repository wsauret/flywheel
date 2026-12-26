/** The entry of a cloud machine: the tool host, and the internal roles that its commands start. It runs as a script on a
 *  Bun runtime that is not named `bun`, because by that name Flywheel tells a source checkout from a build. */

import { EXECUTABLE_ROLES, internalExecutableRole, userArguments } from "../../../../infra/platform/executable-roles.js"

const PORT_OPTION = "--port="
/** Prepares an image from the folder at a path, instead of serving. */
const INSTALL_OPTION = "--install="
const DEFAULT_PORT = 7000

switch (internalExecutableRole(process.argv)) {
  case EXECUTABLE_ROLES.guardian: {
    const { runProcessGuardianMain } = await import("../../../../infra/supervision/guardian/process-guardian.js")
    await runProcessGuardianMain()
    break
  }
  case EXECUTABLE_ROLES.commandSupervisor: {
    const { runCommandSupervisorMain } = await import("../../../../infra/supervision/launch/owned-command-supervisor.js")
    await runCommandSupervisorMain(process.argv)
    break
  }
  case EXECUTABLE_ROLES.mutationGit: {
    const { runMutationGitMain } = await import("../../../agent-runtime/tools/bash/git/bash-git-main.js")
    await runMutationGitMain()
    break
  }
  case undefined: {
    const option = (name: string): string | undefined => userArguments(process.argv).find((argument) => argument.startsWith(name))?.slice(name.length)
    const { installProject, serveToolHost } = await import("./server.js")
    const folder = option(INSTALL_OPTION)
    if (folder === undefined) serveToolHost({ port: Number(option(PORT_OPTION) ?? DEFAULT_PORT) })
    else await installProject(folder)
    break
  }
  default: throw new Error("A cloud machine has no such role.")
}
