import { ownedCommandRunner } from "../infra/owned-command.js"
import { openProject } from "../infra/projects/project-records.js"
import { importComposing } from "./composition/module-registries.js"
import { readAppVersion } from "../infra/update/distribution/app-version.js"
import type { StartupDirectories } from "../infra/platform/files/directory-authorities.js"
import { errorDetail, errorMessage } from "../infra/diagnostics/error-message.js"
import type { LaunchState } from "../infra/update/distribution/launch-state.js"
import { Log } from "../infra/diagnostics/log.js"
import type { LauncherContext } from "../infra/process-supervisor.js"
import { createPersistentProcessManager, type PersistentProcessManager } from "../infra/supervision/persistent/persistent-process-manager.js"
import { startupTrace } from "../infra/diagnostics/startup-trace.js"
import type { createStartupTimeline } from "../infra/diagnostics/startup-timeline.js"
import { HEADLESS_USAGE, hasHeadlessFlag, headlessChatAttaches, headlessAuthProfile, headlessAuthSnapshot, headlessDeadlineSeconds, headlessDisabledTools, headlessEffort, headlessModel, headlessSystemPrompt, headlessTask, isHeadlessChat, needsHeadlessUsage } from "./headless-args.js"
import { createCliLauncher } from "./account-service/runtime-launch.js"
import type { CliLauncher, TerminalLaunch, TerminalRuntime } from "./account-service/runtime-launch.js"
import type { TerminalHandoff } from "./account-service/terminal-handoff.js"
import { madeNamedData } from "./startup/named-project-data.js"
import { openedDirectories, publishFailedHeadlessTerminal, type CliStartup } from "./startup/startup.js"
import type { SubcommandDispatch } from "./subcommands.js"
import type { HeadlessOutputObserver } from "../orchestration/app-service/headless/headless-output.js"
import type { HeadlessTaskResult } from "../orchestration/app-service/headless/run-headless-task.js"
import { shutdownSignals } from "../infra/process/shutdown-signals.js"
import { watchTerminalInput } from "../tui/terminal/terminal-input.js"

type MutationResult = number | undefined | { readonly kind: "task"; result: HeadlessTaskResult }

function isHeadlessResult(result: MutationResult): result is Exclude<MutationResult, number | undefined> {
  return typeof result === "object"
}
/** Composes one ordinary command from what the lightweight entry settled:
 *  the run's directories, its live build registration, and for the terminal
 *  run mode the account service that is already starting. */
export async function runCliCommand({ action, directories, subcommand, allowPersistentProcesses, output, withdrawLiveBuild, project, attach, attached, handoff, launchState, restoring, timeline, remote }: CliStartup): Promise<void> {
  let launcher: CliLauncher | undefined
  let persistentProcessManager: PersistentProcessManager | undefined
  let commandResult: MutationResult = undefined
  let failure: unknown
  try {
    const created = await createCliLauncher()
    launcher = created
    startupTrace("launcher created")
    // A terminal that follows the serving build releases what this image
    // owns before it is replaced: the processes its launcher started, then
    // the log, which the successor opens again.
    handoff?.release(() => created.dispose())
    handoff?.release(() => Log.closeGlobal())
    persistentProcessManager = createPersistentProcessManager()
    const terminal: TerminalLaunch | undefined = remote !== undefined ? { kind: "relay", remote } : project !== undefined && attach !== undefined && attached !== undefined ? { kind: "local", project, attach, attached, restore: restoring === true } : undefined
    commandResult = await runCommand(action.args, subcommand, directories, launcher, persistentProcessManager, allowPersistentProcesses, output, terminal, handoff, launchState, timeline)
  } catch (err) {
    failure = err
  } finally {
    try {
      withdrawLiveBuild()
      persistentProcessManager?.releaseAll()
      if (launcher) await launcher.dispose()
    } catch (err) {
      failure = failure === undefined ? err : new AggregateError([failure, err], "Headless command and disposal failed")
    }
  }

  if (failure !== undefined) {
    timeline?.finish("failed", failure)
    const message = errorMessage(failure)
    if (output) {
      await output.close()
      const published = isHeadlessResult(commandResult) ? commandResult : undefined
      if (published?.kind === "task") await output.publishTaskTerminal({ ...published.result, completed: false, error: message })
      else await publishFailedHeadlessTerminal(output, directories.projectRoot, "command_error")
    }
    throw new Error(message, { cause: failure })
  }

  if (isHeadlessResult(commandResult) && output) {
    await output.close()
    await output.publishTaskTerminal(commandResult.result)
  }
  // The launcher's disposal above still logs, so the log closes after it. A
  // failure leaves it open for the entry's fatal path, which records the cause.
  await Log.closeGlobal()
  if (commandResult === undefined) return
  process.exit(isHeadlessResult(commandResult) ? (commandResult.result.completed ? 0 : 1) : commandResult)
}

