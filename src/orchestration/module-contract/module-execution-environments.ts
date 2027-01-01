import type { ProjectDirectories } from "../../infra/platform/files/directory-authorities.js"
import type { LauncherScope } from "../../infra/process-supervisor.js"
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../infra/substrate/store/event-store-types.js"
import type { ExecutionEnvironment } from "../agent-runtime/tools/environment/execution-environment.js"
import type { RuntimeConfigOwner } from "../config/runtime-config-owner.js"
import type { BackgroundWorkRegistry } from "../session/control/background-work/background-work.js"
import type { FirstPartyModuleComposition } from "./module-catalog.js"
import type { ParentNotificationDelivery, RepositoryObserver } from "./module-seams.js"

/** The agent that a launch opens an execution environment for, with the facts that decide where it works (PI-CLOUD-005).
 *  Its session exists already. */
export interface ExecutionEnvironmentLaunch {
  /** The main chat owns an on-demand workspace. Report failures of a landing after its last command settles. */
  readonly chat?: { readonly onFailure: (message: string) => void }
  readonly sessionId: string
  readonly projectRoot: string
  readonly executionCwd: string
  /** The session of the earlier attempt that this workflow agent replaces, whose kept changes that did not land it
   *  continues from (ARCH-SESSIONS-059). It reads the store, so only an implementation that needs the answer asks. */
  replacedSession?(): Promise<string | undefined>
  /** The launch names publication, which works in the repository of the project's computer. */
  readonly publishes: boolean
  /** The launching agent stated that the task needs the project's computer (`needs_this_computer`). */
  readonly needsThisComputer: boolean
  /** The agent ran before, so it stays where its first launch placed it. */
  readonly continued: boolean
  /** The agent's run is over, and this open only lands what its session kept. It answers undefined for a session that has
   *  no environment of its own, or whose environment was released as settled, and starts nothing for it. */
  readonly settles?: true
  /** The registry of the agent's managed commands. When an `open` for a `continued` agent settles, it holds each command
   *  of the agent that still runs in its environment, because the agent's restored wait counts them (ARCH-TOOLS-095). */
  commands?(): BackgroundWorkRegistry
  /** The runtime runs headless, with no client. */
  readonly headless: boolean
  /** Whether the agent works where an experiment of its chat was measured, so that it repeats the measurement under other
   *  conditions on another computer. It reads the store, so only an implementation that needs the answer asks. */
  repeatsMeasurement(): Promise<boolean>
  /** States what the agent waits for, such as the start of its environment, as short text for its row, until the next call.
   *  Undefined ends the wait. The environment can call it as long as the agent works in it. An `open` that takes time
   *  calls it at once, because the parent of a subagent goes on only from then. */
  onWait(text: string | undefined): void
  /** Aborts when the launch stops, for example because the person stops the workflow while a machine starts. */
  readonly signal?: AbortSignal
}

/** The launch owner, not the tools, controls when a chat releases its workspace. */
export interface OpenedEnvironment extends ExecutionEnvironment {
  /** Land at a park or loop exit and release the worker when its commands settle. */
  park?(): Promise<void>
}

/** How a module gives an agent another execution environment than the project's computer (ARCH-STRUCTURE-048). At most
 *  one enabled module contributes it. */
export interface ModuleExecutionEnvironments {
  /** Decides once, at the launch, where the agent works: its environment, or undefined for the project's computer. A
   *  session that continues after its environment was released, or in a later runtime, calls this again with the same
   *  `sessionId`, also while the module is off, and gets the environment of its first launch (ARCH-RUNTIME-104). An agent
   *  that waits in this runtime keeps its environment, so its Resume does not call this. Each call that answers an
   *  environment answers an object of its own, whose release speaks only for that call. The module loads its
   *  implementation only for a project that uses it, because every launch calls this. A rejection fails the launch and
   *  never moves the agent. When the launch's signal aborts, a pending call rejects promptly and leaves nothing running
   *  that it started, because the stopped agent settles only after this call does. */
  open(launch: ExecutionEnvironmentLaunch): Promise<OpenedEnvironment | undefined>
  /** Takes over the project's environments in the one runtime that serves the project (ARCH-RUNTIME-101): it finds again
   *  what an earlier runtime left, and lands the work of each agent that ended meanwhile. Called once, before any `open`
   *  there, also while the module is off, because an agent keeps its environment. It answers at once and works in the
   *  background. No other runtime of the project may start or end an environment. */
  serve(project: ServedProject): ServedEnvironments
}

/** A project as the runtime that serves it gives it to the owner of its environments. */
export interface ServedProject {
  readonly repositoryObservers?: () => readonly RepositoryObserver[]
  /** The name of the project that a rename of its folder keeps (`ProjectRecord.address`). */
  readonly addressName: string
  readonly directories: Pick<ProjectDirectories, "projectRoot" | "stateDir" | "userDataRoot">
  readonly projectionReader: AsyncEventStateReadSurface
  readonly eventWriter: AsyncEventWriter
  readonly launcher: Pick<LauncherScope, "spawnOwned">
  readonly config: Pick<RuntimeConfigOwner, "snapshot">
  /** The folder of each installed skill package that is a file on the project's computer. */
  skillPackages(): readonly string[]
  /** Reattach a chat's registry to commands left on its workspace, without resuming its loop. */
  adoptWorkspace?(sessionId: string): Promise<void>
  /** Gives a notice that waits for a parent to its attached runner. */
  readonly deliverNotification: ParentNotificationDelivery
}

interface ServedEnvironments {
  /** Leaves every environment to the next runtime. Called after the agents ended or handed over theirs. */
  dispose(): Promise<void>
}

/** The contribution of the enabled modules, or undefined when every agent works on the project's computer. For a
 *  `continued` session, that of the installed ones, because an agent keeps its environment when the module turns off
 *  (ARCH-STRUCTURE-048). Throws for a second one, which composition refuses. */
export function executionEnvironmentsFromComposition(composition: Pick<FirstPartyModuleComposition, "contributions" | "installedContributions">, continued = false): ModuleExecutionEnvironments | undefined {
  const [environments, ...others] = (continued ? composition.installedContributions : composition.contributions).flatMap((contribution) => contribution.domain === "executionEnvironments" ? [contribution] : [])
  if (environments && others.length > 0) throw new Error(`Several modules contribute execution environments: ${[environments, ...others].map(({ module }) => module).join(", ")}`)
  return environments?.value
}

/** Where a module measures code, whose measurement an agent on another computer could not repeat. */
export interface ModuleMeasurements {
  /** Whether the agent of `sessionId` works in a directory that the module measured for the agent's chat. */
  measuredIn(reader: AsyncEventStateReadSurface, agent: Pick<ExecutionEnvironmentLaunch, "sessionId" | "executionCwd">): Promise<boolean>
}

/** `ExecutionEnvironmentLaunch.repeatsMeasurement` by the enabled modules. */
export async function repeatsMeasurement(composition: Pick<FirstPartyModuleComposition, "contributions">, reader: AsyncEventStateReadSurface, agent: Parameters<ModuleMeasurements["measuredIn"]>[1]): Promise<boolean> {
  const measured = await Promise.all(composition.contributions.flatMap((contribution) => contribution.domain === "measurements" ? [contribution.value.measuredIn(reader, agent)] : []))
  return measured.includes(true)
}
