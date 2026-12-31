import { existsSync } from "node:fs"
import { isAbsolute } from "node:path"

import type { AccountDirectories, StartupDirectories } from "../../infra/platform/files/directory-authorities.js"
import { errorMessage } from "../../infra/diagnostics/error-message.js"
import { Log } from "../../infra/diagnostics/log.js"
import type { AccountServiceInstallation } from "../../orchestration/app-service/account/installation/account-service-platform.js"
import { runtimeCommand } from "../../orchestration/app-service/runtime-executable.js"
import { RESTART_NO_STARTER_REASON, restartLaunchMissingReason } from "../../protocol/client/runtime/copy/service-restart-copy.js"
import { launchAccountRuntime } from "./runtime-attach.js"
import { SERVE_EXIT } from "./serve-contract.js"
import { launchServe } from "./serve-launch.js"

const log = Log.create({ service: "serve" })

/** Why a serving account service stopped. An account home that no longer
 *  exists stops it as `unheld`. */
export type ServeStop = "retired" | "signaled" | "unheld"

/** The exit code a stopped service ends with. A service that retires because
 *  nothing holds it, or because its account home is gone, is not one its
 *  manager keeps running: a client started it, or its home no longer exists. */
export function serveExitCode(stop: ServeStop): number {
  return stop === "unheld" ? SERVE_EXIT.parked : SERVE_EXIT.restart
}

/** The service that a stopping service starts once its address is free.
 *  `ended task` is the scheduled task that runs the stopping service itself,
 *  which Task Scheduler can start again only once this process has ended. */
export type NextService = "own successor" | "registered job" | "ended task" | "none"

/** Decides which service follows a stopping one. A resident service retires
 *  for a newer build or a replacement. launchd and systemd restart one that
 *  they started, and Task Scheduler does not, so on Windows such a service
 *  has its task started again. Nothing restarts any other, such as one in the login home
 *  with Process initiation Off, so that service starts its own successor. A
 *  client-started service in the login home whose registration appeared
 *  hands the lane to the registered job once nothing holds it. */
export function nextService(stop: ServeStop, service: { readonly resident: boolean; readonly startedByManager: boolean; readonly startsRegisteredJob: boolean }, platform: NodeJS.Platform): NextService {
  if (stop === "retired" && service.startedByManager) return platform === "win32" ? "ended task" : "none"
  if (stop === "retired" && service.resident) return "own successor"
  if (stop === "unheld" && service.startsRegisteredJob) return "registered job"
  return "none"
}

/** Why nothing would start a successor once this service retires, which a
 *  person's restart from a client that cannot start a service needs, or
 *  undefined when something does: launchd and systemd restart a service they
 *  started, and a resident service that no manager started, or that Task
 *  Scheduler did, launches the program that `launchRefusal` checks. */
export function restartRefusal(service: { readonly resident: boolean; readonly startedByManager: boolean }, platform: NodeJS.Platform, launchRefusal: () => string | undefined): string | undefined {
  if (nextService("retired", { ...service, startsRegisteredJob: false }, platform) !== "none") return launchRefusal()
  return service.startedByManager ? undefined : RESTART_NO_STARTER_REASON
}

/** Why the program that this service launches to bring its successor could not run,
 *  checked while this service still answers: a path of its command that is
 *  not there, such as an installed launcher that was removed. A successor
 *  that runs and then fails to start is past this check; the client's own
 *  wait for the successor says so. */
export function successorLaunchRefusal(directories: AccountDirectories): string | undefined {
  const missing = runtimeCommand(directories).filter(isAbsolute).find((path) => !existsSync(path))
  return missing === undefined ? undefined : restartLaunchMissingReason(missing)
}

/** Starts the next service once this service's address and hub port are
 *  free. It never throws: a start that fails is recorded, and the next
 *  client starts a service. */
export async function startNextService(next: NextService, start: {
  readonly registration: () => Pick<AccountServiceInstallation, "start">
  readonly successor: () => Promise<void>
  readonly endedTask: () => Promise<void>
}): Promise<void> {
  if (next === "registered job") await startRegisteredJob(start.registration())
  else if (next === "own successor") await start.successor()
  else if (next === "ended task") await start.endedTask()
}

/** Starts the service that follows a resident service that retired, from the
 *  build a start runs now, as a client starts one. */
export async function startSuccessorService(directories: StartupDirectories, allowPersistentProcesses: boolean): Promise<void> {
  try {
    await launchAccountRuntime({ ...directories, allowPersistentProcesses }, () => {}, new AbortController().signal)
    log.info("the retiring account service started its successor, which is listening")
  } catch (error) {
    log.warn("the retiring account service could not start its successor; the next client starts one", { error: errorMessage(error) })
  }
}

/** Has the scheduled task of this retiring service started again once this
 *  process has ended. Task Scheduler ignores a start of a task that still
 *  runs, so the request comes from a process that outlives this one: `serve
 *  ensure`, which asks as a terminal does until a service listens, so the
 *  task stays the lane's one starter (ARCH-RUNTIME-037). */
export async function restartEndedTask(directories: StartupDirectories, allowPersistentProcesses: boolean): Promise<void> {
  try {
    const ensure = await launchServe({ ...directories, allowPersistentProcesses }, ["ensure"])
    ensure.release()
    log.info("the retiring account service left the start of its scheduled task to a process that outlives it", { pid: ensure.pid })
  } catch (error) {
    log.warn("the retiring account service could not have its scheduled task started again; the next client starts it", { error: errorMessage(error) })
  }
}

/** A client-started service in the login home that retires because nothing
 *  holds it hands the lane to the registered job with the one start request
 *  a client makes. A disabled or missing registration starts nothing. */
async function startRegisteredJob(registration: Pick<AccountServiceInstallation, "start">): Promise<void> {
  try {
    log.info(await registration.start()
      ? "the account service released its address and asked the service manager to start the registered job"
      : "the account service released its address; no enabled registration exists, so nothing starts in its place")
  } catch (error) {
    log.warn("the service manager did not start the registered job; the next client asks it again", { error: errorMessage(error) })
  }
}
