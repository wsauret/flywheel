import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { DebugLog, type DebugLogRecordInput } from "../../../../src/infra/diagnostics/debug-log.js"
import { Log } from "../../../../src/infra/diagnostics/log.js"
import * as crashPolicy from "../../../../src/infra/process/crash-policy.js"
import { runRuntimeBackgroundWorker, type RuntimeBackgroundWorkerInit } from "../../../../src/orchestration/app-service/background/runtime-background-worker.js"
import { createProcessBackgroundClient } from "../../../../src/orchestration/app-service/background/worker-background-client.js"
import type { ProjectStateReadWorkerInit, ProjectStateWorkerInit } from "../../../../src/orchestration/app-service/project-state/project-state-protocol.js"
import { spawnProjectStateWorker } from "../../../../src/orchestration/app-service/project-state/project-state-worker-spawner.js"
import { runProjectStateReadWorker } from "../../../../src/orchestration/app-service/project-state/worker/project-state-read-service.js"
import { runProjectStateWorker } from "../../../../src/orchestration/app-service/project-state/worker/project-state-worker.js"
import { buildSessionMetadataAppend } from "../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import { buildSessionCreatedFact } from "../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { temporaryDirectories, testDirectories } from "../../../helpers/directories.js"
import { InThreadWorker } from "../../../helpers/in-thread-worker.js"

const temporary = temporaryDirectories()
const RealWorker = globalThis.Worker

/** The real state, read, and background Worker entries on this thread. The first message selects the role, as in the shipped
 *  entry, and starts it without a clone, because the message of the state and the read role holds a port that only a
 *  transfer can carry. */
class InThreadRuntimeWorker extends InThreadWorker {
  override postMessage(message: ProjectStateWorkerInit | ProjectStateReadWorkerInit | RuntimeBackgroundWorkerInit | { readonly flywheel: "state.close" } | unknown[]): void {
    const control = Array.isArray(message) ? undefined : message
    if (control?.flywheel === "state.init") void runProjectStateWorker(this.self, control)
    else if (control?.flywheel === "state.read.init") void runProjectStateReadWorker(this.self, control).then(() => { readsServed.resolve() })
    else if (control?.flywheel === "background.init") void runRuntimeBackgroundWorker(this.self, control)
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- boundary: Bun Worker.postMessage has no target origin
    else super.postMessage(message)
  }
}

/** Resolves once the read Worker of the running test holds the store open. */
let readsServed = Promise.withResolvers<void>()

beforeEach(() => {
  readsServed = Promise.withResolvers()
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: InThreadRuntimeWorker })
})
afterEach(() => { Object.defineProperty(globalThis, "Worker", { configurable: true, value: RealWorker }) })

/** A project with one chat, its state Worker, and the read records that its Workers wrote. Disposal closes every Worker. */
async function openedProject() {
  await using setup = new AsyncDisposableStack()
  const records: DebugLogRecordInput[] = []
  setup.use(spyOn(DebugLog, "record").mockImplementation((input) => { if (input.type === "event_store.reads.counted") records.push(input) }))
  setup.use(spyOn(Log, "init").mockResolvedValue(undefined))
  setup.use(spyOn(Log, "closeGlobal").mockResolvedValue(undefined))
  setup.use(spyOn(crashPolicy, "installCrashPolicy").mockImplementation(() => {}))
  const directories = testDirectories(temporary("store-read-owners-"))
  const { projectRoot } = directories
  const state = setup.adopt(spawnProjectStateWorker(directories, projectRoot, "worker.ts").acquire(), (client) => client.close())
  await state.writer.append(buildSessionMetadataAppend("chat-1", buildSessionCreatedFact({
    kind: "chat", command: "chat", conversationId: "chat-1", label: "chat", lifecycleState: "inactive", executionCwd: projectRoot, lastUpdated: "2026-01-01T00:00:00.000Z",
  })))
  const cleanup = setup.move()
  return {
    projectRoot, records, state,
    openHistory(placement: { readonly rebuildsSummaries: boolean; readonly countsReads?: boolean }) {
      const client = cleanup.adopt(createProcessBackgroundClient({ workerUrl: "worker.ts", logHome: { stateDir: directories.stateDir }, ...placement }), (owner) => owner.dispose())
      return cleanup.adopt(client.acquire(directories), (project) => project.close())
    },
    [Symbol.asyncDispose]: () => cleanup.disposeAsync(),
  }
}

test("the state Worker, the read Worker, and the account's history Worker each report the rows they read when their project closes", async () => {
  await using project = await openedProject()
  const { projectRoot, records, state } = project
  await readsServed.promise
  // The ready message of the read Worker arrives on a later task.
  await Bun.sleep(1)
  await state.readSlice({ aggregateId: "session:chat-1" })
  await state.sessions.listMetadata()
  const history = project.openHistory({ rebuildsSummaries: true, countsReads: true })
  expect((await history.snapshot()).rows).toHaveLength(1)
  expect(records).toEqual([])

  await history.close()
  expect(records).toMatchObject([{ payload: { role: "history", projectRoot, kinds: { workspace: { families: { "session.created": {} } } } } }])
  await state.close()
  expect(records.slice(1)).toMatchObject([
    { payload: { role: "read", projectRoot, kinds: { chat: { families: { "session.created": {} } } } } },
    { payload: { role: "state", projectRoot, kinds: { workspace: { families: { "session.created": {} } } } } },
  ])
})

test("the background Worker of an executor or of a headless run reports no reads", async () => {
  await using project = await openedProject()
  const background = project.openHistory({ rebuildsSummaries: false })
  expect((await background.snapshot()).rows).toHaveLength(1)
  await background.close()
  expect(project.records).toEqual([])
})
