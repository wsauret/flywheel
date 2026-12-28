import { existsSync } from "node:fs"

import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { StartupDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { terminalDeviceStoreFile } from "../../../../infra/platform/files/paths.js"
import type { RelayClient } from "../../../../protocol/modules/remote/relay-client.js"
import { openTerminalRelayClient } from "../terminal/terminal-device-store.js"
import { pickerView, presenceSettled } from "../terminal/terminal-remote.js"
import { confirmAccount, machineOptions, type ManagedMachineFactory } from "./aws/managed-machine.js"
import { REMOTE_USAGE } from "./usage.js"

interface MachinesIo {
  readonly aws?: ManagedMachineFactory
  readonly prompt?: (question: string) => Promise<string>
  readonly log: (line: string) => void
  readonly error: (line: string) => void
}

const defaultIo: MachinesIo = { log: (line) => process.stdout.write(`${line}\n`), error: (line) => process.stderr.write(`${line}\n`) }

const NOT_PAIRED = "This terminal is not paired with a machine. To set one up, run `flywheel remote machines setup`."

/** `flywheel remote machines`: this terminal's side of remote access, where
 *  it is the paired device (PI-REMOTE-016). It lists the machines this
 *  terminal paired with and each one's projects as the relay reports them,
 *  pairs with a machine from the link `flywheel remote pair` shows there (the
 *  whole link or the part after `#`), and forgets one. `flywheel --remote`
 *  then opens one of their projects. */
export async function runMachines(args: readonly string[], directories: StartupDirectories, io: MachinesIo = defaultIo): Promise<void> {
  const [verb, argument, ...rest] = args
  if (args.some((arg) => arg === "--help" || arg === "-h")) {
    io.log(REMOTE_USAGE)
    return
  }
  if (verb === "status" || verb === "start" || verb === "stop" || verb === "remove") {
    const options = machineOptions(args.slice(1), verb)
    if (!options || options === "help" || !options.aws || !io.aws) {
      io.error(REMOTE_USAGE)
      process.exitCode = 2
      return
    }
    try {
      const machine = await io.aws(options.aws)
      if (verb === "status" || verb === "stop") {
        io.log(await machine[verb]())
        return
      }
      if (verb === "start") {
        const plan = await machine.plan()
        io.log(plan.summary)
        if (await confirmAccount(plan.account, options.aws, io.log, io.prompt)) io.log(await machine.start())
        return
      }
      const deleteDisk = options.switches.has("--delete-disk")
      const { account, summary, target } = await machine.removalPlan(deleteDisk)
      io.log(summary)
      if (!target) return
      io.log(deleteDisk ? "Remove this machine and permanently delete its disk, including all projects and sessions." : "Remove this machine. Keep its disk and continue paying for storage.")
      const specified = options.values.get("--target")
      if (specified !== undefined && specified !== target) throw new Error("The removal target changed. Preview removal again.")
      const confirmed = specified !== undefined && options.aws.expectedAccount === account
      if (!confirmed && await io.prompt?.(`Type AWS account ${account} to continue (Enter: cancel) `) !== account) {
        io.log(`Nothing changed. To proceed, repeat this command with --account ${account} --target ${target}.`)
        return
      }
      io.log(await machine.remove(deleteDisk, target))
    } catch (cause) {
      io.error(errorMessage(cause))
      process.exitCode = 1
    }
    return
  }
  if (verb === undefined) {
    if (!existsSync(terminalDeviceStoreFile(directories.userDataRoot))) {
      io.log(NOT_PAIRED)
      return
    }
    await withClient(directories, async (client) => {
      io.log(`This terminal: ${client.snapshot().deviceLabel} (device ${client.deviceId})`)
      if (client.snapshot().runtimes.length === 0) {
        io.log(NOT_PAIRED)
        return
      }
      await presenceSettled(client)
      for (const runtime of client.snapshot().runtimes) io.log(`${runtime.runtimeId}  ${runtime.label}  ${runtime.relay}`)
      for (const line of pickerView(client.snapshot()).lines) io.log(line)
    })
    return
  }
  if ((verb !== "add" && verb !== "forget") || argument === undefined || rest.length > 0) {
    io.error(REMOTE_USAGE)
    process.exitCode = 2
    return
  }
  await withClient(directories, async (client) => {
    if (verb === "add") {
      try {
        await client.pair(argument)
      } catch (cause) {
        io.error(`Pairing failed: ${cause instanceof Error ? cause.message : String(cause)}`)
        process.exitCode = 1
        return
      }
      io.log(`Paired with ${client.snapshot().runtimes.at(-1)?.label ?? "the machine"}. Run \`flywheel --remote\` to open one of its projects.`)
      io.log("To use an auth profile of this machine there, run `flywheel remote profile send <profile>`.")
      return
    }
    const runtime = client.snapshot().runtimes.find((candidate) => candidate.runtimeId === argument || candidate.label === argument)
    if (runtime === undefined) {
      io.error(`This terminal is not paired with a machine named ${argument}.`)
      process.exitCode = 1
      return
    }
    await client.forget(runtime.runtimeId)
    io.log(`Forgot ${runtime.label}. It lists this terminal until you revoke it there with \`flywheel remote devices revoke ${client.deviceId}\`.`)
  })
}

async function withClient(directories: StartupDirectories, use: (client: RelayClient) => Promise<void>): Promise<void> {
  const client = await openTerminalRelayClient(directories.userDataRoot)
  try {
    await use(client)
  } finally {
    client.close()
  }
}
