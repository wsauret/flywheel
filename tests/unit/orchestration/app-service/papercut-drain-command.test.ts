import { describe, expect, test } from "bun:test"

import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types.js"
import { EventStoreWriterService } from "../../../../src/infra/substrate/store/event-store-effect.js"
import { createCommandInvokeService } from "../../../../src/orchestration/app-service/definitions/commands/command-invoke-service.js"
import type { RuntimeSupervisor } from "../../../../src/orchestration/app-service/supervisor/runtime-supervisor-types.js"
import { buildPapercutDrain } from "../../../../src/orchestration/modules/papercuts/drain.js"
import { testDirectories } from "../../../helpers/directories.js"
import { testCapabilityModules } from "../../../helpers/request-tool-surface.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, mockRunner, supervisorWithRunner, type SupervisorTestContext } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { isOneOf } from "../../../../src/infra/guards/is-one-of.js"

/** `/papercuts` as a client invokes it: through the runtime command service
 *  over a real supervisor, so the module handler's prompt and system line
 *  reach the session by the kernel primitives alone. */
function papercutsCommand(ctx: SupervisorTestContext, supervisor: RuntimeSupervisor, sessionId: string, argument?: string) {
  const { invoke } = createCommandInvokeService({
    catalog: { snapshot: () => ({ revision: 1, builtInCommands: [], offCommands: [] }) },
    availability: { snapshot: () => { throw new Error("/papercuts starts no method") } },
    moduleSelection: testCapabilityModules,
    manager: ctx.manager,
    sessionStore: ctx.sessionStore,
    supervisor,
    projectionReader: asAsyncEventReadSurface(ctx.store),
    eventWriter: ctx.runtime.runSync(EventStoreWriterService),
    directories: testDirectories(ctx.baseDir),
    authDirectory: () => ctx.baseDir,
    switchFast: async () => { throw new Error("this command switches no speed") },
  })
  return invoke({ type: "command.invoke", id: "papercuts", revision: 1, sessionId, ...(argument === undefined ? {} : { argument }) })
}

const allOn = async () => () => true

function recorded(sessionId: string, observation: string, parentToolUseId?: string) {
  return {
    aggregateId: `session:${sessionId}`,
    type: "papercut.recorded",
    version: 1,
    timestamp: Date.now(),
    actor: "agent",
    sessionId,
    payload: {
      observation,
      category: "defect",
      conversationId: `conversation-${sessionId}`,
      modelRequestId: `request-${sessionId}`,
      toolUseId: `tool-${sessionId}`,
      ...(parentToolUseId ? { parentToolUseId } : {}),
    },
  }
}

