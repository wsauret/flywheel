import { assembleRuntimeChatKernel, type RuntimeChatKernel } from "../../supervisor/runtime-chat-kernel.js"
import { createProjectExecutionState } from "../../project-state/project-execution-state.js"
import type { ProjectStateClient } from "../../project-state/project-state-client.js"
import { assembleProjectRuntime, type RuntimeComposition, type RuntimeCompositionOptions } from "./project-execution-runtime.js"
import type { RuntimeOwnership } from "../../runtime/runtime-ownership.js"
import { runningFoldCodeIdentity } from "../../../../infra/update/distribution/running-build.js"
import { resolveProjectionFoldCacheDbFile } from "../../../../infra/platform/files/paths.js"
import type { ProjectDirectories } from "../../../../infra/platform/files/directory-authorities.js"
import { attachProjectionFoldCache, openProjectionFoldCache, writesOnWorker } from "../../../../infra/substrate/projection/projection-fold-cache.js"
import { usageAuthorityOnWorker } from "../../../../infra/providers/llm/usage/usage-authority-host.js"

/** Composes execution over state-worker authority without acquiring its generation.
 * The caller keeps state alive until disposal completes. No startup maintenance
 * or public protocol listener is started here: the account owns both. */
export async function createProjectExecutionRuntime(
  options: RuntimeCompositionOptions & {
    readonly state: ProjectStateClient
    /** The account process whose state Worker serves `state`. */
    readonly accountPid: number
    readonly addressName: string
  },
): Promise<RuntimeComposition> {
  const { settleRecovery, recoverOrphanedRuns } = options.state.sessions
  return await assembleProjectRuntime({ ...options, served: { settleRecovery, recoverOrphanedRuns, addressName: options.addressName }, usageAuthorityHost: usageAuthorityOnWorker }, (scope, backgroundLane) =>
    createProjectExecutionKernel(options, options.state, options.accountPid, scope, backgroundLane))
}

/** Owns only the executor's reader, write queue, runner pool, and projections. */
async function createProjectExecutionKernel(
  project: Pick<ProjectDirectories, "projectRoot" | "stateDir" | "userDataRoot">,
  state: ProjectStateClient,
  accountPid: number,
  scope: RuntimeOwnership,
  backgroundLane: import("../../background/runtime-background-lane.js").RuntimeBackgroundLane,
): Promise<RuntimeChatKernel> {
  const execution = await createProjectExecutionState(state)
  const runtime = scope.own("event-store-runtime", execution.eventStoreRuntime, (owned) => owned.dispose())
  scope.own("event-store-writer-lane", execution.writerLane, async (lane) => {
    const result = await lane.dispose()
    if (result.kind === "failed") throw new Error(`execution writer lane drain failed: ${result.error.message}`)
  })
  // A process whose code cannot be named, such as a live checkout, reuses
  // only the versioned folds, whose owners state each change of format.
  const cache = scope.own("projection-fold-cache", openProjectionFoldCache(resolveProjectionFoldCacheDbFile(project.stateDir), runningFoldCodeIdentity(), {}, writesOnWorker), (owned) => owned.close())
  // Closed first, so no fold is saved while the runtime shuts down.
  scope.shutdown("projection-fold-cache", "stop-runners")
  attachProjectionFoldCache([state, execution.eventStore], cache, "executor")
  return await assembleRuntimeChatKernel(project, scope, backgroundLane, {
    runtime,
    eventReader: execution.eventReader,
    projectionReader: state,
    eventStore: execution.eventStore,
    eventWriter: execution.eventWriter,
    manager: execution.sessionManager,
    // The state Worker's session manager writes the owner records, so they name the account.
    sessionOwnerPid: accountPid,
    stateReleaseResources: ["event-store-runtime"],
    served: true,
  })
}