/** Every run mode of this CLI, inside the one launcher context. Returns the
 *  exit code for a mode that owns one, or undefined for a mode that ends by
 *  returning; the exit itself belongs to runCliCommand(), after the context closed. */
async function runCommand(args: readonly string[], subcommand: SubcommandDispatch | undefined, selected: StartupDirectories, launcher: CliLauncher, persistentProcessManager: PersistentProcessManager, allowPersistentProcesses: boolean, output?: HeadlessOutputObserver, terminal?: TerminalLaunch, handoff?: TerminalHandoff, launchState?: LaunchState, timeline?: ReturnType<typeof createStartupTimeline>): Promise<MutationResult> {
  if (subcommand) {
    await subcommand(args.slice(1), await readable(selected, launcher), launcher, { persistentProcessManager, allowPersistentProcesses })
    return undefined
  }

  if (needsHeadlessUsage(args)) {
    if (output) throw new Error(HEADLESS_USAGE.trimEnd())
    console.error(HEADLESS_USAGE)
    return 1
  }

  // The terminal run mode opened its project and its log in prepareCliStartup(), ahead of its runtime start.
  const directories = !hasHeadlessFlag(args) ? selected : selected.namesData ? await madeNamedData(await readable(selected, launcher)) : await openHeadlessProject(selected, launcher, headlessChatAttaches(args))
  if (!terminal) {
    await Log.init({
      stateDir: directories.stateDir,
      print: args.includes("--print-logs"),
    })
    startupTrace("log initialized")
  }
  // Must branch before startTUI() registers a global terminal raw-mode handler
  if (hasHeadlessFlag(args)) {
    const { composeFirstPartyModules } = await importComposing(() => import("../orchestration/module-contract/module-composition.js"))
    for (const warning of composeFirstPartyModules().warnings) Log.Default.warn(warning)

    // A headless command that hosts its runtime prepares it here. The
    // account service that a terminal or an attended ACP chat reaches
    // prepares its own config before it admits client work.
    if (!headlessChatAttaches(args)) {
      const { prepareProjectDefaults } = await import("./project-preparation.js")
      await prepareProjectDefaults(directories, { publishReferences: true })
    }
    const disabledTools = headlessDisabledTools(args)

    // Headless runs agent turns too: without parent-death detection, a closed
    // terminal or killed CI runner leaves a detached flywheel process spending
    // provider tokens. Exit promptly; the watchdog's SIGKILL clock backstops.
    const { installProcessWatchdog } = await import("../infra/supervision/process-watchdog.js")
    installProcessWatchdog(() => {
      Log.Default.error("parent process died; exiting headless run")
      void Log.closeGlobal().finally(() => process.exit(1))
    })
    return await runHeadless(args, directories, launcher, persistentProcessManager, allowPersistentProcesses, disabledTools, output)
  }

  if (!terminal || !handoff) throw new Error("the terminal run mode has no project runtime attach")
  return await runTUI(directories, launcher, terminal, handoff, launchState, timeline)
}

/** The directories for a run that opens no project, whose store no repository brought (`readableDirectories`). */
async function readable(directories: StartupDirectories, launcher: CliLauncher): Promise<StartupDirectories> {
  const { readableDirectories } = await import("../orchestration/app-service/place/tracked-store.js")
  return await readableDirectories(directories, ownedCommandRunner(launcher.scope))
}

/** Opens the project of a headless run before its log, so that the log is where
 *  the data is. A run that hosts its runtime settles that place itself, which
 *  can move the data first. For one that attaches, the account service does. */
