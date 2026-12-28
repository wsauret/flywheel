import { Schema } from "effect"
import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { EXECUTABLE_ROLES } from "../../../../../infra/platform/executable-roles.js"
import { POWER_RESERVATION } from "../../../../app-service/account/account-service.js"
import { shellQuoted, type SshCommand } from "../../terminal/ssh-run.js"
import { awsCommand, type Aws, type HostOptions } from "./aws-command.js"

/** Send only fixed administration scripts and public keys. The authenticated
 *  SSM response supplies the host key before SSH sends any private input. */
async function remote(aws: Aws, id: string, script: string, signal?: AbortSignal): Promise<string> {
  const deadline = Date.now() + 300_000
  while (true) {
    const connection = await aws("ssm", "get-connection-status", ["--target", id], Schema.Struct({ Status: Schema.String }))
    if (connection.Status.toLowerCase() === "connected") break
    if (Date.now() >= deadline) throw new Error(`Systems Manager cannot reach ${id}. Check outbound access, then retry.`)
    await delay(3_000, undefined, { signal })
  }
  const { Command } = await aws("ssm", "send-command", ["--instance-ids", id, "--document-name", "AWS-RunShellScript", "--parameters", JSON.stringify({ commands: [script] })], Schema.Struct({ Command: Schema.Struct({ CommandId: Schema.String }) }))
  const end = Date.now() + 300_000
  while (true) {
    const result = await aws("ssm", "get-command-invocation", ["--instance-id", id, "--command-id", Command.CommandId], Schema.Struct({ Status: Schema.String, StandardOutputContent: Schema.optionalKey(Schema.String) }))
    if (result.Status === "Success" && result.StandardOutputContent !== undefined) return result.StandardOutputContent.trim()
    if (!["Pending", "InProgress", "Delayed"].includes(result.Status) || Date.now() >= end) throw new Error(`Check Systems Manager command ${Command.CommandId} on ${id} before retrying.`)
    await delay(2_000, undefined, { signal })
  }
}

const lock = `exec 9>${POWER_RESERVATION}.lock
flock -n 9 || { echo busy; exit 0; }`
const available = `[ ! -f ${POWER_RESERVATION} ] || [ "$(stat -c %Y ${POWER_RESERVATION})" -le "$(date +%s)" ]`

/** Reserve admission before inspecting slots. A restart clears /run. Expiry
 * covers a client lost during SSM delivery or the AWS waiter. */
export async function whileIdle(options: HostOptions, id: string, change: () => Promise<void>): Promise<void> {
  const { signal, ...management } = options
  signal?.throwIfAborted()
  // After submitting a reservation, collect the answer even on cancellation
  // so that we can release it without using the cancelled command runner.
  const aws = awsCommand(management)
  const token = randomUUID()
  const result = await remote(aws, id, `set -eu
${lock}
${available} || { echo busy; exit 0; }
echo ${token} > ${POWER_RESERVATION}
trap 'rm -f ${POWER_RESERVATION}' EXIT
touch -d '+30 minutes' ${POWER_RESERVATION}
if pgrep -u ec2-user -f -- '${EXECUTABLE_ROLES.projectExecutor}|--headless|sshd: ec2-user|--serve-account|--receive' >/dev/null; then
  echo busy
  exit 0
else
  test "$?" -eq 1
fi
if [ -x /home/ec2-user/.local/bin/flywheel ]; then
  status=0
  result=$(runuser -l ec2-user -c '$HOME/.local/bin/flywheel cloud-agents status --check-idle' 9>&-) || status=$?
  case "$status:$result" in
    0:idle) ;;
    1:busy) echo busy; exit 0 ;;
    *) echo unavailable; exit 0 ;;
  esac
fi
trap - EXIT
echo idle`)
  if (result === "busy") throw new Error(`Finish active work on ${id}, disconnect clients and SSH, then retry after 30 seconds.`)
  if (result !== "idle") throw new Error(`The activity check on ${id} failed. Check the Flywheel service on the machine before retrying.`)
  try {
    signal?.throwIfAborted()
    await change()
  } catch (error) {
    await remote(aws, id, `set -eu
${lock}
if [ -f ${POWER_RESERVATION} ] && [ "$(cat ${POWER_RESERVATION})" = ${token} ]; then rm ${POWER_RESERVATION}; fi`)
    throw error
  }
}

