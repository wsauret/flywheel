import type { Schema } from "effect"
import { Log } from "../../../infra/diagnostics/log.js"
import type { ProjectGuidanceSources } from "../../agent-runtime/request/prompt/project-guidance.js"
import type { FirstPartyModuleSnapshot } from "../../module-contract/module-catalog.js"
import type { ProjectTaskRequest, ProjectTaskServices } from "../../module-contract/module-project-task.js"
import type { DefinitionRootWatch } from "../definitions/definition-root-watcher.js"
import { ProjectExecutionStopping } from "./project-execution-channel.js"

const log = Log.create({ service: "project-tasks" })

/** How long one task may take. Nobody watches a task, so nobody would stop one whose provider stalls. */
const TASK_LIMIT_MINUTES = 30

/** What the executor gives its tasks. A task's own signal also ends the preparation of its model access. */
interface ProjectTaskHost extends Omit<ProjectTaskServices, "models" | "guidance"> {
  readonly reload: DefinitionRootWatch["reloadNow"]
  readonly context: () => ProjectGuidanceSources
  readonly models: (signal: AbortSignal, sessionId?: string) => ReturnType<ProjectTaskServices["models"]>
}

/** The tasks that account services of modules run in this executor (ARCH-RUNTIME-106). */
export interface ProjectTasks {
  /** Rejects with `ProjectExecutionStopping` when the executor's stop cut the task, so the account runs it again in the
   *  next executor, and with a reason for a person when the task took longer than its limit. */
  run(request: ProjectTaskRequest, signal: AbortSignal): Promise<Schema.Json>
  /** Whether a task runs now. No session shows it, so it holds the project open. */
  running(): boolean
  /** Aborts every task and refuses each later one. */
  stop(): void
  /** Settles when no task runs any more. */
  settled(): Promise<void>
}

export function createProjectTasks(moduleSelection: FirstPartyModuleSnapshot, host: ProjectTaskHost): ProjectTasks {
  const stop = new AbortController()
  const runs = new Set<Promise<Schema.Json>>()
  return {
    async run({ module, task, input }, signal) {
      if (stop.signal.aborted) throw new ProjectExecutionStopping()
      const found = moduleSelection().contributions.find((contribution) => contribution.domain === "projectTasks" && contribution.module === module && contribution.id === task)
      if (found?.domain !== "projectTasks") throw new Error(`The ${module} module is off for this project.`)
      const limit = new AbortController()
      const timer = setTimeout(() => {
        log.warn("project task stopped at its time limit", { module, task, limitMinutes: TASK_LIMIT_MINUTES })
        limit.abort(new Error(`The work did not finish within ${TASK_LIMIT_MINUTES} minutes, so Flywheel stopped it.`))
      }, TASK_LIMIT_MINUTES * 60_000)
      const ends = AbortSignal.any([stop.signal, signal, limit.signal])
      const run = found.value.run(input, {
        directories: host.directories, launcher: host.launcher, accounting: host.accounting, models: (sessionId) => host.models(ends, sessionId),
        async guidance(withhold, mode = "refresh") {
          const { projectGuidance } = await import("../../agent-runtime/request/prompt/project-guidance.js")
          // An explicit build can beat the file watcher after a skill installation.
          if (mode === "refresh") await host.reload()
          ends.throwIfAborted()
          return projectGuidance(host.directories, moduleSelection(), host.context(), withhold)
        },
      }, ends)
      runs.add(run)
      try {
        return await run
      } catch (error) {
        throw ends.aborted ? ends.reason : error
      } finally {
        clearTimeout(timer)
        runs.delete(run)
      }
    },
    running: () => runs.size > 0,
    stop() { stop.abort(new ProjectExecutionStopping()) },
    settled: async () => { await Promise.allSettled(runs) },
  }
}
