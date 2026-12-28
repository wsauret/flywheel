import { describe, expect, it, beforeEach, afterEach } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { createSessionManager } from "../../../../src/orchestration/session/manager"
import { createSessionFactWriter } from "../../../../src/orchestration/session/persistence/session-fact-writer"
import { contextEvent, recordRuntimeEvent } from "./_budget-store-fixtures"
import { createSessionViewLoader, toSessionView } from "../../../../src/orchestration/app-service/projections/session-view"
import { openExistingTree } from "./_transcript-projection-fixtures"
import type { SessionEntry } from "../../../../src/orchestration/session-store/types"
import { loadQueueSnapshotFromReader } from "../../../../src/workflows/vm/recovery/workflow-view"
import { publishTestWorkflow, startTestWorkflowMember } from "./_session-manager-fixtures"
import { entryRuntimeDefaults } from "../../../../src/orchestration/session-store/entry-defaults"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { projectFolders } from "../../../helpers/directories.js"

let tmpDir: string
let reader: LocalSqliteEventStore

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "session-view-test-"))
  reader = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
})

afterEach(() => {
  reader.close()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

async function memberSession() {
  const manager = createSessionManager({ ...projectFolders(tmpDir), executionCwd: tmpDir, store: reader })
  const workflowId = await publishTestWorkflow(manager)
  const sessionId = await startTestWorkflowMember(manager, reader, workflowId)
  return { manager, workflowId, sessionId }
}

describe("toSessionView", () => {
  it("propagates awaiting_user runner activity from live entries", () => {
    const entry = {
      ...entryRuntimeDefaults(() => [], 1),
      kind: "chat",
      runner: null,
      conversationId: "conv-awaiting",
      description: "Awaiting chat",
      runnerState: "awaiting_user",
    } satisfies Extract<SessionEntry, { kind: "chat" }>

    const view = toSessionView("chat-awaiting", entry, "active")

    expect(view.activity).toBe("awaiting_user")
  })
})

/** One load through a fresh session view loader. */
function loadView(sessionId: string) {
  return createSessionViewLoader({ reader: asAsyncEventReadSurface(reader), projectionReader: asAsyncEventReadSurface(reader) }).load(sessionId)
}

describe("session view loading", () => {
  it("loads a workflow member's own tokens and rounded context usage independently from the run queue", async () => {
    const { sessionId, workflowId } = await memberSession()
    const writer = createSessionFactWriter({ sessionId, writer: asAsyncEventWriter(reader) })
    await recordRuntimeEvent(writer.record, {
      type: "model.turn.completed",
      data: { total_cost_usd: 0.25, usage: { input_tokens: 30, output_tokens: 12 } },
    })
    await recordRuntimeEvent(writer.record, contextEvent(10_447, 1_050_000))
    writer.dispose()

    const view = await loadView(sessionId)

    expect(view?.kind).toBe("workflow-agent")
    if (view?.kind !== "workflow-agent") throw new Error("expected workflow member")
    // Durable views carry no rendered blocks: the indexed range reader serves them.
    expect(view.outputBlocks).toEqual([])
    expect(view.workflowMembership.workflowId).toBe(workflowId)
    expect(await loadView(workflowId)).toBeNull()
    const queue = await loadQueueSnapshotFromReader(asAsyncEventReadSurface(reader), workflowId)
    expect(queue?.attempts).toHaveLength(1)
    expect(queue?.attempts[0]?.status).toBe("running")
    expect("attempts" in view).toBe(false)
    expect(view.tokens).toBe(42)
    expect(view.contextPercent).toBe(1)
  })

  it("returns no view before a chat exists or before its first user turn, then loads its duration", async () => {
    const manager = createSessionManager({ ...projectFolders(tmpDir), executionCwd: tmpDir, store: reader })
    const conversationId = "conv-1"
    const sessionId = "chat-1"
    expect(await loadView(sessionId)).toBeNull()
    await manager.createChat({ id: sessionId, conversationId, initialState: "inactive" })
    expect(await loadView(sessionId)).toBeNull()

    const tree = await openExistingTree({ conversationId, sessionId, store: reader })
    await tree.appendMessage({ kind: "user", content: "hello" })
    tree.dispose()
    const writer = createSessionFactWriter({ sessionId, writer: asAsyncEventWriter(reader) })
    await writer.record({
      type: "session.duration.recorded",
      version: 1,
      actor: "flywheel",
      payload: { accumulatedActiveMs: 123_000 },
    })

    writer.dispose()
    const view = await loadView(sessionId)

    expect(view?.kind).toBe("chat")
    if (view?.kind !== "chat") throw new Error("expected chat view")
    expect(view.conversationId).toBe(conversationId)
    // The chat loads because its tree has a user turn; the view carries no blocks.
    expect(view.outputBlocks).toEqual([])
    expect(view.activity).toBe("absent")
    expect(view.streamingStartedAt).toBeNull()
    expect(view.accumulatedActiveMs).toBe(123_000)
    expect("steps" in view).toBe(false)
  })
})

describe("createSessionViewLoader", () => {
  it("shares only queued loads and refreshes the label after settlement", async () => {
    const { manager, sessionId } = await memberSession()
    const surface = asAsyncEventReadSurface(reader)
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const loader = createSessionViewLoader({
      reader: surface,
      projectionReader: {
        ...surface,
        async readPage(...args) {
          const page = await surface.readPage(...args)
          started.resolve()
          await release.promise
          return page
        },
      },
    })

    await manager.updateLabel(sessionId, { label: "Started" }, "user")
    const running = loader.load(sessionId)
    await started.promise
    await manager.updateLabel(sessionId, { label: "In progress" }, "user")
    const queued = loader.load(sessionId)
    const shared = loader.load(sessionId)
    release.resolve()
    const [earlier, current, same] = await Promise.all([running, queued, shared])
    expect(earlier?.description).toBe("Started")
    expect(current?.description).toBe("In progress")
    expect(same).toBe(current)
    await manager.updateLabel(sessionId, { label: "Completed work" }, "user")
    expect((await loader.load(sessionId))?.description).toBe("Completed work")
    expect(current?.description).toBe("In progress")
  })
})