async function openHeadlessProject(directories: StartupDirectories, launcher: CliLauncher, attaches: boolean): Promise<StartupDirectories> {
  const project = openProject(directories.userDataRoot, directories.projectRoot)
  if (attaches) return openedDirectories(directories, project)
  const { settleProjectPlace } = await importComposing(() => import("../orchestration/app-service/place/settle-project-place.js"))
  const { runningBuildProved } = await importComposing(() => import("../orchestration/update/build-fallback.js"))
  const settled = await settleProjectPlace(directories, project, {
    run: ownedCommandRunner(launcher.scope),
    buildProven: () => runningBuildProved(directories.userDataRoot),
  })
  const { earlierChatsUnowned } = await import("../orchestration/workspace-state/moved-store.js")
  const earlier = await earlierChatsUnowned(settled.stateDir)
  if (earlier !== undefined) {
    const { earlierChatsText } = await import("../protocol/client/projects/project-data-copy.js")
    process.stderr.write(`flywheel: ${earlierChatsText(earlier)}\n`)
  }
  return { ...settled, executionCwd: directories.executionCwd }
}

async function runHeadless(args: readonly string[], directories: StartupDirectories, launcher: LauncherContext, persistentProcessManager: PersistentProcessManager, allowPersistentProcesses: boolean, disabledTools: readonly string[], output?: HeadlessOutputObserver): Promise<MutationResult> {
  const write = (record: string) => new Promise<void>((resolve, reject) => {
    process.stdout.write(record, (error) => {
      if (error) reject(error)
      else resolve()
    })
  })
  const progressWriter = (line: string) => { process.stderr.write(`${line}\n`) }
  if (headlessChatAttaches(args)) {
    const { runAttachedAcpChat } = await importComposing(() => import("./account-service/attached-acp-chat.js"))
    return await runAttachedAcpChat({ directories, allowPersistentProcesses, authProfile: headlessAuthProfile(args), input: process.stdin, write, progressWriter })
  }
  if (isHeadlessChat(args)) {
    const { runHeadlessChat } = await importComposing(() => import("../orchestration/app-service/headless/run-headless-chat.js"))
    const { runtimeWorkerUrl } = await import("./account-service/runtime-launch.js")
    return await runHeadlessChat({
      headlessAuth: { profile: headlessAuthProfile(args), snapshotPath: headlessAuthSnapshot(args) },
      ...directories, launcher: launcher.scope,
      persistentProcesses: persistentProcessManager.client(), allowPersistentProcesses,
      workerUrl: runtimeWorkerUrl(), unattended: args.includes("--unattended"), disabledTools,
      input: process.stdin, write, progressWriter,
    })
  }
  const task = headlessTask(args)
  if (task) return await runHeadlessTaskMode(task, args, directories, launcher, persistentProcessManager, allowPersistentProcesses, disabledTools, output)
  console.error(HEADLESS_USAGE)
  return 1
}

async function runHeadlessTaskMode(task: string, args: readonly string[], directories: StartupDirectories, launcher: LauncherContext, persistentProcessManager: PersistentProcessManager, allowPersistentProcesses: boolean, disabledTools: readonly string[], output?: HeadlessOutputObserver): Promise<MutationResult> {
  const { runHeadlessTask } = await importComposing(() => import("../orchestration/app-service/headless/run-headless-task.js"))
  const result = await runHeadlessTask(task, {
    directories,
    launcher: launcher.scope,
    sourceArchiveSha256: process.env.FLYWHEEL_SOURCE_ARCHIVE_SHA256,
    deadlineSeconds: headlessDeadlineSeconds(args),
    authProfile: headlessAuthProfile(args),
    authSnapshot: headlessAuthSnapshot(args),
    disabledTools,
    systemPrompt: headlessSystemPrompt(args),
    model: headlessModel(args),
    effort: headlessEffort(args),
    printErrorsToStderr: !args.includes("--print-logs"),
    persistentProcesses: persistentProcessManager.client(),
    allowPersistentProcesses,
    connectEventBus: output ? (bus) => output.connect(bus) : undefined,
  })
  if (!output) {
    const { formatLegacyTaskOutput } = await import("../orchestration/app-service/headless/headless-output.js")
    process.stdout.write(formatLegacyTaskOutput(result))
  }
  return { kind: "task", result }
}

