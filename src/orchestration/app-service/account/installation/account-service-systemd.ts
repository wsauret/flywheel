import { statSync } from "node:fs"
import { posix } from "node:path"

import { Log } from "../../../../infra/diagnostics/log.js"
import { errnoCode } from "../../../../infra/platform/files/system-error.js"
import type { AccountServicePlatform, AccountServiceRegistrationControl, ServiceManager } from "./account-service-platform.js"
import { systemdUnit } from "./account-service-registration.js"
import { AccountServiceInstallationError, answered, assertOk, failure, type ServiceCommandOutput, type ServiceCommandRunner } from "./service-manager-command.js"

/** The account service on Linux (PI-REMOTE-013): the systemd user unit that
 *  registers it with the user's service manager, and logind's lingering,
 *  which decides whether that manager outlives the user's last logout.
 *  Registering the service first turns lingering on for the account: a shell
 *  with no login session, such as EC2 user data, SSM Run Command, or
 *  `sudo -u`, has no user manager until lingering starts one. */

const log = Log.create({ service: "account-service-installation" })

/** Whether systemd is this machine's running init system, by the test of its
 *  own sd_booted(3). `systemctl` proves nothing about it: an image can carry
 *  the program and never run the manager. Only a missing directory proves
 *  that systemd does not run. */
export function systemdRuns(): boolean {
  try {
    statSync("/run/systemd/system")
    return true
  } catch (error) {
    const code = errnoCode(error)
    return code !== "ENOENT" && code !== "ENOTDIR"
  }
}

/** What answers exactly when the user's service manager runs: it only reads
 *  the manager's environment block. */
const MANAGER_ANSWERS = ["systemctl", "--user", "show-environment"]

function systemdUnitPath(platform: Pick<AccountServicePlatform, "accountHome" | "env" | "names">): string {
  const configHome = platform.env.XDG_CONFIG_HOME || posix.join(platform.accountHome, ".config")
  return posix.join(configHome, "systemd", "user", platform.names.systemdUnit)
}

export function systemdManager(platform: AccountServicePlatform): ServiceManager {
  const run = platform.runCommand
  const unit = systemdUnitPath(platform)
  /** The link that `systemctl enable` makes for the unit's `WantedBy`. It
   *  says that the unit was enabled when no manager answers. */
  const enabledLink = posix.join(posix.dirname(unit), "default.target.wants", platform.names.systemdUnit)
  const registered = async (): Promise<boolean> => platform.files.exists(unit)
  return {
    registered,
    async installed() { return (await run(["systemctl", "--user", "is-enabled", "--quiet", platform.names.systemdUnit])).exitCode === 0 },
    async install() {
      if (platform.uid !== undefined && await keepUserManagerAfterLogout(run, platform.uid) === "enabled") await awaitUserManager(platform)
      const active = (await run(["systemctl", "--user", "is-active", "--quiet", platform.names.systemdUnit])).exitCode === 0
      const enabled = (await run(["systemctl", "--user", "is-enabled", "--quiet", platform.names.systemdUnit])).exitCode === 0
      // An active unit is neither written nor reloaded. A reload under a
      // running earlier build would give it this unit's restart policy, which
      // that build's exit codes do not follow, and any later reload by
      // another program would do the same to a unit written now. The service
      // of this build writes and reloads its unit itself (`refreshUnit`).
      // `--no-reload` keeps enable and disable from reloading implicitly.
      if (!active) {
        // A unit file that no manager loaded would read as a registration, so
        // none is written before the manager answers.
        const manager = await run(MANAGER_ANSWERS)
        if (manager.exitCode !== 0) {
          const { message } = failure("systemctl show-environment", manager)
          throw new AccountServiceInstallationError(platform.files.exists(enabledLink) ? message : `${message}. Nothing was registered, so Flywheel starts its account service when you open a project`)
        }
        const registration = systemdUnit(platform.command, platform.accountHome)
        if (platform.files.read(unit) !== registration) platform.files.write(unit, registration)
        assertOk("systemctl daemon-reload", await run(["systemctl", "--user", "daemon-reload"]))
      }
      if (!enabled) {
        assertOk("systemctl enable", await run(["systemctl", "--user", "enable", "--no-reload", ...(active ? [] : ["--now"]), platform.names.systemdUnit]))
      } else if (!active) {
        assertOk("systemctl start", await run(["systemctl", "--user", "start", platform.names.systemdUnit]))
      }
    },
    async uninstall() {
      // Neither step here stops anything. A stop from inside the unit's own
      // control group would end the process that asked for it, so a
      // transient unit outside that group stops the service. Its stop comes
      // before its reload, so KillMode and TimeoutStopSec still apply to it.
      await run(["systemctl", "--user", "disable", "--no-reload", platform.names.systemdUnit])
      platform.files.remove(unit)
      assertOk("systemd-run", await run(["systemd-run", "--user", "--collect", "--quiet", "--", "/bin/sh", "-c", `systemctl --user stop "$0"; systemctl --user daemon-reload`, platform.names.systemdUnit]))
      log.info("the account service unit was removed; a transient unit stops the service from outside its control group")
    },
    async start() {
      if (!await registered()) return false
      const enabled = await run(["systemctl", "--user", "is-enabled", platform.names.systemdUnit])
      if (enabled.exitCode === 0) {
        assertOk("systemctl start", await run(["systemctl", "--user", "start", platform.names.systemdUnit]))
        return true
      }
      // Only a state systemd names, or a unit that was never enabled, proves
      // that nothing is registered to run. v0.1.7 and earlier left a unit
      // that was never enabled when no manager answered their install. An
      // enabled unit whose manager gives no answer is a failed start.
      if (answered(enabled) && /^(?:disabled|masked|masked-runtime|linked|linked-runtime|not-found|bad)$/m.test(enabled.stdout.trim())) return false
      if (!platform.files.exists(enabledLink)) return false
      throw failure("systemctl is-enabled", enabled, { kind: "user-manager-unanswered" })
    },
  }
}

