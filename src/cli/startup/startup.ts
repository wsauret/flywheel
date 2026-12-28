import { importComposing } from "../composition/module-registries.js"
import { existsSync, mkdirSync } from "node:fs"
import { isatty } from "node:tty"

import { AccountHomeRefusal, type SelectedProject } from "../../infra/projects/startup-selection.js"
import { accountProjectDirectories, type AccountDirectories, type StartupDirectories } from "../../infra/platform/files/directory-authorities.js"
import { projectDirectories } from "../../infra/projects/project-place.js"
import { openProject, type ProjectLookup, type RecordedProject } from "../../infra/projects/project-records.js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import type { LaunchFront, LaunchState } from "../../infra/update/distribution/launch-state.js"
import type { LogHome } from "../../infra/diagnostics/debug-log.js"
import { Log } from "../../infra/diagnostics/log.js"
import { accountEventStoreDbFile, accountServeErrorLogPath, remoteProjectStateRoot, terminalDeviceStoreFile } from "../../infra/platform/files/paths.js"
import type { OpenLogSink } from "../../infra/diagnostics/log-file.js"
import { startLogWriter } from "../../infra/process/workers/log-writer.js"
import { startupTrace } from "../../infra/diagnostics/startup-trace.js"
import { createStartupTimeline } from "../../infra/diagnostics/startup-timeline.js"
import { registerLiveBuild } from "../../infra/update/live-builds.js"
import { serveLaneFor, type ServeLane } from "../../infra/platform/cli-subprocess.js"
import type { HeadlessFailure, HeadlessOutputObserver } from "../../orchestration/app-service/headless/headless-output.js"
import { REMOTE_HANDOFF_ENV, type RemoteAttach, type TerminalRemoteChoice, type TerminalRemoteRequest } from "../../orchestration/module-contract/terminal-remote.js"
import { RUNTIME_PROTOCOL_VERSION } from "../../protocol/runtime-liveness.js"
import { hasHeadlessFlag, isHeadlessChat, needsHeadlessUsage } from "../headless-args.js"
import { installAccountCrashPolicy } from "./fatal-exit.js"
import { leaveHandoffScreen } from "../../tui/terminal/handoff-screen.js"
import { chooseStartupDirectory, PromptCancelled, promptCancelledExitCode, promptFromReadline } from "../readline-prompt.js"
import type { RootCliAction } from "../root-args.js"
import type { AccountRuntimeAttach, AccountRuntimeAttachOptions } from "../account-service/runtime-attach.js"
import type { RuntimeIdentity } from "../account-service/runtime-identity-record.js"
import { keepServiceErrorLogBounded } from "../account-service/service-error-log.js"
import { ProjectDataRefusal } from "./named-project-data.js"
import { selectRunProject, shouldSelectStartupInteractively, type AnotherMachine } from "./startup-directories.js"
import { subcommandDispatch, type SubcommandDispatch } from "../subcommands.js"
import { createTerminalHandoff, LAUNCH_STATE_ENV, type TerminalHandoff, type TerminalHandoffSeams, type TerminalSuccessor } from "../account-service/terminal-handoff.js"

type RunCliAction = Extract<RootCliAction, { kind: "run" }>

/** Everything the entry settles before it loads command composition. */
export interface CliStartup {
  readonly action: RunCliAction
  readonly directories: StartupDirectories
  readonly subcommand: SubcommandDispatch | undefined
  readonly allowPersistentProcesses: boolean
  /** The jsonl observer of a headless run; one instance for the whole run. */
  readonly output: HeadlessOutputObserver | undefined
  readonly withdrawLiveBuild: () => void
  /** The project that this run's terminal opens first; present with `attach`. */
  readonly project: RecordedProject | undefined
  /** Present exactly when this run owns the terminal; its service is already starting. */
  readonly attach: AccountRuntimeAttach | undefined
  /** The first attach of `attach`, which resolves with the identity record
   *  of the service it reached; present with `attach`. */
  readonly attached: Promise<RuntimeIdentity | undefined> | undefined
  /** How the terminal follows a protocol change; present with `attach`. */
  readonly handoff: TerminalHandoff | undefined
  /** The place a predecessor terminal handed this one, for the shell to restore. */
  /** A predecessor asked for this attach, even when its saved place cannot be read. */
  readonly restoring?: boolean
  readonly launchState: LaunchState | undefined
  /** Present exactly when this run's terminal opens a project on a remote
   *  machine through the relay (PI-REMOTE-016). It then has no `attach`:
   *  nothing on this machine is found, started, or followed, and
   *  `directories.projectRoot` is the directory of the terminal's own state
   *  for that project. */
  readonly remote?: RemoteAttach
  readonly timeline?: ReturnType<typeof createStartupTimeline>
}

