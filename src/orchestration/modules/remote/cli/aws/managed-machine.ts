import type { MachineSetupHost } from "../../../../module-contract/cli-contribution.js"
import type { SshCommand } from "../../terminal/ssh-run.js"

export interface AwsDestination {
  readonly profile: string
  readonly region: string
  readonly expectedAccount?: string
}

/** One installation's host in this destination. Plan, removalPlan and status are read-only.
 *  The caller owns the SSH access returned by ensure until cleanup. */
export interface ManagedMachine {
  plan(): Promise<{ readonly account: string; readonly home: string; readonly summary: string }>
  ensure(canInstall: boolean): Promise<{ readonly instance: string; guard(command: string): string; readonly ssh: SshCommand; cleanup(): Promise<void> }>
  status(): Promise<string>
  start(): Promise<string>
  stop(): Promise<string>
  removalPlan(deleteDisk: boolean): Promise<{ readonly account: string; readonly summary: string; readonly target: string | undefined }>
  remove(deleteDisk: boolean, targetId: string): Promise<string>
}

export type ManagedMachineFactory = (destination: AwsDestination) => ManagedMachine | Promise<ManagedMachine>

/** Setup and host operations take the same AWS flags. An SSH tail belongs to SSH. */
export function machineOptions(args: readonly string[], verb: "setup" | "status" | "start" | "stop" | "remove") {
  const flags = verb === "setup" ? ["--copy-env", "--no-open", "--fresh"] : verb === "remove" ? ["--delete-disk"] : []
  const options = verb === "setup" ? ["--clone", "--repository", "--profile"] : verb === "remove" ? ["--target"] : []
  let ssh: SshCommand | undefined
  const switches = new Set<string>()
  const values = new Map<string, string>()
  for (let index = 0; index < args.length; index += 1) {
    const word = args[index] ?? ""
    if (word === "ssh" && verb === "setup") {
      if (index + 1 === args.length || switches.has("--aws")) return undefined
      ssh = { words: args.slice(index), env: {} }
      break
    }
    if (word === "--help" || word === "-h") return "help"
    if ((word === "--aws" || flags.includes(word)) && !switches.has(word)) {
      switches.add(word)
      continue
    }
    const value = args[++index]
    if (value === undefined || value.startsWith("--") || values.has(word) || !["--aws-profile", "--region", "--account", ...options].includes(word)) return undefined
    values.set(word, value)
  }
  const profile = values.get("--aws-profile")
  const region = values.get("--region")
  const expectedAccount = values.get("--account")
  if (!switches.has("--aws")) {
    if (profile !== undefined || region !== undefined || expectedAccount !== undefined) return undefined
    return { switches, values, ssh, aws: undefined }
  }
  if (!region || profile === "" || (expectedAccount !== undefined && !/^\d{12}$/.test(expectedAccount))) return undefined
  return { switches, values, ssh, aws: { profile: profile ?? "default", region, ...(expectedAccount === undefined ? {} : { expectedAccount }) } }
}

/** No terminal means a preview unless the caller repeats the account shown. */
export async function confirmAccount(account: string, destination: AwsDestination, print: (line: string) => void, prompt?: MachineSetupHost["prompt"]): Promise<boolean> {
  const { expectedAccount } = destination
  if (expectedAccount !== undefined && expectedAccount !== account) throw new Error(`The AWS profile now uses account ${account}, not ${expectedAccount}. Check the account and run the command again.`)
  if (expectedAccount !== undefined || await prompt?.(`Type AWS account ${account} to continue (Enter: cancel) `) === account) return true
  print(`Nothing changed. To proceed, run the command again with --account ${account}.`)
  return false
}
