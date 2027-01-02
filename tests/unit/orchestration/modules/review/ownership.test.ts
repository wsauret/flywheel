import { expect, test } from "bun:test"
import { join } from "node:path"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createRuntimeEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { recordReview } from "../../../../../src/orchestration/modules/review/facts.js"
import { createReviewService } from "../../../../../src/orchestration/modules/review/service.js"
import { temporaryDirectories, testDirectories } from "../../../../helpers/directories.js"
import { moduleProcessServices } from "../../../../helpers/module-kernel.js"
import { createBashDefinition } from "../../../../../src/orchestration/agent-runtime/tools/bash/bash.js"
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js"
import { capabilityAccessHolding, makeContext } from "../../agent-runtime/tools/_fixtures.js"
import { bashExecution, commandOutputOps, dispatchTool, makeMockOwnedProcess, ownedSpawnProbe, type OwnedExit } from "../../agent-runtime/tools/bash/_bash-fixtures.js"

const temporary = temporaryDirectories()

test("a background add belongs to the caller and its resolved folder, only on process exit", async () => {
  const exit = Promise.withResolvers<OwnedExit>()
  const events: string[] = []
  const ended = Promise.withResolvers<void>()
  const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => ended.resolve() })
  const tool = createBashDefinition({ ...bashExecution(registry), operations: commandOutputOps("") })
  const root = temporary("capture-")
  const context = makeContext({
    executionCwd: root, sessionId: "child", scratchDir: root,
    capabilityAccess: capabilityAccessHolding(["background-commands"]),
    spawnOwned: ownedSpawnProbe(() => makeMockOwnedProcess({ exited: exit.promise })).spawnOwned,
    repositoryObservers: () => [{
      checkout: async ({ sessionId, cwd }) => {
        events.push(sessionId, cwd)
        return async code => { events.push(`exit ${code}`) }
      },
    }],
  })
  try {
    const result = await dispatchTool(tool, { command: "git worktree add -b task ../task", cwd: "nested", background: true }, context)
    expect(result.details).toMatchObject({ background: true })
    expect(events).toEqual(["child", join(root, "nested")])
  } finally {
    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" })
    await ended.promise
  }
  expect(events.at(-1)).toBe("exit 0")
})

test("a new chat reads its changes while the history of another chat is still filled in", async () => {
  const root = temporary("review-fill-")
  await using resources = new AsyncDisposableStack()
  const store = createRuntimeEventStore(join(root, "history.sqlite"))
  resources.defer(() => store.close())
  const reader = asAsyncEventReadSurface(store)
  const held = Promise.withResolvers<void>()
  const reached = Promise.withResolvers<void>()
  const service = createReviewService(moduleProcessServices({
    directories: testDirectories(root), eventWriter: store, onSelectionChanged: () => () => {},
    projectionReader: { ...reader, async readPage(query, ...rest) {
      if (query.types?.includes("tool.input.completed") && query.aggregateIds?.includes("session:old")) {
        reached.resolve()
        await held.promise
      }
      return reader.readPage(query, ...rest)
    } },
  }))
  resources.defer(() => service.dispose())
  const { signal } = new AbortController()
  await recordReview(store, "old", { type: "review.warning.recorded", payload: { warning: "Recorded by an earlier build" } })
  const old = service.historyOf("old", signal)
  await reached.promise
  expect((await service.historyOf("new", signal)).filled).toBe(true)
  held.resolve()
  expect((await old).filled).toBe(true)
})