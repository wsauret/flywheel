import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import { Log } from "../../../../infra/diagnostics/log.js"
import { durationMs } from "../../../../infra/diagnostics/operation-log.js"
import { embeddedEntrySpecifier, runsThroughBun } from "../../../../infra/platform/cli-subprocess.js"
import { resolveEventStoreDbFile } from "../../../../infra/platform/files/paths.js"
import { createBoundedWorkerSpawner } from "../../../../infra/process/workers/bounded-worker-spawner.js"
import { terminateWorker } from "../../../../infra/process/workers/worker-termination.js"
import { decodeProjectStateClosed, decodeProjectStateMessage, isProjectStateReaderReady, type ProjectStateReadWorkerInit, type ProjectStateResponseFrame } from "../project-state-protocol.js"

/** The one read Worker of a state acquisition. */
export interface ProjectStateReader {
  /** Takes one encoded read, or answers false while the Worker does not
   *  serve: before it opened the store, and for good once it failed. */
  read(id: number, encoded: Uint8Array): boolean
  /** Closes the Worker's connection after the reads it holds, and joins the
   *  Worker's end. A Worker that does not serve yet holds none, so its start
   *  is cut short. Never rejects. */
  close(): Promise<void>
}

/** Starts the read Worker of `projectRoot`, whose store the state Worker
 *  holds open. `answered` takes each response and answers false for one it
 *  cannot read. `failed` takes, once, the encoded reads that a failed Worker
 *  left unanswered. */
export function startProjectStateReader({ projectRoot, moduleDeletionFacts }: Pick<ProjectStateReadWorkerInit, "projectRoot" | "moduleDeletionFacts">, owner: {
  readonly answered: (frame: ProjectStateResponseFrame) => boolean
  readonly failed: (unanswered: readonly Uint8Array[]) => void
}): ProjectStateReader {
  const log = Log.create({ service: "project-state-reader" }).with({ projectRoot })
  const startedAt = performance.now()
  const channel = new MessageChannel()
  /** The bytes of each read that the Worker holds. Its port gets a copy, so
   *  a failure can hand them over. */
  const unanswered = new Map<number, Uint8Array>()
  const ended = Promise.withResolvers<void>()
  let phase: "opening" | "serving" | "closing" | "ended" = "opening"
  let closing: Promise<void> | undefined
  let termination: Promise<void> | undefined
  // The generation budget applies per acquisition: a failed Worker is not
  // replaced, because the state Worker serves the reads until the next one.
  const spawn = createBoundedWorkerSpawner("project-state-reader")
  let worker: Worker
  try {
    worker = spawn(runsThroughBun(process.execPath)
      ? new URL("project-state-read-worker.ts", import.meta.url).href
      : embeddedEntrySpecifier(import.meta.dir, "project-state-read-worker.js"), { type: "module", name: "flywheel-project-state-reader" })
  } catch (error) {
    log.warn("the read Worker could not start; the state Worker serves the reads", { error: errorMessage(error) })
    return { read: () => false, close: async () => {} }
  }

  function end(failure: string | undefined): void {
    if (phase === "ended") return
    const wasClosing = phase === "closing"
    phase = "ended"
    channel.port1.close()
    const reads = [...unanswered.values()]
    unanswered.clear()
    ended.resolve()
    if (wasClosing) {
      if (failure !== undefined) log.warn("the read Worker did not close cleanly", { error: failure })
      return
    }
    log.warn("the read Worker failed; the state Worker serves the reads", { error: failure, unanswered: reads.length })
    termination = terminateWorker(worker)
    owner.failed(reads)
  }

  worker.addEventListener("error", (event) => end(event.message || "worker error"), { once: true })
  worker.addEventListener("close", () => end("worker closed"), { once: true })
  worker.addEventListener("message", (event) => {
    if (isProjectStateReaderReady(event.data)) {
      if (phase !== "opening") return
      phase = "serving"
      log.info("the read Worker serves the project's reads", { durationMs: durationMs(startedAt) })
      return
    }
    const closed = decodeProjectStateClosed(event.data)
    end(closed ? closed.error?.message : "invalid worker message")
  })
  channel.port1.addEventListener("message", (event) => {
    // A closed port still delivers what it already queued, and the state
    // Worker answers those reads now.
    if (phase === "ended") return
    const message = decodeProjectStateMessage(event.data)
    if (message?.kind === "response" && owner.answered(message.frame)) unanswered.delete(message.frame.id)
    else end(decodeProjectStateClosed(event.data)?.error?.message ?? "invalid worker response")
  })
  channel.port1.start()
  worker.postMessage({
    flywheel: "state.read.init", projectRoot, dbFile: resolveEventStoreDbFile(projectRoot),
    moduleDeletionFacts, port: channel.port2,
  } satisfies ProjectStateReadWorkerInit, [channel.port2])

  return {
    read(id, encoded) {
      if (phase !== "serving") return false
      unanswered.set(id, encoded)
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: MessagePort.postMessage has no target origin
      channel.port1.postMessage(encoded)
      return true
    },
    close() {
      closing ??= (async () => {
        if (phase === "opening") {
          phase = "ended"
          channel.port1.close()
        } else if (phase === "serving") {
          phase = "closing"
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
          worker.postMessage({ flywheel: "state.close" })
          await ended.promise
        }
        await (termination ?? terminateWorker(worker))
      })()
      return closing
    },
  }
}
