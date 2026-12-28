import { redactSecrets } from "../../../../../infra/redact-secrets.js"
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

/** The machine authenticates with its own AWS CLI. Only a device code and
 *  browser link cross SSH, never a credential from the initiating computer. */
export async function enrollMachineProject(host: MachineSetupHost, root: string, destination: AwsDestination, account: string, instance: string): Promise<void> {
  const profile = host.shellQuoted(destination.profile)
  const options = `--profile ${profile} --region ${host.shellQuoted(destination.region)}`
  const flywheel = `cd ${host.shellQuoted(root)} && "$HOME/.local/bin/flywheel" cloud-agents`
  const confirmed = `--account ${host.shellQuoted(account)}`
  const run = async (command: string, failure: string): Promise<void> => {
    const operation = await host.start(command, { output: (line) => host.print(redactSecrets(line)), say: (line) => host.error(redactSecrets(line)) })
    try {
      if (await operation.exited !== 0) throw new Error(failure)
    } finally {
      await operation.end()
    }
  }
  host.print(`Checking AWS profile ${destination.profile} on the machine. If AWS shows a code, use the link to sign in there.`)
  const shell = `aws ssm start-session --target ${instance} ${options}`
  const recovery = `Run \`${shell}\` here, then \`sudo -iu ec2-user\` in that session. Configure the profile there with \`aws configure sso --profile ${profile}\` if missing, or sign in to its source profile. Verify account ${account} with \`aws sts get-caller-identity ${options}\`. Then repeat setup here.`
  await run(`export AWS_EC2_METADATA_DISABLED=true AWS_PAGER=''
identity() { aws sts get-caller-identity ${options} --query Account --output text; }
current=$(identity) || {
  owner=$("$HOME/.local/bin/flywheel" cloud-agents setup --resolve-sign-in --profile ${profile}) || exit 1
  aws sso login --profile "$owner" --no-browser --use-device-code || exit 1
  current=$(identity) || exit 1
}
test "$current" = ${host.shellQuoted(account)}`, recovery)
  await run(`${flywheel} setup --ensure-image ${options} ${confirmed}`, `The machine image is not ready. Check access to AWS account ${account}, model access and /cloud-agents on the machine, then repeat setup.`)
}
