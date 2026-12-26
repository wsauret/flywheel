import type { ExecutionEnvironment } from "../agent-runtime/tools/environment/execution-environment.js"
import type { FirstPartyModuleComposition } from "./module-catalog.js"

/** The agent that a launch opens an execution environment for. Its session exists already. */
interface ExecutionEnvironmentLaunch {
  readonly sessionId: string
  readonly projectRoot: string
  readonly executionCwd: string
  /** Aborts when the launch stops, for example because the person stops the workflow while a machine starts. */
  readonly signal?: AbortSignal
}

/** How a module gives an agent another execution environment than the project's computer (ARCH-STRUCTURE-048). At most
 *  one enabled module contributes it. */
export interface ModuleExecutionEnvironments {
  /** Decides once, at the launch, where the agent works: its environment, or undefined for the project's computer. The
   *  agent keeps the environment when the module turns off. The module loads its implementation only for a project that
   *  uses it, because every launch calls this. A rejection fails the launch and never moves the agent. When the
   *  launch's signal aborts, a pending call rejects promptly and leaves nothing running that it started, because the
   *  stopped agent settles only after this call does. */
  open(launch: ExecutionEnvironmentLaunch): Promise<ExecutionEnvironment | undefined>
}

/** The contribution of the enabled modules, or undefined when every agent works on the project's computer. Throws for a
 *  second one, which composition refuses. */
export function executionEnvironmentsFromComposition(composition: Pick<FirstPartyModuleComposition, "contributions">): ModuleExecutionEnvironments | undefined {
  const [environments, ...others] = composition.contributions.flatMap((contribution) => contribution.domain === "executionEnvironments" ? [contribution] : [])
  if (environments && others.length > 0) throw new Error(`Several modules contribute execution environments: ${[environments, ...others].map(({ module }) => module).join(", ")}`)
  return environments?.value
}
