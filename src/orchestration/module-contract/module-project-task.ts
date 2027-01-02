import { Schema } from "effect"
import type { StartupDirectories } from "../../infra/platform/files/directory-authorities.js"
import type { LauncherScope } from "../../infra/process-supervisor.js"
import type { CodeNamespace } from "./module-seams.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../infra/substrate/store/event-store-types.js"
import type { WorkflowDeps } from "../agent-runtime/runner/workflow-deps.js"

/** Work that an account service of a module needs done where a project's models are, which is its executor
 *  (ARCH-RUNTIME-106). `module` and `task` name the `projectTasks` contribution that does it. */
export const ProjectTaskRequestSchema = Schema.Struct({ module: Schema.NonEmptyString, task: Schema.NonEmptyString, input: Schema.Json })
export type ProjectTaskRequest = typeof ProjectTaskRequestSchema.Type

/** Read-only evidence. A task has no access to the services that supply it. */
export interface ProjectGuidance {
  readonly instructions: string | undefined
  readonly skills: string
  readonly packages: readonly (readonly [id: string, digest: string])[]
  readonly namespaces: readonly Pick<CodeNamespace, "name" | "description">[]
  memory(): string | null
  /** Reads a listed skill or one declared text resource. A withheld or unreadable resource returns undefined. */
  readSkill(id: string, path?: string): string | undefined
}

/** What a task may use of the executor that runs it. */
export interface ProjectTaskServices {
  readonly directories: StartupDirectories
  readonly launcher: Pick<LauncherScope, "spawnOwned">
  /** Refresh definitions before a decision. A background comparison can use the last published revision. */
  readonly guidance: (withhold: (path: string) => boolean, mode?: "refresh" | "published") => Promise<ProjectGuidance>
  /** The model access of the auth profile of `sessionId`, or of the project's default one without it, as it is at the
   *  call. No person watches a task, so a refused login fails the request and asks nobody. Rejects when the task's
   *  signal aborts. */
  readonly models: (sessionId?: string) => Promise<Pick<WorkflowDeps, "createAgent" | "captureProviderConnection" | "moduleSelection">>
  /** The project's store, which records and charges the model requests that a task makes for a session. */
  readonly accounting: { readonly reader: AsyncEventStateReadSurface; readonly writer: AsyncEventWriter }
}

/** One task that a module offers its own account service. A task can run again after its executor ended during a run, so
 *  it leaves nothing behind that a repeat cannot meet. `signal` aborts when the caller withdraws the task and when the
 *  executor stops, and when the task takes too long, and the task then settles promptly. The task decodes its input and its caller decodes the answer. */
export interface ModuleProjectTask {
  run(input: Schema.Json, services: ProjectTaskServices, signal: AbortSignal): Promise<Schema.Json>
}
