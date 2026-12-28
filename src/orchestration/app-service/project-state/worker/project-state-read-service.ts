import { createStoreReadCounter } from "../../../../infra/diagnostics/store-read-counter.js"
import { resolveEventStoreDbFile } from "../../../../infra/platform/files/paths.js"
import { isStorageFailure } from "../../../../infra/platform/files/system-error.js"
import type { WorkerSelf } from "../../../../infra/process/workers/bun-worker-rpc.js"
import { openReadonlyEventReader } from "../../../../infra/substrate/store/sqlite-event-store.js"
import { readSessionKinds } from "../../../session/metadata/session-kinds.js"
import { reportStoreReads } from "../../../session/persistence/storage/store-read-totals.js"
import { isProjectStateRead } from "../project-state-operation.js"
import { encodeProjectStateClosed, PROJECT_STATE_READER_READY, type ProjectStateReadWorkerInit } from "../project-state-protocol.js"
import { createProjectStateScheduler, runProjectStatePort } from "./project-state-port.js"
import { createProjectStateReads } from "./project-state-reads.js"

/** Serves reads of a project's store from a read-only connection of its own,
 *  one at a time and each from one snapshot. An answer carries no head: a
 *  commit that the snapshot holds can still be on its way to the client. */
export function runProjectStateReadWorker(worker: WorkerSelf, init: ProjectStateReadWorkerInit): Promise<void> {
  return runProjectStatePort(worker, { port: init.port, stateDir: init.stateDir, role: "read" }, async () => {
    const counter = createStoreReadCounter()
    const reader = openReadonlyEventReader(resolveEventStoreDbFile(init.stateDir), { counter })
    const read = createProjectStateReads(reader)
    const scheduler = createProjectStateScheduler(async (operation) => {
      if (!isProjectStateRead(operation)) throw new Error(`the read Worker does not serve ${operation.kind}`)
      try {
        return { result: await reader.snapshot(() => read(operation)) }
      } catch (error) {
        // A fault of this connection can spare the writer's, so the owner
        // hears it on the port ahead of the answer and hands this read, and
        // every other unanswered one, to the state Worker.
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: MessagePort.postMessage has no target origin
        if (isStorageFailure(error)) init.port.postMessage(encodeProjectStateClosed(error))
        throw error
      }
    })
    const report = reportStoreReads({ counter, sessionKinds: (sessionIds) => readSessionKinds(reader, sessionIds, init.moduleDeletionFacts), role: "read", projectRoot: init.projectRoot })
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
    worker.postMessage(PROJECT_STATE_READER_READY)
    return {
      enqueue: scheduler.enqueue,
      async close() {
        await scheduler.close()
        await report.close()
        reader.close()
      },
    }
  })
}
