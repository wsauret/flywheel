import { Redacted } from "effect"
import { constants } from "node:os"

import { serveLaneFor } from "../../../../infra/platform/cli-subprocess.js"
import { ownedCommandRunner } from "../../../../infra/owned-command.js"
import type { StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { globalConfigFile } from "../../../../infra/platform/files/paths.js"
import type { LauncherScope } from "../../../../infra/process-supervisor.js"
import { shutdownSignals, type ShutdownSignal } from "../../../../infra/process/shutdown-signals.js"
import { sanitizeExternalText } from "../../../../infra/substrate/output/control-characters.js"
import { runForegroundSuccessor } from "../../../../infra/update/distribution/foreground-successor.js"
import { updateRepository } from "../../../../protocol/installation.js"
import { knownProjects } from "../../../app-service/account/known/known-projects.js"
import { runtimeCommand } from "../../../app-service/runtime-executable.js"
import { readConfigFile } from "../../../config/config-file.js"
import type { CliCommandContext } from "../../../module-contract/cli-contribution.js"
import { REMOTE_HANDOFF_ENV } from "../../../module-contract/terminal-remote.js"
import { sendProfile } from "../terminal/profile-send.js"
import { runSsh, type SshCommand, type SshRun, type SshTerminal } from "../terminal/ssh-run.js"
import { openTerminalDeviceStore, openTerminalRelayClient } from "../terminal/terminal-device-store.js"
import { openMachineAccount } from "./account/machine-account.js"
import { serveMachineAccount } from "./account/machine-account-service.js"
import { portableSettings } from "./account/settings-adoption.js"
import { inspectMachineProject } from "./machine-repository.js"
import { runMachineSetup } from "./machine-setup.js"
import type { ManagedMachineFactory } from "./aws/managed-machine.js"
import { runMachines } from "./machines.js"
import { receiveExport } from "./clone/machine-transfer.js"
import { effectiveProfile, profileSendDependencies, readProfile, sendNamedProfile } from "./profile-send.js"

/** Pairing and management use the same installation identity, independent of the current project. */
export async function runMachinesCommand(args: readonly string[], context: CliCommandContext): Promise<void> {
  if (args[0] === "setup") return runMachineSetupCommand(args.slice(1), context)
  const { interactive, prompt, print, error } = profileSendDependencies(context)
  return runMachines(args, context.directories, { aws: hostFactory(context), log: print, error, ...(interactive ? { prompt } : {}) })
}

function hostFactory({ directories, launcher }: Pick<CliCommandContext, "directories" | "launcher">): ManagedMachineFactory {
  return async destination => {
    const { managedHost } = await import("./aws/managed-host.js")
    const { device } = await openTerminalDeviceStore(directories.userDataRoot)
    return managedHost({ ...destination, installationId: device.deviceId, run: ownedCommandRunner(launcher.scope) })
  }
}

/** The verb on this process's terminal, browser, launcher, and exit status. */
async function runMachineSetupCommand(args: readonly string[], context: Pick<CliCommandContext, "directories" | "launcher" | "prompt" | "cancelledPromptStatus" | "machineSetups" | "machineEstimates" | "machineEnrollments">): Promise<void> {
  const { directories } = context
  const profileSend = { ...profileSendDependencies(context), keepsFreePlan: true }
  const runCommand = ownedCommandRunner(context.launcher.scope)
  // What setup runs on the machine over SSH, from the same release. None is
  // a relay request.
  if (args[0] === "--inspect-project" && args[1] && args.length === 2) {
    profileSend.print(JSON.stringify(await inspectMachineProject(args[1], directories, runCommand)))
    return
  }
  if (args[0] === "--receive" && args.length === 1) {
    await receiveExport(Bun.stdin.stream(), directories, profileSend.print)
    return
  }
  if (args[0] === "--serve-account" && args.length === 1) {
    await serveMachineAccount(context, Bun.stdin.stream(), (line) => { process.stdout.write(`${line}\n`) })
    return
  }
  let drawn = false
  const status = (text: string): void => {
    if (!drawn && text === "") return
    drawn = text !== ""
    process.stdout.write(`\r\u001b[K${sanitizeExternalText(text)}`)
  }
  // Another line lands on its own row, never behind the upload's line.
  const apart = (show: (line: string) => void) => (line: string): void => {
    status("")
    show(line)
  }
  const exitStatus = await runMachineSetup(args, {
    ...profileSend,
    aws: hostFactory(context),
    print: apart(profileSend.print),
    error: apart(profileSend.error),
    ...(process.stdout.isTTY ? { status } : {}),
    directories,
    runCommand,
    machineSetups: context.machineSetups ?? [],
    machineEstimates: context.machineEstimates ?? [],
    machineEnrollments: context.machineEnrollments ?? [],
    cancelledPromptStatus: context.cancelledPromptStatus,
    repository: updateRepository(),
    openClient: () => openTerminalRelayClient(directories.userDataRoot),
    runSsh: (command, terminal) => runInterruptibleSsh(context.launcher.scope, command, terminal),
    profiles: (projectRoot) => effectiveProfile(directories, projectRoot),
    projects: () => knownProjects(directories, serveLaneFor(process.execPath)),
    settings: (profileId) => Redacted.make(portableSettings(readConfigFile(globalConfigFile(directories.userDataRoot)) ?? "", profileId)),
    openAccount: openMachineAccount,
    async sendProfile(runtime, profile, machine) {
      const read = readProfile(directories, profile.from)
      // A profile with no accounts has nothing that could fail to arrive.
      if (typeof read !== "string") return await sendProfile(runtime, read, { machine, project: machine, profileId: profile.to }, profileSend) || read.providers.length === 0
      profileSend.error(read)
      return false
    },
    sendProfileThrough: (client, selection, profileId) => sendNamedProfile(client, selection, profileId, directories, profileSend),
    cleaningUp,
    open: (handoff) => openInTerminal(directories, handoff),
  })
  if (exitStatus !== 0) process.exitCode = exitStatus
}

/** The copy that an upload sends takes a while to make, and no SSH run
 *  watches for signals meanwhile. */
async function cleaningUp<T>(cleanUp: () => void, work: () => Promise<T>): Promise<T> {
  const listeners = shutdownSignals(process.platform).map((signal) => {
    const listener = (): void => {
      cleanUp()
      process.exit(128 + constants.signals[signal])
    }
    process.on(signal, listener)
    return [signal, listener] as const
  })
  try {
    return await work()
  } finally {
    for (const [signal, listener] of listeners) process.off(signal, listener)
  }
}

/** SSH has no terminal of its own, so a signal that ends this process, such
 *  as Ctrl+C while SSH connects or a closed terminal, reaches only this
 *  process. From before SSH's temporary files exist until SSH ends, such a
 *  signal ends SSH, which removes them, and then exits with the signal's
 *  status, without waiting for an answer to a question SSH asked. */
async function runInterruptibleSsh(scope: LauncherScope, command: SshCommand, terminal: SshTerminal): Promise<SshRun> {
  const stopped = new AbortController()
  let stoppedBy: ShutdownSignal = "SIGINT"
  const listeners = shutdownSignals(process.platform).map((signal) => {
    const listener = (): void => {
      if (!stopped.signal.aborted) stoppedBy = signal
      stopped.abort()
    }
    process.on(signal, listener)
    return [signal, listener] as const
  })
  const release = (): void => {
    for (const [signal, listener] of listeners) process.off(signal, listener)
  }
  const exit = (): never => process.exit(128 + constants.signals[stoppedBy])
  let run: SshRun
  try {
    run = await runSsh(scope, command, terminal, stopped.signal)
  } catch (cause) {
    release()
    if (stopped.signal.aborted) exit()
    throw cause
  }
  const ended = run.exited.catch(() => {})
  void ended.finally(release)
  const stop = (): void => { void run.end().finally(exit) }
  if (stopped.signal.aborted) stop()
  else stopped.signal.addEventListener("abort", stop, { once: true })
  return run
}

/** Runs `flywheel --remote` for the project `handoff` names in this
 *  terminal's foreground, which opens it without asking. This process only
 *  waits for its exit, so the signals the terminal sends are the new
 *  terminal's. */
async function openInTerminal(directories: StartupDirectories, handoff: string): Promise<number> {
  const ignore = (): void => {}
  const signals = shutdownSignals(process.platform)
  for (const signal of signals) process.on(signal, ignore)
  try {
    return await runForegroundSuccessor([...runtimeCommand(directories), "--remote"], { ...process.env, [REMOTE_HANDOFF_ENV]: handoff })
  } finally {
    for (const signal of signals) process.off(signal, ignore)
  }
}