/** Issue a setup-only identity. Remove its private half on every exit. The
 *  server expires its authorization even if setup loses the connection. */
export async function openAccess(aws: Aws, id: string, options: HostOptions, account: string): Promise<{ instance: string; ssh: SshCommand; guard(command: string): string; cleanup(): Promise<void> }> {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-ec2-"))
  const identity = join(directory, "identity")
  const known = join(directory, "hosts")
  // SSH and copy signal handlers exit synchronously, bypassing setup's finally.
  const erase = () => rmSync(directory, { recursive: true, force: true })
  process.once("exit", erase)
  const cleanup = async () => {
    erase()
    process.off("exit", erase)
  }
  try {
    const key = await options.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "flywheel-setup", "-f", identity], { signal: options.signal })
    if (key.exitCode !== 0) throw new Error("Cannot create a temporary SSH key. Check that OpenSSH is installed.")
    const pub = readFileSync(`${identity}.pub`, "utf8").trim()
    if (!/^ssh-ed25519 [A-Za-z0-9+/=]+ flywheel-setup$/.test(pub)) throw new Error("Invalid SSH setup key.")
    const authorize = `set -eu
umask 077
cd /home/ec2-user
mkdir -p .ssh
expiry=$(date -u -d '+4 hours' +%Y%m%d%H%M%SZ)
printf 'restrict,expiry-time="%s" %s\\n' "$expiry" '${pub}' >> .ssh/authorized_keys`
    const host = await remote(aws, id, `set -eu
${lock}
${available} || { echo busy; exit 0; }
chmod 644 ${POWER_RESERVATION}.lock
cloud-init status --wait >&2
command -v git >/dev/null || dnf -y install git >&2
aws --version | grep -q '^aws-cli/2'
install -d -m 755 /etc/flywheel
printf '%s\\n' ${shellQuoted(JSON.stringify({ account, region: options.region, instance: id }))} > /etc/flywheel/managed-host
chmod 644 /etc/flywheel/managed-host
runuser -u ec2-user -- sh -c ${shellQuoted(authorize)}
cat /etc/ssh/ssh_host_ed25519_key.pub`, options.signal)
    if (host === "busy") throw new Error(`Another setup or power change is in progress on ${id}. Retry when it finishes.`)
    const hostKey = /^(ssh-ed25519 [A-Za-z0-9+/=]+)(?: [^\r\n]*)?$/.exec(host)?.[1]
    if (!hostKey) throw new Error(`Systems Manager did not return the SSH host key for ${id}.`)
    writeFileSync(known, `${id} ${hostKey}\n`, { mode: 0o600 })
    const ssh: SshCommand = {
      words: ["ssh", "-F", "/dev/null", "-i", identity, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "GlobalKnownHostsFile=/dev/null", "-o", `UserKnownHostsFile="${known}"`,
        "-o", `ProxyCommand=aws ssm start-session --profile "$AWS_PROFILE" --region "$AWS_REGION" --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p`, `ec2-user@${id}`],
      env: { AWS_PROFILE: options.profile, AWS_REGION: options.region },
    }
    return {
      instance: id, ssh, cleanup,
      // Only the SSH command holds the shared lock, never a service it starts.
      guard: command => `flock -sno ${POWER_RESERVATION}.lock sh -c ${shellQuoted(`${available} || exit 1\n${command}`)}`,
    }
  } catch (error) {
    await cleanup()
    throw error
  }
}
