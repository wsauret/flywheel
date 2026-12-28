import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { asAsyncEventReadSurface } from "../../../../src/infra/substrate/store/event-store-types.js"
import { createSessionManager } from "../../../../src/orchestration/session/manager.js"
import { createRuntimeSupervisor } from "../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import { createSessionViewLoader } from "../../../../src/orchestration/app-service/projections/session-view.js"
import { mockRunner, supervisorBaseDeps, createSupervisorTestContext, disposeSupervisorTestContext, supervisorConversationFixture, type SupervisorTestContext } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { projectFolders } from "../../../helpers/directories.js"

let ctx: SupervisorTestContext
const { commitUserTurn } = supervisorConversationFixture(() => ctx)

beforeEach(() => {
  ctx = createSupervisorTestContext()
})

afterEach(async () => {
  await disposeSupervisorTestContext(ctx)
})

describe("RuntimeSupervisor re-activation execution directory", () => {
  test("activation of a chat whose recorded directory is gone refuses its start with a notice that names the directory", async () => {
    // Work never moves into the project root (ARCH-DIRECTORIES-007): no
    // runner is created and no directory is repaired.
    const executionCwd = realpathSync(mkdtempSync(join(tmpdir(), "flywheel-reactivation-gone-cwd-")))
    const manager = createSessionManager({ ...projectFolders(ctx.baseDir), executionCwd, store: ctx.store })
    const sessionId = "reactivate-missing-cwd"
    await manager.createChat({ name: "Gone", initialState: "inactive", id: sessionId })
    await commitUserTurn(sessionId)
    rmSync(executionCwd, { recursive: true, force: true })
    let created = 0
    const supervisor = createRuntimeSupervisor({
      ...supervisorBaseDeps({ ...ctx, manager }, ctx.sessionStore, { createRunner: async (deps) => { created += 1; return mockRunner(deps.sessionId) } }),
      sessionViewLoader: createSessionViewLoader({ reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store) }),
    })
    const message = `session execution directory does not exist: ${executionCwd}. Restore the directory to continue.`

    // Activation attaches the runner of the tab that opens the chat, so the
    // refused start answers the activation.
    await expect(supervisor.activateSession(sessionId)).rejects.toThrow(message)
    expect(supervisor.runtimeState(sessionId)).toEqual({ kind: "failed", message })
    expect(ctx.sessionStore.get(sessionId)?.outputBlocks()).toContainEqual(expect.objectContaining({ kind: "system", level: "error", message: `Session startup failed: ${message}` }))
    expect(created).toBe(0)
    await supervisor.disposeAll()
  })

  test("a person's command attaches the runner of a chat whose recorded directory is gone, and agent work waits until the directory exists again", async () => {
    const executionCwd = realpathSync(mkdtempSync(join(tmpdir(), "flywheel-command-gone-cwd-")))
    try {
      const manager = createSessionManager({ ...projectFolders(ctx.baseDir), executionCwd, store: ctx.store })
      const sessionId = "command-missing-cwd"
      await manager.createChat({ name: "Gone", initialState: "inactive", id: sessionId })
      await commitUserTurn(sessionId)
      rmSync(executionCwd, { recursive: true, force: true })
      const runners: { readonly executionCwd: string; readonly agentWorkWaits?: () => boolean }[] = []
      const supervisor = createRuntimeSupervisor({
        ...supervisorBaseDeps({ ...ctx, manager }, ctx.sessionStore, { createRunner: async (deps) => { runners.push(deps); return mockRunner(deps.sessionId) } }),
        sessionViewLoader: createSessionViewLoader({ reader: asAsyncEventReadSurface(ctx.store), projectionReader: asAsyncEventReadSurface(ctx.store) }),
      })
      const message = `session execution directory does not exist: ${executionCwd}. Restore the directory to continue.`

      expect(await supervisor.activateSession(sessionId, { forCommand: true })).toBe(true)
      const runner = ctx.sessionStore.get(sessionId)?.runner
      if (!runner) throw new Error("the command attached no runner")
      expect(runners.map((deps) => [deps.executionCwd, deps.agentWorkWaits?.()])).toEqual([[executionCwd, true]])
      expect(await supervisor.sendChat(sessionId, "agent work")).toEqual({ ok: false, reason: message })
      await expect(supervisor.ensureChatRunner(sessionId)).rejects.toThrow(message)

      mkdirSync(executionCwd)
      expect(await supervisor.ensureChatRunner(sessionId)).toBe(runner)
      expect(runners.map((deps) => deps.agentWorkWaits?.())).toEqual([false])
      await supervisor.disposeAll()
    } finally {
      rmSync(executionCwd, { recursive: true, force: true })
    }
  })
})
