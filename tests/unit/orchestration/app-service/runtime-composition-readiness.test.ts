import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createRuntimeChatKernel } from "../../../../src/orchestration/app-service/supervisor/runtime-chat-kernel.js"
import { createRuntimeOwnership } from "../../../../src/orchestration/app-service/runtime/runtime-ownership.js"
import { ensureDurableChatSession, writePreReadinessTurn } from "../../../../src/orchestration/app-service/supervisor/actor/session-chat-durability.js"
import { durableBranchHasUserMessage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { createRuntimeSupervisor } from "../../../../src/orchestration/app-service/supervisor/runtime-supervisor.js"
import { createChatRunnerLoader } from "../../../../src/orchestration/app-service/supervisor/chat-runner-loader.js"
import { createKeyedLanes } from "../../../../src/infra/async/ordered-lane.js"
import { createDeferred, mockRunner, quietSupervisorCollaborators, testSessionAuthAdmission } from "../../../fixtures/runtime-supervisor-fixtures.js"
import { createSessionViewLoader } from "../../../../src/orchestration/app-service/projections/session-view.js"
import { repoDefinitions } from "../../../helpers/project-definitions.js"
import { testCapabilityModules } from "../../../helpers/request-tool-surface.js"
import { fakeProjections } from "./app-service-doubles.js"
import { unusedChildSessionControl } from "../../../helpers/child-session-control.js"
import { projectFolders } from "../../../helpers/directories.js"

const root = mkdtempSync(join(tmpdir(), "flywheel-chat-kernel-"))

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function directories(name: string) {
  const fixture = join(root, name)
  const projectRoot = join(fixture, "project")
  const accountHome = join(fixture, "home")
  const userDataRoot = join(accountHome, ".flywheel")
  mkdirSync(projectRoot, { recursive: true })
  mkdirSync(userDataRoot, { recursive: true })
  return { ...projectFolders(projectRoot), executionCwd: projectRoot, accountHome, userDataRoot }
}

describe("runtime chat kernel readiness", () => {
  test("opens migrated durable state, writes a pre-readiness turn, and preserves it across ordered disposal", async () => {
    const paths = directories("durable")
    const firstOwnership = createRuntimeOwnership(() => {})
    const first = await createRuntimeChatKernel(paths, firstOwnership, fakeProjections().backgroundLane)
    expect((await first.projections.projection.snapshot()).rows).toEqual([])
    const sessionId = first.manager.allocateId()
    const conversationId = first.manager.allocateId()
    const context = { sessionId, ...projectFolders(paths.projectRoot), manager: first.manager, eventStore: first.eventReader, projectionReader: first.projectionReader, eventWriter: first.eventWriter }

    await ensureDurableChatSession(context, conversationId)
    await expect(writePreReadinessTurn(context, conversationId, "ready")).resolves.toBeString()
    expect(await durableBranchHasUserMessage({ conversationId, sessionId, store: context.eventStore })).toBe(true)
    expect((await first.projections.projection.snapshot()).rows.map((row) => row.id)).toEqual([sessionId])
    await firstOwnership.releaseAcquired()

    const reopenedOwnership = createRuntimeOwnership(() => {})
    const reopened = await createRuntimeChatKernel(paths, reopenedOwnership, fakeProjections().backgroundLane)
    try {
      const metadata = await reopened.manager.read(sessionId)
      expect(metadata?.kind).toBe("chat")
      if (!metadata || metadata.kind !== "chat") throw new Error("chat metadata was not reopened")
      expect(metadata.conversationId).toBe(conversationId)
      expect(await durableBranchHasUserMessage({ conversationId, sessionId, store: reopened.eventReader })).toBe(true)
    } finally {
      await reopenedOwnership.releaseAcquired()
    }
  })

  test("the real actor commits before lazy runner capabilities and drains both sends once in order after readiness", async () => {
    const paths = directories("deferred-supervisor")
    const ownership = createRuntimeOwnership(() => {})
    const kernel = await createRuntimeChatKernel(paths, ownership, fakeProjections().backgroundLane)
    const capabilities = createDeferred<Parameters<typeof createRuntimeSupervisor>[0]["runnerCapabilities"] extends () => Promise<infer C> ? C : never>()
    const delivered: string[] = []
    const authAdmission = testSessionAuthAdmission()
    const supervisor = createRuntimeSupervisor({
      sessionStore: kernel.sessionStore,
      workflowHosts: kernel.workflowHosts,
      manager: kernel.manager,
      directories: paths,
      runtime: kernel.runtime,
      projectionReader: kernel.projectionReader,
      writer: kernel.eventWriter,
      transcriptCache: kernel.transcriptCache,
      sessionViewLoader: createSessionViewLoader({ reader: kernel.projectionReader, projectionReader: kernel.projectionReader, writer: kernel.eventWriter }),
      ...quietSupervisorCollaborators(),
      runnerCapabilities: () => capabilities.promise,
      authProfileId: () => "default",
      lifecycle: { settleSessionStore: async () => {}, settleAuthAdmission: async () => {} },
      lanes: createKeyedLanes(), served: false,
      clientsHold: () => false,
    })
    try {
      const sessionId = await supervisor.openSessionRuntime()
      await expect(Promise.all([
        supervisor.sendChat(sessionId, "first"),
        supervisor.sendChat(sessionId, "second"),
      ])).resolves.toEqual([{ ok: true }, { ok: true }])
      let drained = false
      const settlement = supervisor.awaitAcceptedWork([sessionId]).then(() => { drained = true })
      const metadata = await kernel.manager.read(sessionId)
      expect(metadata?.kind).toBe("chat")
      if (!metadata || metadata.kind !== "chat") throw new Error("chat metadata was not materialized")
      expect(await durableBranchHasUserMessage({ conversationId: metadata.conversationId, sessionId, store: kernel.eventReader })).toBe(true)
      expect(delivered).toEqual([])
      expect(drained).toBe(false)
      capabilities.resolve({
        runnerLoader: createChatRunnerLoader({
          authAdmission,
          createRunner: async () => mockRunner(sessionId, { deliverCommitted: (input) => { delivered.push(typeof input === "string" ? input : input.text); return true } }),
        }),
        definitions: repoDefinitions(),
        moduleSelection: testCapabilityModules,
        resolveKey: async () => undefined,
        authAdmission,
        subscribeProfiles: () => async () => {},
        workflowMode: () => "ask",
        recall: async () => { throw new Error("Conversation recall is not used in this test") },
        childSessions: unusedChildSessionControl(),
      })
      await supervisor.ensureChatRunner(sessionId)
      await settlement
      expect(delivered).toEqual(["first"])
    } finally {
      await supervisor.disposeAll()
      await ownership.releaseAcquired()
    }
  })
})
