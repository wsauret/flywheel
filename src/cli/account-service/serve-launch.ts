import type { StartupDirectories } from "../../infra/platform/files/directory-authorities.js"
import { launchPersistentSubprocess, type PersistentSubprocess } from "../../infra/supervision/persistent/persistent-subprocess.js"
import { runtimeCommand } from "../../orchestration/app-service/runtime-executable.js"

export interface ProjectRuntimeOptions extends StartupDirectories {
  readonly allowPersistentProcesses: boolean
  readonly idleTimeoutSeconds?: number
}

/** Launches `serve` with `operation`, or the service itself with none, from
 *  the build a start runs now. The process outlives this one. */
export function launchServe(options: ProjectRuntimeOptions, operation: readonly string[]): Promise<PersistentSubprocess> {
  return launchPersistentSubprocess([
    ...runtimeCommand(options),
    ...(options.allowPersistentProcesses ? ["--allow-persistent-processes"] : []),
    "serve",
    ...operation,
  ], {
    cwd: options.executionCwd,
    env: {
      ...process.env,
      HOME: options.accountHome,
      ...(options.idleTimeoutSeconds === undefined ? {} : { FLYWHEEL_PROJECT_IDLE_TIMEOUT_SECONDS: String(options.idleTimeoutSeconds) }),
    },
    selfManaged: true,
    // The service serves every client of the account, so it must outlive
    // this process, also when an editor ends the job it holds this client
    // in. An operation that starts the service for this process must too.
    outsideJobs: true,
  })
}
