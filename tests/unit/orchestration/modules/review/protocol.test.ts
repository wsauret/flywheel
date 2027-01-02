import { expect, test } from "bun:test"
import { join } from "node:path"
import { composeModuleServices } from "../../../../../src/infra/definitions/modules/module-service.js"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createRuntimeEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { createRuntimeUiPatchSequencer } from "../../../../../src/orchestration/app-service/projections/runtime-ui-patch-sequencer.js"
import { recordReview } from "../../../../../src/orchestration/modules/review/facts.js"
import { createReviewProtocol } from "../../../../../src/orchestration/modules/review/protocol.js"
import { createReviewService } from "../../../../../src/orchestration/modules/review/service.js"
import type { RuntimeUiPatch } from "../../../../../src/protocol/runtime/runtime-ui-protocol-types.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { countStateRequests, factsRead } from "../../../../helpers/state-requests.js"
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

  await recordReview(store, sessionId, { type: "review.warning.recorded", payload: { warning: "Recorded by an earlier build" } })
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
  expect(await open(sessionId)).toMatchObject({ ok: true, value: { warnings: [], repositories: [] } })
  enabled = false
  expect((await snapshot()).view).toBeNull()
  expect(await open(sessionId)).toMatchObject({ ok: false, kind: "unavailable" })
  enabled = true
  expect(await snapshot()).toEqual(seen)
})

/** The Review runtime over a real store. Its sessions own no branch, so no totals read starts Git. */
async function totalsRuntime(resources: AsyncDisposableStack, installed = true) {
  const root = temporary("review-totals-")
  const store = createRuntimeEventStore(join(root, "history.sqlite"))
  resources.defer(() => store.close())
  const counter = countStateRequests(asAsyncEventReadSurface(store))
  const manager = fakeManager({ read: async () => ({
    label: "", lastUpdated: "", lifecycleState: "active", executionCwd: root, conversationId: "conversation", kind: "chat", command: "chat",
  }) })
  const live = { enabled: installed }
  const selection = new Set<() => void | Promise<void>>()
  const published: RuntimeUiPatch[] = []
  const bus = createRuntimeUiPatchSequencer()
  const kernel = moduleProcessServices({
    directories: testDirectories(root), projectionReader: counter.reader, sessionManager: manager, eventWriter: store, onStored: store.onStored,
    enabled: () => live.enabled, onSelectionChanged: listener => { selection.add(listener); return () => { selection.delete(listener) } }, onFrontendEvent: () => () => {}, snapshotPosition: bus.snapshotPosition,
    publish(input) {
      const patch = bus.publish(input)
      if (input.payload.kind === "review.totals.changed") published.push(patch)
      return patch
    },
  })
  const instances: (readonly ["review", ReturnType<typeof createReviewService>])[] = []
  let modules = composeModuleServices(instances)
  /** Composition builds the service when the module is first on. */
  const install = () => {
    const service = createReviewService(kernel)
    resources.defer(() => service.dispose())
    service.start()
    instances.push(["review", service])
    modules = composeModuleServices(instances)
    live.enabled = true
    for (const listener of selection) listener()
  }
  if (installed) install()
  const runtime = createReviewProtocol({ ...kernel, manager, modules: { get: handle => modules.get(handle) } })
  resources.defer(() => runtime.dispose())
  const settled = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) }
  const take = async (sessionId: string) => {
    const answer = await runtime.serve.reviewTotalsSnapshot({ type: "reviewTotalsSnapshot", sessionId })
    await settled()
    return answer
  }
  return { store, counter, published, install, settled, take, live }
}

const finished = { type: "review.finished", payload: { packs: [], files: [] } } as const
const none = { files: 0, additions: 0, deletions: 0 }

test("a totals view starts unknown, follows with its first reading, and is the last reading for the next client", async () => {
  await using resources = new AsyncDisposableStack()
  const { take, published, live } = await totalsRuntime(resources)
  expect(await take("chat")).toEqual({ snapshotPosition: 0, totals: null })
  expect(published).toMatchObject([{ cursor: { sessionId: "chat", domain: "review_totals" }, payload: { kind: "review.totals.changed", totals: none } }])
  expect(await take("chat")).toEqual({ snapshotPosition: published[0]?.position ?? -1, totals: none })
  live.enabled = false
  expect((await take("chat")).totals).toBeNull()
})

test("a chat that was open before Review was turned on gets its totals at once", async () => {
  await using resources = new AsyncDisposableStack()
  const { take, published, install, settled } = await totalsRuntime(resources, false)
  expect((await take("chat")).totals).toBeNull()
  install()
  await settled()
  expect(published.map(({ cursor }) => cursor)).toMatchObject([{ sessionId: "chat" }])
})

test("a finished review and a recorded source read only their own shown session again, and a reading costs the same for any number of sessions and any history", async () => {
  const cost = async (sessions: number, history: number) => {
    await using resources = new AsyncDisposableStack()
    const { take, store, counter, settled } = await totalsRuntime(resources)
    for (let i = 0; i < history; i++) await recordReview(store, "chat-0", finished)
    for (let i = 0; i < sessions; i++) await take(`chat-${i}`)
    counter.take()
    const requests = async (change: () => Promise<void>) => {
      await change()
      await settled()
      return counter.take().filter(({ aggregateId }) => aggregateId !== undefined)
    }
    const unseen = await requests(() => recordReview(store, "unseen", finished))
    const source = { id: "one", ownerSessionId: "another", actorSessionId: "chat-0", repositoryId: "repo", label: "Files", commonDir: "/scratch/.git",
      checkout: "/scratch", branch: "main", start: "a", upstream: "a", head: "a", commits: [], published: true }
    return { unseen, finish: await requests(() => recordReview(store, "chat-0", finished)), source: await requests(() => recordReview(store, "chat-0", { type: "review.source.recorded", payload: source })) }
  }
  const small = await cost(2, 1)
  const large = await cost(20, 200)
  expect(small.source.length).toBeGreaterThan(0)
  for (const change of ["finish", "source"] as const) {
    expect(new Set(large[change].map(({ aggregateId }) => aggregateId))).toEqual(new Set(["session:chat-0"]))
    expect(large[change].length).toBe(small[change].length)
    expect(factsRead(large[change])).toBe(factsRead(small[change]))
  }
  expect(large.unseen.length).toBe(small.unseen.length)
})

test("the pushes from before tracking are filled in once, for a chat that a client shows, from its own sessions alone", async () => {
  await using resources = new AsyncDisposableStack()
  const { take, live, store, counter, settled } = await totalsRuntime(resources)
  const fills = (sessionId: string) => store.read({ aggregateId: `session:${sessionId}` }).filter(({ type }) => type === "review.filled").length
  const reads = () => counter.take().flatMap(({ aggregateId }) => aggregateId ?? [])
  await recordReview(store, "hidden", finished)
  await settled()
  expect(fills("hidden")).toBe(0)
  counter.take()
  await take("chat")
  expect(fills("chat")).toBe(1)
  expect(reads().filter(id => id !== "session:chat")).toEqual([])
  await recordReview(store, "chat", finished)
  await settled()
  await take("chat")
  expect(fills("chat")).toBe(1)
  live.enabled = false
  await take("other")
  expect(fills("other")).toBe(0)
})
