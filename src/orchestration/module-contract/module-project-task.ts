import { Schema } from "effect"
import type { StartupDirectories } from "../../infra/platform/files/directory-authorities.js"
import type { LauncherScope } from "../../infra/process-supervisor.js"
import type { WorkflowDeps } from "../agent-runtime/runner/workflow-deps.js"

/** Work that an account service of a module needs done where a project's models are, which is its executor
 *  (ARCH-RUNTIME-106). `module` and `task` name the `projectTasks` contribution that does it. */
export const ProjectTaskRequestSchema = Schema.Struct({ module: Schema.NonEmptyString, task: Schema.NonEmptyString, input: Schema.Json })
export type ProjectTaskRequest = typeof ProjectTaskRequestSchema.Type

/** What a task may use of the executor that runs it. */
export interface ProjectTaskServices {
  readonly directories: StartupDirectories
  readonly launcher: Pick<LauncherScope, "spawnOwned">
  /** The model access of the project's default auth profile, as it is at the call. No person watches a task, so a
   *  refused login fails the request and asks nobody. Rejects when the task's signal aborts. */
  readonly models: () => Promise<Pick<WorkflowDeps, "createAgent" | "captureProviderConnection" | "moduleSelection">>
}

/** One task that a module offers its own account service. A task can run again after its executor ended during a run, so
 *  it leaves nothing behind that a repeat cannot meet. `signal` aborts when the caller withdraws the task and when the
 *  executor stops, and when the task takes too long, and the task then settles promptly. The task decodes its input and its caller decodes the answer. */
export interface ModuleProjectTask {
  run(input: Schema.Json, services: ProjectTaskServices, signal: AbortSignal): Promise<Schema.Json>
}