export function systemdControl(platform: AccountServicePlatform): NonNullable<AccountServiceRegistrationControl["systemd"]> {
  const run = platform.runCommand
  const unit = systemdUnitPath(platform)
  return {
    async refreshUnit() {
      // A unit file that is gone is Process initiation Off's, which removes
      // it before its transient unit stops the service, so a unit systemd
      // still holds can restart the service meanwhile. A file written again
      // here would register the service at the next update.
      if (!platform.files.exists(unit)) {
        log.info("the account service unit file is gone, so Process initiation is off; the service writes no unit")
        return false
      }
      const registration = systemdUnit(platform.command, platform.accountHome)
      if (platform.files.read(unit) !== registration) platform.files.write(unit, registration)
      else {
        const shown = await run(["systemctl", "--user", "show", "-p", "NeedDaemonReload", platform.names.systemdUnit])
        assertOk("systemctl show", shown)
        if (!/^NeedDaemonReload=yes$/m.test(shown.stdout)) return false
      }
      assertOk("systemctl daemon-reload", await run(["systemctl", "--user", "daemon-reload"]))
      log.info("the account service wrote or loaded its current unit; the systemd user manager reloaded it")
      return true
    },
  }
}

/** How long logind gets to answer about lingering, for the reading and for
 *  the enable alike. Neither asks the person anything, so a logind that is
 *  slow to answer leaves lingering as it is rather than hold the
 *  `serve install` that registers the service, whose whole run a first
 *  install bounds. */
const LINGER_TIMEOUT_MS = 2_000

/** logind starts the user manager of an account whose lingering it turned
 *  on after it answers the request: on Ubuntu 24.04 the manager answered 0.5
 *  to 1 s later. The bound covers the wait and its commands together, and
 *  leaves room in the `serve install` run that a first install bounds. Past
 *  it the install goes on, and its first command that needs the manager
 *  fails with the manager's own message. */
const USER_MANAGER_WAIT_MS = 3_000
const USER_MANAGER_POLL_MS = 100

interface SystemdUserLingerStatus {
  /** Absent when logind keeps no record of the account. */
  readonly user?: string
  readonly linger: "yes" | "no"
}

/** logind's answer about the user manager of `uid`: the user's name, and
 *  whether the manager outlives the user's last logout. Copied from
 *  OpenClaw's readSystemdUserLingerStatus (its systemd-linger.ts) and
 *  edited: the command names the uid, and logind names the user in the same
 *  answer, as the account database rather than the environment names the
 *  login home. It runs through the installation's runner. logind keeps a
 *  record of an account only while it has a session or lingers, and refuses
 *  the reading of any other ("User ID 1000 is not logged in or lingering",
 *  systemd 255), which is what a shell with no login session gets: that
 *  refusal is lingering off, with no name. A command that cannot start, such
 *  as a loginctl outside the directories a trusted launch searches, or that
 *  does not answer, answers nothing. */
