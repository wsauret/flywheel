import { expect, test } from "bun:test"
import { join } from "node:path"
import { composeModuleServices } from "../../../../../src/infra/definitions/modules/module-service.js"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createRuntimeEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createRuntimeUiPatchSequencer } from "../../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import { recordReview, recordSource } from "../../../../../src/orchestration/modules/review/facts.js"
import { createReviewProtocol } from "../../../../../src/orchestration/modules/review/protocol.js"
import { createReviewService } from "../../../../../src/orchestration/modules/review/service.js"
import type { RuntimeUiPatch } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { moduleProcessServices } from "../../../../helpers/module-kernel.js"
import { fakeManager } from "../../app-service/app-service-doubles.js"

const temporary = temporaryDirectories()

test("a Review cursor publishes only its chat's committed view, without a Git read or an attached runner", async () => {
  const root = temporary("review-protocol-")
  await using resources = new AsyncDisposableStack()
  const store = createRuntimeEventStore(join(root, "history.sqlite"))
  resources.defer(() => store.close())
  const sessionId = "chat"
  const manager = fakeManager({ read: async id => id !== sessionId ? null : {
    label: "", lastUpdated: "", lifecycleState: "active", executionCwd: root,
    conversationId: "conversation", kind: "chat", command: "chat",
  } })
  let enabled = true
  const patches: RuntimeUiPatch[] = []
  const published = Promise.withResolvers<void>()
  const bus = createRuntimeUiPatchSequencer()
  const kernel = moduleProcessServices({
    directories: testDirectories(root), projectionReader: asAsyncEventReadSurface(store),
    sessionManager: manager, eventWriter: store, onStored: store.onStored,
    enabled: () => enabled, onSelectionChanged: () => () => {},
    snapshotPosition: bus.snapshotPosition,
    publish(input) {
      patches.push(bus.publish(input))
      published.resolve()
      return patches.at(-1)
    },
  })
  const service = createReviewService(kernel)
  resources.defer(() => service.dispose())
  const runtime = createReviewProtocol({ ...kernel, manager, modules: composeModuleServices([["review", service]]) })
  resources.defer(() => runtime.dispose())
  const snapshot = () => runtime.serve.reviewSnapshot({ type: "reviewSnapshot", sessionId })
  const open = (id: string) => runtime.serve.reviewFiles({ type: "reviewFiles", sessionId: id, requestId: "same" })

  await recordSource(store, sessionId, "Missing ownership evidence")
  expect((await snapshot()).view?.comments).toEqual([])
  expect(patches).toEqual([])
  await recordReview(store, sessionId, { type: "review.finished", payload: {
    packs: [], files: [{ repositoryId: "repo", path: "index.ts", version: "old", upstream: "base" }],
  } })
  await published.promise
  const seen = await snapshot()
  expect(seen.view?.checkpoint).toBeGreaterThan(0)
  expect(patches).toMatchObject([{ cursor: { sessionId }, position: seen.snapshotPosition, payload: { kind: "review.changed", view: seen.view } }])

  expect(await open("absent")).toMatchObject({ ok: false, kind: "unavailable" })
  const pending = open(sessionId)
  await runtime.mutate["review.cancel"]({ type: "review.cancel", sessionId, requestId: "same" })
  expect(await pending).toMatchObject({ ok: false, kind: "stale" })
  expect(await open(sessionId)).toMatchObject({ ok: true, value: { warnings: expect.arrayContaining(["Missing ownership evidence"]) } })
  enabled = false
  expect((await snapshot()).view).toBeNull()
  expect(await open(sessionId)).toMatchObject({ ok: false, kind: "unavailable" })
  enabled = true
  expect(await snapshot()).toEqual(seen)
})
