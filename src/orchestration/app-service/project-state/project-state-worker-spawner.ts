import { createBoundedWorkerSpawner, WorkerRoleAlreadyLive } from "../../../infra/process/workers/bounded-worker-spawner.js"
import type { StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { terminateWorker } from "../../../infra/process/workers/worker-termination.js"
import type { ProjectDirectories } from "../../../infra/platform/files/directory-authorities.js"
import type { StartupReached } from "../../../protocol/runtime/startup-steps.js"
import { installedConversationDeletionFacts } from "../../module-contract/module-catalog.js"
import type { SessionMetadataChange } from "../../session/manager.js"
import { createProjectStateClient, ProjectStateUnavailableError, type ProjectStateClient } from "./project-state-client.js"
import {
  decodeProjectStateClosed,
  decodeProjectStateMessage,
  decodeProjectStateStartupStep,
  type ProjectStateResponseFrame,
  type ProjectStateWorkerInit,
} from "./project-state-protocol.js"
import { isProjectStateRead } from "./project-state-operation.js"
import { startProjectStateReader, type ProjectStateReader } from "./worker/project-state-reader.js"
import type { ProjectStateStandby } from "./project-state-standby.js"

/** One acquisition owns this budget. Close and join its client before acquiring a replacement.
 *  Each acquisition owns the state Worker and the read Worker beside it (ARCH-SUBSTRATE-018).
 *  An acquisition first takes the account service's pre-started Worker, which
 *  spends none of this budget because the standby's own budget counted it. */
export interface ProjectStateWorkerSpawner {
  acquire(): ProjectStateClient
}

export function spawnProjectStateWorker(directories: ProjectDirectories, executionCwd: string, workerUrl: string | URL, onStartupStep?: (reached: StartupReached) => void, standby?: Pick<ProjectStateStandby, "take">, continues = false): ProjectStateWorkerSpawner {
  const spawn = createBoundedWorkerSpawner("project-state")
  const moduleDeletionFacts = installedConversationDeletionFacts()
  let active = false
  const acquire = (): ProjectStateClient => {
    if (active) throw new WorkerRoleAlreadyLive("project-state")
    const worker = standby?.take() ?? spawn(workerUrl, { type: "module" })
    active = true
    // Both request lanes share one ordered port, and the Worker queues each
    // request on the lane it names. A runtime port with a continuous backlog
    // can starve another port: with one port per lane, a burst of control
    // reads held a person's message commit for tens of seconds before the
    // Worker saw it.
    const channel = new MessageChannel()
    const listeners = new Set<(frame: ProjectStateResponseFrame) => boolean>()
    const closeListeners = new Set<(reason: string, cause?: Error) => void>()
    const sessionListeners = new Set<(change: SessionMetadataChange) => void>()
    const storedListeners = new Set<(events: readonly StoredFact[]) => void>()
    const shutdown = Promise.withResolvers<Error | null>()
    let reader: ProjectStateReader | undefined
    let lost = false
    let closeRequested = false
    const sendToState = (encoded: Uint8Array): void => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: MessagePort.postMessage has no target origin
      channel.port1.postMessage(encoded, [encoded.buffer])
    }
    const listen = (event: MessageEvent) => {
      const reached = decodeProjectStateStartupStep(event.data)
      if (reached) {
        onStartupStep?.(reached)
        return
      }
      const message = decodeProjectStateMessage(event.data)
      if (message?.kind === "response") {
        if (!answered(message.frame)) notifyClose("invalid worker response")
        // The state Worker holds the store open once it answers. A reader that
        // opened during its open could fail it with a refused lock.
        if (!lost) reader ??= startProjectStateReader({ projectRoot: directories.projectRoot, stateDir: directories.stateDir, moduleDeletionFacts }, {
          answered,
          failed: (unanswered) => { if (!lost) for (const encoded of unanswered) sendToState(encoded) },
        })
      } else if (message?.kind === "stored") for (const listener of storedListeners) listener(message.events)
      else if (message?.kind === "session-change") for (const listener of sessionListeners) listener(message.change)
      else notifyClose("invalid worker response")
    }
    channel.port1.addEventListener("message", listen)
    channel.port1.start()
    worker.addEventListener("error", (event) => notifyClose(event.message ? `worker error: ${event.message}` : "worker error"), { once: true })
    worker.addEventListener("close", () => notifyClose("worker closed"), { once: true })
    worker.addEventListener("message", (event) => {
      const closed = decodeProjectStateClosed(event.data)
      if (!closed) notifyClose("invalid worker shutdown response")
      else if (closeRequested) shutdown.resolve(closed.error)
      // A close nobody asked for is a start that failed, in its own words.
      else if (closed.error === null) notifyClose("worker closed")
      else notifyClose(closed.error.message, closed.error)
    })
    /** Whether every listener could read the response. */
    function answered(frame: ProjectStateResponseFrame): boolean {
      return [...listeners].every((listener) => listener(frame))
    }
    function notifyClose(reason: string, cause?: Error): void {
      lost = true
      shutdown.resolve(new ProjectStateUnavailableError(reason, cause))
      for (const listener of closeListeners) listener(reason, cause)
      closeListeners.clear()
    }
    const init: ProjectStateWorkerInit = {
      flywheel: "state.init",
      directories,
      executionCwd,
      continues,
      port: channel.port2,
    }
    worker.postMessage(init, [channel.port2])
    return createProjectStateClient({
      send(request, encoded, behindWrite) {
        if (!behindWrite && isProjectStateRead(request.operation) && reader?.read(request.id, encoded)) return
        sendToState(encoded)
      },
      onResponse(listener) {
        listeners.add(listener)
      },
      onClose(listener) {
        closeListeners.add(listener)
      },
      onSessionChange(listener) {
        sessionListeners.add(listener)
        return () => sessionListeners.delete(listener)
      },
      onStored(listener) {
        storedListeners.add(listener)
        return () => { storedListeners.delete(listener) }
      },
      async close() {
        try {
          // The state Worker folds the log into the store as it closes, which
          // needs the last open connection.
          await reader?.close()
          if (!lost) {
            closeRequested = true
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
            worker.postMessage({ flywheel: "state.close" })
            const failure = await shutdown.promise
            if (failure) throw failure
          }
        } finally {
          channel.port1.close()
          sessionListeners.clear()
          storedListeners.clear()
          await terminateWorker(worker)
          active = false
        }
      },
    })
  }
  return { acquire }
}