async function readSystemdUserLingerStatus(run: ServiceCommandRunner, uid: number): Promise<SystemdUserLingerStatus | undefined> {
  let result: ServiceCommandOutput
  try {
    result = await run(["loginctl", "show-user", String(uid), "-p", "Name", "-p", "Linger"], { timeoutMs: LINGER_TIMEOUT_MS })
  } catch {
    // A command that never started proves nothing about lingering.
    return undefined
  }
  if (!answered(result)) return undefined
  if (result.exitCode !== 0) return { linger: "no" }
  const field = (name: string): string | undefined => result.stdout.split("\n").find((entry) => entry.trim().startsWith(`${name}=`))?.trim().slice(name.length + 1)
  const user = field("Name")
  const value = field("Linger")?.toLowerCase()
  return user && (value === "yes" || value === "no") ? { user, linger: value } : undefined
}

/** The name logind states for `uid` while lingering is off for it, so the
 *  user manager, and the account service with it, stops at the user's last
 *  logout. Nothing while lingering is on, when logind does not answer, or
 *  when logind keeps no record of the account and so states no name. */
export async function logindLingerOffFor(run: ServiceCommandRunner, uid: number): Promise<string | undefined> {
  const status = await readSystemdUserLingerStatus(run, uid)
  log.debug("logind lingering read", { linger: status?.linger ?? "no answer" })
  return status?.linger === "no" ? status.user : undefined
}

/** Turns lingering on for `uid` while logind says it is off, so the user
 *  manager, and the account service with it, keeps running after the user's
 *  last logout, such as when the SSH or SSM session of a headless machine
 *  ends. systemd's polkit policy grants a user
 *  `org.freedesktop.login1.set-self-linger` without a password, from any
 *  session or none, so no sudo is needed. `--no-ask-password` keeps a
 *  distribution rule that wants a password from prompting: logind refuses
 *  instead. A refusal, or a logind that does not answer, fails nothing; the
 *  lingering reading then still finds it off and names the command the
 *  person can run. Turning Process initiation off leaves lingering on,
 *  because other services of the account can depend on it. Answers whether
 *  the request turned lingering on, which starts the user manager of an
 *  account with no login session. */
async function keepUserManagerAfterLogout(run: ServiceCommandRunner, uid: number): Promise<"enabled" | "refused" | "no answer" | "unchanged"> {
  const status = await readSystemdUserLingerStatus(run, uid)
  if (status?.linger !== "no") {
    log.debug("logind lingering needs no change", { linger: status?.linger ?? "no answer" })
    return "unchanged"
  }
  let result: ServiceCommandOutput | undefined
  try {
    result = await run(["loginctl", "enable-linger", "--no-ask-password", String(uid)], { timeoutMs: LINGER_TIMEOUT_MS })
  } catch {
    // A loginctl that cannot start is a logind that did not answer.
  }
  const outcome = result === undefined || !answered(result) ? "no answer" : result.exitCode === 0 ? "enabled" : "refused"
  log.info("asked logind to keep the account service running after logout", { outcome, ...(outcome === "refused" ? { exitCode: result?.exitCode } : {}) })
  return outcome
}

/** Waits until the user manager that lingering starts answers, for at most
 *  USER_MANAGER_WAIT_MS. */
async function awaitUserManager(platform: Pick<AccountServicePlatform, "runCommand" | "sleep" | "now">): Promise<void> {
  const started = platform.now()
  for (;;) {
    const remainingMs = USER_MANAGER_WAIT_MS - (platform.now() - started)
    const answer = await platform.runCommand(MANAGER_ANSWERS, { timeoutMs: Math.max(remainingMs, USER_MANAGER_POLL_MS) })
    const elapsedMs = platform.now() - started
    if (answer.exitCode === 0) {
      log.debug("the systemd user manager that lingering started answers", { elapsedMs })
      return
    }
    if (elapsedMs >= USER_MANAGER_WAIT_MS) {
      log.warn("the systemd user manager did not answer after lingering was turned on; the install goes on", { elapsedMs })
      return
    }
    await platform.sleep(USER_MANAGER_POLL_MS)
  }
}