/** The process boundaries the startup sequence crosses, so a test can prove
 *  the order without selecting real directories, writing a log, or launching
 *  a service. */
export interface StartupBoundaries {
  /** The process environment, which carries a predecessor terminal's place. */
  readonly env: { [name: string]: string | undefined }
  readonly selectProject: (action: RunCliAction) => Promise<SelectedProject | AnotherMachine>
  /** Asks for a project on a paired machine through the module that owns
   *  remote access. */
  readonly chooseRemote: (request: Omit<TerminalRemoteRequest, "prompt" | "print">) => Promise<TerminalRemoteChoice>
  /** Installs one release for the account, and answers the program a
   *  terminal becomes to run it, or why it cannot. */
  readonly installRelease: (account: AccountDirectories, version: string) => Promise<TerminalSuccessor | string>
  readonly registerLiveBuild: (userDataRoot: string) => () => void
  readonly initLog: (options: LogHome & { readonly print: boolean; readonly openSink?: OpenLogSink }) => Promise<void>
  /** Contains a floating abort on the account service's thread, and sends
   *  every other uncaught failure through the entry's fatal path. */
  readonly installCrashPolicy: () => void
  /** Which project the folder that the terminal opens is, with its entry.
   *  Takes the records that the selection read. */
  readonly openProject: (userDataRoot: string, projectRoot: string, projects: ProjectLookup) => RecordedProject
  readonly createAttach: (options: AccountRuntimeAttachOptions) => Promise<AccountRuntimeAttach>
  /** Keeps the file that launchd appends this start's standard error to
   *  within its bound, before the start can write to it. */
  readonly boundServiceErrorLog: (userDataRoot: string) => void
  /** Counts this start of the installed account service, or rolls the
   *  account back from a build whose starts never listened. */
  readonly admitServiceStart: (userDataRoot: string) => Promise<"serve" | "rolled-back">
  /** How the terminal becomes a successor build; the live process image. */
  readonly handoffSeams?: TerminalHandoffSeams
}

/** Names why this run ends before it starts. A successor still on the blank
 *  screen its predecessor left gives the normal screen back first, so the
 *  message stays visible after the exit. */
function sayWhyStartupEnds(message: string): void {
  leaveHandoffScreen()
  process.stderr.write(`${message}\n`)
}

/** Counts the paired machines only when the terminal ever paired as a
 *  device: one existence check first, so a terminal that never paired loads
 *  nothing of the remote module. A store this build cannot read offers no
 *  remote project and says why, and the local choice goes on. */
