#!/usr/bin/env bun

import { importComposing } from "./composition/module-registries.js"
import { EXECUTABLE_ROLES, executableEntry, type ExecutableRole } from "../infra/platform/executable-roles.js"

const internalRoles = {
  [EXECUTABLE_ROLES.mutationGit]: async () => {
    const { runMutationGitMain } = await import("../orchestration/agent-runtime/tools/bash/git/bash-git-main.js")
    await runMutationGitMain()
  },
  [EXECUTABLE_ROLES.projectExecutor]: async () => {
    const { runProjectExecutorMain } = await importComposing(() => import("../orchestration/app-service/executor/execution/project-executor-main.js"))
    await runProjectExecutorMain()
  },
  [EXECUTABLE_ROLES.guardian]: async () => {
    const { runProcessGuardianMain } = await import("../infra/supervision/guardian/process-guardian.js")
    await runProcessGuardianMain()
  },
  [EXECUTABLE_ROLES.commandSupervisor]: async () => {
    const { runCommandSupervisorMain } = await import("../infra/supervision/launch/owned-command-supervisor.js")
    await runCommandSupervisorMain(process.argv)
  },
  [EXECUTABLE_ROLES.binaryInstall]: async () => {
    const { runBinaryInstall } = await importComposing(() => import("./binary-install.js"))
    process.exit(await runBinaryInstall())
  },
  [EXECUTABLE_ROLES.antigravityGate]: async () => {
    const { runGateHookMain } = await import("../infra/providers/antigravity-gate-hook.js")
    await runGateHookMain(process.argv)
  },
} satisfies { [Role in ExecutableRole]: () => Promise<void> }

/** Selects this executable's role before loading application composition.
 * Source launchers call this entry on their own thread; packaged builds enter
 * it directly. Internal roles bypass user command parsing, and so does the
 * browser handoff helper, which its environment selects. Every import but
 * the role table is dynamic: a static import here loads into each guardian
 * and executor process, which then idles with modules it never runs. */
export async function runFlywheelCli(): Promise<void> {
  try {
    const entry = executableEntry(process.argv, process.env)
    if (entry === "browser-handoff") {
      const { writeBrowserHandoff } = await import("../infra/platform/browser-handoff.js")
      process.exit(writeBrowserHandoff(process.argv, process.env))
    }
    if (entry !== undefined) return await internalRoles[entry]()
    // Read first: the service and the terminal both name the build they run
    // by this one read of the build directory they started from.
    const { processRunningBuild } = await import("../infra/update/distribution/running-build.js")
    processRunningBuild()
    const [{ startupTrace }, { rootCliAction }, { holdHandoffScreen }] = await Promise.all([import("../infra/diagnostics/startup-trace.js"), import("./root-args.js"), import("../tui/terminal/handoff-screen.js")])
    holdHandoffScreen(process.env)
    startupTrace("cli main")
    const action = await rootCliAction(process.argv.slice(2))
    if (action.kind === "help") {
      const [{ rootUsage }, { environmentAccountHome }, { FLYWHEEL_DIR_NAME }, { join }] = await Promise.all([import("./root-help.js"), import("../infra/platform/files/directory-authorities.js"), import("../infra/platform/files/project-state-directory.js"), import("node:path")])
      process.stdout.write(`${await rootUsage({ userDataRoot: join(environmentAccountHome(process.env), FLYWHEEL_DIR_NAME) })}\n`)
      return
    }
    if (action.kind === "version") {
      const [{ buildIdentityBeside, versionLine }, { readAppVersion }] = await Promise.all([import("../infra/update/build-identity.js"), import("../infra/update/distribution/app-version.js")])
      process.stdout.write(`${versionLine(await readAppVersion(), buildIdentityBeside(process.execPath)?.buildId)}\n`)
      return
    }
    // The startup module is light and settles the terminal's service launch
    // before command composition, the heavy import, starts loading.
    const { prepareCliStartup } = await import("./startup/startup.js")
    const startup = await prepareCliStartup(action)
    if (!startup) return
    const endComposition = startup.timeline?.begin("client.composition")
    let runCliCommand: typeof import("./main.js").runCliCommand
    try {
      ;({ runCliCommand } = await import("./main.js"))
      endComposition?.()
    } catch (error) {
      endComposition?.("failed")
      startup.timeline?.finish("failed", error)
      throw error
    }
    startupTrace("cli main module imported")
    await runCliCommand(startup)
  } catch (err) {
    // Logging may already point to a file, so the fatal exit also names the
    // failure on stderr, where a failed start stays visible on the terminal.
    const { exitFatally } = await import("./startup/fatal-exit.js")
    await exitFatally(err, "thrown")
  }
}

if (import.meta.main) await runFlywheelCli()
