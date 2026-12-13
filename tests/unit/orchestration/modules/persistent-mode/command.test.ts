import { afterEach, beforeEach, expect, test } from "bun:test"
import { EventStoreWriterService } from "../../../../../src/infra/substrate/store/event-store-effect.js"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createCommandInvokeService } from "../../../../../src/orchestration/app-service/definitions/commands/command-invoke-service.js"
import { createPersistentProjection } from "../../../../../src/orchestration/modules/persistent-mode/state.js"
import { ConversationTreeStorage } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-storage.js"
import { parseSessionFact } from "../../../../../src/orchestration/session/persistence/session-fact-registry.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, mockRunner, supervisorWithRunner, type SupervisorTestContext } from "../../../../fixtures/runtime-supervisor-fixtures.js"
import { testDirectories } from "../../../../helpers/directories.js"
import { testCapabilityModules } from "../../../../helpers/request-tool-surface.js"
import { countStateRequests, factsRead } from "../../../../helpers/state-requests.js"

let ctx: SupervisorTestContext
beforeEach(() => { ctx = createSupervisorTestContext() })
afterEach(async () => { await disposeSupervisorTestContext(ctx) })

function commands(eventWriter = ctx.runtime.runSync(EventStoreWriterService)) {
  const requests: string[] = []
  const supervisor = supervisorWithRunner(ctx, async ({ sessionId }) => mockRunner(sessionId, {
    requestWithContext: () => { requests.push(sessionId); return true },
  }))
  const { invoke } = createCommandInvokeService({
    catalog: { snapshot: () => ({ revision: 1, builtInCommands: [], offCommands: [] }) },
    availability: { snapshot: () => { throw new Error("/persistent starts no method") } },
    moduleSelection: testCapabilityModules,
    manager: ctx.manager,
    sessionStore: ctx.sessionStore,
    supervisor,
    projectionReader: asAsyncEventReadSurface(ctx.store),
    eventWriter,
    directories: testDirectories(ctx.baseDir),
    authDirectory: () => ctx.baseDir,
  })
  return {
    requests,
    supervisor,
    run: (sessionId?: string, argument?: string) => invoke({
      type: "command.invoke", revision: 1, id: "persistent",
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(argument === undefined ? {} : { argument }),
    }),
  }
}

test("/persistent reports and changes only this chat without starting a turn", async () => {
  const { run, requests, supervisor } = commands()
  try {
    const chat = await supervisor.openSessionRuntime()
    const changes = () => ctx.store.read({ aggregateId: `session:${chat}`, types: ["persistent.mode.changed"] }).map((fact) => fact.payload)
    expect(await run(chat)).toMatchObject({ kind: "message", message: expect.stringMatching(/Auto.*\/persistent auto.*on.*off/) })
    expect(await run()).toMatchObject({ kind: "unavailable", message: expect.stringContaining("chat") })
    expect(await run(chat, "auto")).toMatchObject({ kind: "message" })
    expect(changes()).toEqual([])
    const results = await Promise.all([run(chat, "on"), run(chat, "on")])
    for (const result of results) expect(result).toMatchObject({ kind: "message", message: expect.stringContaining("On") })
    expect(await run(chat, "on off")).toMatchObject({ kind: "warning", message: expect.stringMatching(/On.*\/persistent auto.*on.*off/) })
    const source = await ctx.manager.read(chat)
    if (source?.kind !== "chat") throw new Error("Expected a chat")
    const tree = await ConversationTreeStorage.open({
      conversationId: source.conversationId, sessionId: chat,
      store: asAsyncEventReadSurface(ctx.store), writer: asAsyncEventWriter(ctx.store),
    })
    try {
      await tree.appendEntry({
        kind: "message", id: "question", parentId: null, timestamp: new Date().toISOString(),
        message: { kind: "user", content: "Copied question" },
      })
    } finally { tree.dispose() }
    const fork = await supervisor.forkSession(chat)
    expect(await run(fork)).toMatchObject({ kind: "message", message: expect.stringContaining("Auto") })
    await run(fork, "off")
    expect(await run(chat)).toMatchObject({ kind: "message", message: expect.stringContaining("On") })
    expect(await run(chat, "off")).toMatchObject({ kind: "message", message: expect.stringContaining("Off") })
    expect(await run(chat, "auto")).toMatchObject({ kind: "message", message: expect.stringContaining("Auto") })
    expect(changes()).toEqual([{ mode: "on" }, { mode: "off" }, { mode: "auto" }])
    expect(requests).toEqual([])
  } finally {
    await supervisor.disposeAll()
  }
})

test("a failed write warns and keeps the previous choice", async () => {
  const { run, supervisor } = commands({
    ...ctx.runtime.runSync(EventStoreWriterService),
    append: async () => { throw new Error("No space left") },
  })
  try {
    const chat = await ctx.manager.createChat({ name: "Full disk" })
    expect(await run(chat, "on")).toEqual({ kind: "warning", message: "No space left" })
    expect(await run(chat)).toMatchObject({ kind: "message", message: expect.stringContaining("Auto") })
  } finally {
    await supervisor.disposeAll()
  }
})

test("the session write gate refuses unknown modes and extra fields", () => {
  const fact = { type: "persistent.mode.changed", version: 1, actor: "flywheel" }
  expect(() => parseSessionFact({ ...fact, payload: { mode: "toggle" } })).toThrow()
  expect(() => parseSessionFact({ ...fact, payload: { mode: "on", active: true } })).toThrow()
})

test("a reopened chat reads its latest choice and advances once per change", async () => {
  const change = (mode: string) => ({
    aggregateId: "session:chat", type: "persistent.mode.changed", version: 1, timestamp: Date.now(),
    actor: "flywheel", sessionId: "chat", payload: { mode },
  })
  await ctx.store.appendBatch(Array.from({ length: 80 }, (_, i) => change(i % 2 === 0 ? "on" : "off")))
  const counter = countStateRequests(asAsyncEventReadSurface(ctx.store))
  const replay = () => createPersistentProjection(counter.reader, "chat").replay()
  expect(await replay()).toBe("off")
  expect(factsRead(counter.take())).toBe(0)
  const costs: number[] = []
  for (const mode of ["auto", "on", "off"] as const) {
    await ctx.store.append(change(mode))
    expect(await replay()).toBe(mode)
    const requests = counter.take()
    expect(factsRead(requests)).toBe(1)
    costs.push(requests.length)
  }
  expect(new Set(costs).size).toBe(1)
})