describe("papercut drain command", () => {
  test("rejects the complete survey when the selected attempt has no capacity and never truncates", async () => {
    const ctx = createSupervisorTestContext()
    try {
      await ctx.store.append(recorded("owner", "x".repeat(8_000)))
      await ctx.store.append({ aggregateId: "session:drain-session", type: "model.context.measured", version: 1, timestamp: Date.now(), actor: "provider", sessionId: "drain-session", payload: { promptTokens: 90, contextWindow: 100 } })
      const result = await buildPapercutDrain(asAsyncEventReadSurface(ctx.store), "drain-session", allOn)
      expect(result.kind).toBe("over-capacity")
      if (result.kind !== "over-capacity") throw new Error("expected capacity outcome")
      expect(result.message).toContain("new session")
    } finally {
      await disposeSupervisorTestContext(ctx)
    }
  })

  test("the default invocation starts no turn until live records arrive, then sends one ordered, attributed backlog privately", async () => {
    const ctx = createSupervisorTestContext()
    const requests: unknown[][] = []
    const supervisor = supervisorWithRunner(ctx, async ({ sessionId }) => mockRunner(sessionId, { requestWithContext: (...args: unknown[]) => { requests.push(args); return true } }))
    try {
      const sessionId = await supervisor.openSessionRuntime()
      const item = await ctx.store.append(recorded("owner", "Disposed observation"))
      await ctx.store.append({ aggregateId: "project:papercuts", type: "papercut.disposed", version: 1, timestamp: Date.now(), actor: "agent", sessionId, payload: { recordedFactId: item.id, disposition: "dismissed", disposingSessionId: sessionId } })
      expect(await papercutsCommand(ctx, supervisor, sessionId)).toEqual({ kind: "none" })
      expect(requests).toEqual([])
      const entry = ctx.sessionStore.get(sessionId)
      expect(entry?.kind === "chat" ? entry.outputBlocks().map((block) => block.kind === "system" ? block.message : block.kind) : []).toEqual(["No live project papercuts to drain."])

      const first = await ctx.store.append(recorded("owner-1", "First observation", "parent-1"))
      const second = await ctx.store.append(recorded("owner-2", "Second observation"))
      expect(await papercutsCommand(ctx, supervisor, sessionId)).toEqual({ kind: "none" })
      expect(requests).toHaveLength(1)
      expect(requests[0]?.[0]).toEqual({ text: "Run the project papercut campaign.", invocation: { label: "/papercuts" } })
      const context = String(requests[0]?.[1])
      expect(context.split("\n").slice(-2).map((line) => JSON.parse(line))).toEqual([
        { id: first.id, category: "defect", observation: "First observation", source: { session: "owner-1", conversation: "conversation-owner-1", request: "request-owner-1", tool: "tool-owner-1", parent: "parent-1" } },
        { id: second.id, category: "defect", observation: "Second observation", source: { session: "owner-2", conversation: "conversation-owner-2", request: "request-owner-2", tool: "tool-owner-2" } },
      ])
      expect(context).toContain("Delegate bounded investigations")
      expect(context).toContain("Do not implement before approval")
    } finally {
      await supervisor.disposeAll()
      await disposeSupervisorTestContext(ctx)
    }
  })

  // The survey goes to the chat's own next request, so it offers delegation
  // only when that request can call the subagent or workflow tool.
  test.each([
    [["subagent", "workflow"], false],
    [["subagent"], true],
    [["workflow"], true],
  ] as const)("with %p off, the survey offers delegation: %p", async (off, delegates) => {
    const ctx = createSupervisorTestContext()
    const requests: unknown[][] = []
    const supervisor = supervisorWithRunner(ctx, async ({ sessionId }) => mockRunner(sessionId, {
      capabilities: async () => (term) => !isOneOf(off, term),
      requestWithContext: (...args: unknown[]) => { requests.push(args); return true },
    }))
    try {
      const sessionId = await supervisor.openSessionRuntime()
      await ctx.store.append(recorded("owner", "Live observation"))
      expect(await papercutsCommand(ctx, supervisor, sessionId)).toEqual({ kind: "none" })
      const context = String(requests[0]?.[1])
      expect(context).toContain("Inspect the repository and relevant executable evidence.")
      expect(context.includes("Delegate bounded investigations")).toBe(delegates)
    } finally {
      await supervisor.disposeAll()
      await disposeSupervisorTestContext(ctx)
    }
  })

  test("text after the command is shown as the invocation's message and reaches the model", async () => {
    const ctx = createSupervisorTestContext()
    const requests: unknown[][] = []
    const supervisor = supervisorWithRunner(ctx, async ({ sessionId }) => mockRunner(sessionId, { requestWithContext: (...args: unknown[]) => { requests.push(args); return true } }))
    try {
      const sessionId = await supervisor.openSessionRuntime()
      await ctx.store.append(recorded("owner", "Live observation"))
      expect(await papercutsCommand(ctx, supervisor, sessionId, "  only the TUI ones  ")).toEqual({ kind: "none" })
      expect(requests[0]?.[0]).toEqual({ text: "Run the project papercut campaign.\n\nonly the TUI ones", invocation: { label: "/papercuts", args: "only the TUI ones" } })
    } finally {
      await supervisor.disposeAll()
      await disposeSupervisorTestContext(ctx)
    }
  })

})