async function runTUI(directories: StartupDirectories, launcher: CliLauncher, terminal: TerminalLaunch, handoff: TerminalHandoff, launchState: LaunchState | undefined, timeline?: ReturnType<typeof createStartupTimeline>): Promise<number> {
  startupTrace("runTUI start")
  const endImports = timeline?.begin("client.imports")
  const { armProcessWatchdog, installProcessWatchdog } = await import("../infra/supervision/process-watchdog.js")
  const { startTUI } = await import("../tui/shell/launcher.js");
  startupTrace("tui launcher imported")
  const { exitTUI, registerPreExitCleanup, runPreExitCleanups } = await import("../tui/terminal/exit.js");
  const { RUNTIME_SHUTDOWN_HARD_EXIT_MS } = await import("../orchestration/app-service/runtime/runtime-shutdown.js")
  // Parent death without a signal (SIGKILLed shell, crashed terminal emulator)
  // attempts the same graceful path as SIGHUP; the watchdog Worker's hard-exit
  // clock is armed independently, so a wedged main thread still dies bounded.
  installProcessWatchdog(() => {
    Log.Default.error("parent process died; running graceful exit")
    exitTUI()
  }, RUNTIME_SHUTDOWN_HARD_EXIT_MS)

  const { userDataRoot, accountHome } = directories

  const appVersion = await readAppVersion()
  startupTrace("app version resolved")

  // Each reach imports only its own launcher: a local launch loads none of
  // the relay, and a relay launch none of the local attach.
  const launchers = terminal.kind === "relay"
    ? { kind: "relay" as const, remote: terminal.remote, module: await import("./remote-terminal.js") }
    : { kind: "local" as const, terminal, module: await import("./account-service/runtime-launch.js") }
  startupTrace("runtime launcher imported")
  endImports?.()
  const endClientCreate = timeline?.begin("client.client_create")
  const launchedRuntime: TerminalRuntime = launchers.kind === "relay"
    ? launchers.module.launchRelayRuntime(launchers.remote, directories, launcher, handoff)
    : await launchers.module.launchLocalRuntime(userDataRoot, launchers.terminal)
  endClientCreate?.()
  startupTrace("runtime client launched")
  // Every connection ends when exit begins, not once the renderer is gone.
  // A signal can end the account service in the same instant, and a client
  // still attached while the exit finishes recovers its lane by launching a
  // new service that outlives this process.
  registerPreExitCleanup(launchedRuntime.dispose)

  // Terminal-close and interrupt signals route through the same cleanup path as /exit.
  // exitTUI() arms the independent Worker watchdog before touching the renderer,
  // so a wedged main/runtime thread cannot turn graceful cleanup into an orphan.
  const signalHandler = () => { exitTUI() }
  for (const signal of shutdownSignals(process.platform)) process.on(signal, signalHandler)
  // A closed terminal fails the renderer's next read before its SIGHUP arrives.
  watchTerminalInput(process.stdin)

  // OpenTUI's render loop is async-fired from a timer: a throw inside
  // root.render() surfaces as an unhandled rejection that OpenTUI's own
  // handler buries in its hidden console overlay, and the dead loop leaves
  // _isRunning latched so every subsequent requestRender is swallowed (frozen
  // screen, live process). Persist these to the file log so render-path
  // failures are diagnosable.
  const crashLog = Log.create({ service: "process" })
  process.on("unhandledRejection", (reason) => {
    crashLog.error("unhandled rejection", { error: errorMessage(reason), errorDetail: errorDetail(reason) })
  })
  process.on("uncaughtException", (err) => {
    crashLog.error("uncaught exception", { error: errorMessage(err), errorDetail: errorDetail(err) })
  })

  let launchError: string | undefined
  const requestedSession = handoff.requestedSession && {
    ...handoff.requestedSession,
    failed(message: string) {
      launchError = message
      exitTUI()
    },
  }
  try {
    startupTrace("startTUI call")
    await startTUI({ mode: "dark", project: launchedRuntime.project, connect: launchedRuntime.connect, feed: launchedRuntime.feed, accountProjects: launchedRuntime.accountProjects, userDataRoot, accountHome, appVersion, launcher: launcher.scope, launchState, requestedSession, timeline });
  } finally {
    // Renderer teardown can resolve without passing through exitTUI(), such as
    // when its terminal disappears. Every path into runtime disposal gets the
    // same cleanup deadline and the same bounded hard-exit owner.
    armProcessWatchdog()
    await runPreExitCleanups();
  }
  timeline?.finish("incomplete")
  // exitTUI() restores terminal state; the explicit exit in runCliCommand() prevents
  // cleanup hooks from re-entering, and it happens after the launcher context
  // this run opened has closed.
  if (launchError !== undefined) {
    process.stderr.write(`flywheel: ${launchError}\n`)
    process.exitCode = 1
  }
  const exitCode = typeof process.exitCode === "number" ? process.exitCode : 0
  Log.Default.info("process exit after graceful shutdown", { exitCode })
  return exitCode
}