async function livePairedMachines(userDataRoot: string): Promise<number> {
  if (!existsSync(terminalDeviceStoreFile(userDataRoot))) return 0
  try {
    return await (await import("../remote-terminal.js")).pairedMachineCount(userDataRoot)
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`)
    return 0
  }
}

/** The known project used last. An account with no store yet knows none. A
 *  store that cannot be read offers none either and says why, and the launch
 *  goes on as if no project was known. */
async function liveLastUsedProject(account: AccountDirectories): Promise<string | undefined> {
  if (!existsSync(accountEventStoreDbFile(account.userDataRoot))) return undefined
  try {
    return (await import("../../orchestration/app-service/account/known/known-projects.js")).knownProjects(account)[0]?.root
  } catch (error) {
    process.stderr.write(`Flywheel could not read which projects you used on this machine: ${errorMessage(error)}\n`)
    return undefined
  }
}

const liveBoundaries: StartupBoundaries = {
  env: process.env,
  // The descriptors answer whether they are terminals. Reading
  // `process.stdout` would create Bun's stdout stream, and once that stream
  // exists Bun's console.log drops the bytes a slow pipe has not taken yet,
  // so a command's piped output would end at the pipe's 64 KiB.
  selectProject: (action) => selectRunProject(action, {
    env: process.env,
    cwd: process.cwd(),
    interactive: shouldSelectStartupInteractively(action.args, isatty(0), isatty(1)),
    choose: (candidates, options) => chooseStartupDirectory(candidates, promptFromReadline, options),
    pairedMachines: livePairedMachines,
    lastUsedProject: liveLastUsedProject,
    enterDirectory: (directory) => { process.chdir(directory) },
  }),
  chooseRemote: async (request) => (await import("../remote-terminal.js")).chooseRemoteProject(request),
  installRelease: async (account, version) => {
    const [{ createCliLauncher }, { installTerminalRelease }] = await Promise.all([import("../account-service/runtime-launch.js"), import("../remote-terminal.js")])
    const launcher = await createCliLauncher()
    try {
      return await installTerminalRelease(account, launcher, version)
    } finally {
      await launcher.dispose()
    }
  },
  registerLiveBuild,
  initLog: (options) => Log.init(options),
  installCrashPolicy: installAccountCrashPolicy,
  openProject,
  createAttach: async (options) => (await import("../account-service/runtime-attach.js")).createAccountRuntimeAttach(options),
  boundServiceErrorLog: (userDataRoot) => keepServiceErrorLogBounded(accountServeErrorLogPath(userDataRoot), 2),
  admitServiceStart: async (userDataRoot) => (await importComposing(() => import("../../orchestration/update/service-start.js"))).admitServiceStart({ userDataRoot, nowMs: Date.now() }),
}

/** The directories of a run once its project is open: the project's entry says
 *  where its data is, also for a project that is new, and the run keeps the
 *  execution directory that it selected. */
export function openedDirectories(selected: StartupDirectories, project: RecordedProject): StartupDirectories {
  return { ...projectDirectories(selected, project), executionCwd: selected.executionCwd }
}

/** Settles the run's directories and, for the terminal run mode, starts the
 *  account service before command composition loads, so the service's boot
 *  overlaps this process's own module load. A start of the account service
 *  installs its crash policy here, and a start of the installed account
 *  service counts itself here. Returns undefined when the run ended here: the
 *  composition probe, or a service start that rolled the account back. An
 *  unusable root action or project directory exits the process. */
export async function prepareCliStartup(rootAction: Exclude<RootCliAction, { kind: "help" | "version" }>, boundaries: StartupBoundaries = liveBoundaries): Promise<CliStartup | undefined> {
  const preparationStarted = performance.now()
  const args = process.argv.slice(2)
  const jsonlMode = args.includes("--headless") && args.includes("--jsonl") && !isHeadlessChat(args)
  const output = jsonlMode ? (await import("../../orchestration/app-service/headless/headless-output.js")).createHeadlessOutputObserver(process.stdout) : undefined
  if (rootAction.kind === "error") {
    const { rootUsage } = await import("../root-help.js")
    sayWhyStartupEnds(`${rootAction.message}\n\n${await rootUsage()}`)
    if (output) await publishFailedHeadlessTerminal(output, process.cwd(), "usage_error")
    process.exit(1)
  }

  let selected: SelectedProject | AnotherMachine
  try {
    selected = await boundaries.selectProject(rootAction)
  } catch (err) {
    if (err instanceof PromptCancelled) {
      sayWhyStartupEnds("Project selection cancelled. Run flywheel again to choose a project root.")
      process.exit(promptCancelledExitCode(err))
    }
    const message = err instanceof AccountHomeRefusal || err instanceof ProjectDataRefusal ? err.message : `Invalid project directory: ${errorMessage(err)}`
    sayWhyStartupEnds(message)
    if (output) await publishFailedHeadlessTerminal(output, process.cwd(), "project_error")
    process.exit(1)
  }
  if ("kind" in selected) return await prepareRemoteStartup(rootAction, selected.account, boundaries, preparationStarted)
  let { directories } = selected
  const directoriesSelected = performance.now()
  startupTrace("startup directories selected")

  if (process.env.FLYWHEEL_INTERNAL_COMPOSITION_PROBE === "1") {
    const { runCompositionProbe } = await importComposing(() => import("./composition-probe.js"))
    runCompositionProbe(directories)
    return undefined
  }

  // Declared before any work: while this process runs, the build it is
  // executing is one no collector may remove, whatever else this run does or
  // how long it lives (ARCH-DISTRIBUTION-019). A run from a source checkout declares
  // nothing, because it is executing no installed build.
  const withdrawLiveBuild = boundaries.registerLiveBuild(directories.userDataRoot)
  startupTrace("live build registered")

  const allowPersistentProcesses = rootAction.allowPersistentProcesses ?? false
  const subcommand = rootAction.args[0] === undefined ? undefined : await subcommandDispatch(rootAction.args[0])
  if (rootAction.args[0] === "serve") {
    // The account service's log opens here, and its start installs its crash
    // policy, bounds its error log, and counts itself here, before command
    // composition loads: a build can fail in that import, and a start that
    // fails leaves no other evidence (ARCH-RUNTIME-042). Only a start serves
    // an event loop, so only its log goes to the writer thread
    // (ARCH-RUNTIME-093). The policy comes first, so an uncaught failure from
    // here on reaches the account log and the lane's failing streak as a
    // thrown one does (ARCH-RUNTIME-030). A start that rolled the account back
    // ends with the code its service manager restarts, so the manager starts
    // the build `current` now names.
    const { SERVE_EXIT, startsService } = await import("../account-service/serve-contract.js")
    const serves = startsService(rootAction.args.slice(1))
    await boundaries.initLog({ userDataRoot: directories.userDataRoot, print: false, openSink: serves ? startLogWriter : undefined })
    if (serves) {
      boundaries.installCrashPolicy()
      boundaries.boundServiceErrorLog(directories.userDataRoot)
      if (await boundaries.admitServiceStart(directories.userDataRoot) === "rolled-back") {
        withdrawLiveBuild()
        process.exitCode = SERVE_EXIT.restart
        return undefined
      }
    }
  }
  const runsTerminal = subcommand === undefined && !hasHeadlessFlag(rootAction.args) && !needsHeadlessUsage(rootAction.args)
  let project: RecordedProject | undefined
  let attach: AccountRuntimeAttach | undefined
  let attached: Promise<RuntimeIdentity | undefined> | undefined
  let handoff: TerminalHandoff | undefined
  let launchState: LaunchState | undefined
  let timeline: ReturnType<typeof createStartupTimeline> | undefined
  const handedPath = runsTerminal ? boundaries.env[LAUNCH_STATE_ENV] : undefined
  if (runsTerminal) {
    // Only the entry of a project says where its data is, so a log that opened
    // first would make a folder in a new project whose data is elsewhere.
    project = boundaries.openProject(directories.userDataRoot, directories.projectRoot, selected.projects)
    directories = openedDirectories(directories, project)
    // The terminal's runtime is a separate process (ARCH-RUNTIME-005), and its boot is
    // the long pole of chat readiness. The log opens before it, so no raw
    // diagnostic line the start writes reaches the terminal the interface
    // is about to own.
    const printLogs = rootAction.args.includes("--print-logs")
    const logStarted = performance.now()
    await boundaries.initLog({ stateDir: directories.stateDir, print: printLogs })
    const logOpened = performance.now()
    timeline = createStartupTimeline({
      owner: "client",
      stages: ["terminal.directories", "terminal.log", "terminal.attach", "terminal.service_ready", "client.composition", "client.imports", "client.client_create", "client.app_import", "client.shell_import", "client.first_frame", "client.background_warm"],
      context: { projectRoot: directories.projectRoot, pid: String(process.pid), timelineId: crypto.randomUUID() },
      originMs: preparationStarted,
    })
    timeline.recordCompleted("terminal.directories", preparationStarted, directoriesSelected)
    timeline.recordCompleted("terminal.log", logStarted, logOpened)
    startupTrace("log initialized")
    // A predecessor terminal names its place in this environment. The name
    // is consumed here, so no process this terminal starts inherits it.
    if (handedPath !== undefined) {
      Reflect.deleteProperty(boundaries.env, LAUNCH_STATE_ENV)
      launchState = await takeHandedPlace(handedPath, project)
    }
    // The one thing this image owns before command composition is its
    // live-build record; the launcher and the log join it in main.
    handoff = createTerminalHandoff({ lane: serveLaneFor(process.execPath), userDataRoot: directories.userDataRoot, project, sessionId: rootAction.sessionId, allowPersistentProcesses, printLogs, incoming: launchState }, boundaries.handoffSeams)
    handoff.release(withdrawLiveBuild)
    const endAttach = timeline.begin("terminal.attach")
    try {
      attach = await boundaries.createAttach({ ...directories, allowPersistentProcesses, follow: handoff.follow })
      endAttach()
    } catch (error) {
      endAttach("failed")
      timeline.finish("failed", error)
      throw error
    }
    startupTrace("account runtime attach start")
    // The terminal's client joins this same start and receives its latest phase.
    // A protocol boundary found now re-executes before the shell exists.
    const endServiceReady = timeline.begin("terminal.service_ready")
    attached = attach.ensure(() => {})
    attached.then(() => endServiceReady(), () => endServiceReady("failed"))
  }

  return { action: rootAction, directories, subcommand, allowPersistentProcesses, output, withdrawLiveBuild, project, attach, attached, handoff, launchState, timeline, restoring: handedPath !== undefined }
}

/** The terminal run mode for a project on a remote machine (PI-REMOTE-016).
 *  It asks for the project, or takes the one a predecessor handed it, and
 *  follows the machine's release: a later release is installed and this
 *  terminal becomes it, and an earlier one is waited out. It never looks for,
 *  starts, or follows a service on this machine. The terminal's log and
 *  prompt history live in the directory of its own state for the project. */
async function prepareRemoteStartup(action: RunCliAction, account: AccountDirectories, boundaries: StartupBoundaries, preparationStarted: number): Promise<CliStartup | undefined> {
  const handed = boundaries.env[REMOTE_HANDOFF_ENV]
  if (handed !== undefined) Reflect.deleteProperty(boundaries.env, REMOTE_HANDOFF_ENV)
  const withdrawLiveBuild = boundaries.registerLiveBuild(account.userDataRoot)
  const allowPersistentProcesses = action.allowPersistentProcesses ?? false
  const printLogs = action.args.includes("--print-logs")
  const lane = serveLaneFor(process.execPath)
  let choice: TerminalRemoteChoice
  try {
    choice = await boundaries.chooseRemote({ userDataRoot: account.userDataRoot, terminal: { version: process.env.FLYWHEEL_APP_VERSION, protocolVersion: RUNTIME_PROTOCOL_VERSION }, ...(handed === undefined ? {} : { handed }) })
  } catch (error) {
    withdrawLiveBuild()
    if (error instanceof PromptCancelled) {
      sayWhyStartupEnds("Project selection cancelled. Run flywheel --remote again to choose a project.")
      process.exit(promptCancelledExitCode(error))
    }
    sayWhyStartupEnds(errorMessage(error))
    process.exit(1)
  }
  if (choice.kind === "cancelled") {
    withdrawLiveBuild()
    sayWhyStartupEnds("Project selection cancelled. Run flywheel --remote again to choose a project.")
    process.exit(1)
  }
  if (choice.kind === "install") {
    process.stdout.write(`${choice.machine} runs Flywheel ${choice.version}. Installing it for this terminal...\n`)
    const successor = await boundaries.installRelease(account, choice.version)
    if (typeof successor === "string") {
      withdrawLiveBuild()
      sayWhyStartupEnds(successor)
      process.exit(1)
    }
    const handoff = createTerminalHandoff({ lane, userDataRoot: account.userDataRoot, project: { id: account.userDataRoot, root: account.userDataRoot }, remote: choice.handoff, sessionId: action.sessionId, allowPersistentProcesses, printLogs, incoming: undefined }, boundaries.handoffSeams)
    handoff.release(withdrawLiveBuild)
    return await handoff.follow(successor)
  }
  const remote = choice.attach
  try {
    return await prepareRelayTerminal(action, account, remote, boundaries, { preparationStarted, lane, allowPersistentProcesses, printLogs, withdrawLiveBuild })
  } catch (error) {
    // The relay client's presence sockets would keep this process alive
    // after a startup that failed before it connected.
    remote.close()
    throw error
  }
}

async function prepareRelayTerminal(action: RunCliAction, account: AccountDirectories, remote: RemoteAttach, boundaries: StartupBoundaries, run: { readonly preparationStarted: number; readonly lane: ServeLane; readonly allowPersistentProcesses: boolean; readonly printLogs: boolean; readonly withdrawLiveBuild: () => void }): Promise<CliStartup> {
  const { preparationStarted, lane, allowPersistentProcesses, printLogs, withdrawLiveBuild } = run
  const stateRoot = remoteProjectStateRoot(account.userDataRoot, remote.runtimeId, remote.placementId)
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 })
  // No entry of this machine names a project on another one (ARCH-DIRECTORIES-010).
  const project: LaunchFront = { id: stateRoot, root: stateRoot }
  const directories: StartupDirectories = accountProjectDirectories(account, stateRoot)
  const directoriesSelected = performance.now()
  const logStarted = performance.now()
  await boundaries.initLog({ stateDir: directories.stateDir, print: printLogs })
  const logOpened = performance.now()
  const timeline = createStartupTimeline({
    owner: "client",
    stages: ["terminal.directories", "terminal.log", "client.composition", "client.imports", "client.client_create", "client.app_import", "client.shell_import", "client.first_frame", "client.background_warm"],
    context: { projectRoot: stateRoot, pid: String(process.pid), timelineId: crypto.randomUUID() },
    originMs: preparationStarted,
  })
  timeline.recordCompleted("terminal.directories", preparationStarted, directoriesSelected)
  timeline.recordCompleted("terminal.log", logStarted, logOpened)
  Log.Default.info("terminal attaches to a project on a remote machine", { runtimeId: remote.runtimeId, placementId: remote.placementId, version: remote.release.version, protocolVersion: remote.release.protocolVersion })
  const handedPath = boundaries.env[LAUNCH_STATE_ENV]
  let launchState: LaunchState | undefined
  if (handedPath !== undefined) {
    Reflect.deleteProperty(boundaries.env, LAUNCH_STATE_ENV)
    launchState = await takeHandedPlace(handedPath, project)
  }
  const handoff = createTerminalHandoff({ lane, userDataRoot: account.userDataRoot, project, remote: remote.handoff, sessionId: action.sessionId, allowPersistentProcesses, printLogs, incoming: launchState }, boundaries.handoffSeams)
  handoff.release(withdrawLiveBuild)
  return { action, directories, subcommand: undefined, allowPersistentProcesses, output: undefined, withdrawLiveBuild, project: undefined, attach: undefined, attached: undefined, handoff, launchState, timeline, remote }
}

/** Reads the place a predecessor terminal handed over. A place this build
 *  cannot read is a plain start with the reason in the log, never a failure. */
async function takeHandedPlace(path: string, opens: LaunchFront): Promise<LaunchState | undefined> {
  const { takeLaunchState } = await import("../../infra/update/distribution/launch-state.js")
  const taken = takeLaunchState(path, opens)
  if (taken.kind === "restore") return taken.state
  Log.Default.warn("the previous terminal's place was not restored", { reason: taken.reason })
  return undefined
}

/** The terminal record of a headless run that ended before it published a
 *  result. It names the target and the stage that failed; the message goes
 *  to stderr only, because the JSONL contract carries no error text. */
export async function publishFailedHeadlessTerminal(output: HeadlessOutputObserver, projectRoot: string, failure: HeadlessFailure): Promise<void> {
  await output.close()
  await output.publishTaskTerminal({ completed: false, projectRoot, termination: { version: 2, deadlineFired: false } }, failure)
}
