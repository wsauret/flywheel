import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { ProjectionPageError } from "../../../../src/infra/substrate/projection/projection-pages"
import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import type { ConversationEntry } from "../../../../src/orchestration/session/conversation/conversation-entry-types"
import type { ConversationTreeProjectionState } from "../../../../src/orchestration/session/conversation/conversation-projection"
import { ConversationTreeStorage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-storage"
import { laterProcessWithDamagedPages } from "../../../helpers/damaged-fold-pages"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

let baseDir: string
let store: LocalSqliteEventStore
const sessionId = "s_abcd1234"
let nowCounter = 0

function nextTimestamp(): string {
  nowCounter += 1
  return new Date(2026, 4, 21, 0, 0, 0, nowCounter).toISOString()
}

function message(id: string, parentId: string | null, body: Extract<ConversationEntry, { kind: "message" }>["message"]): ConversationEntry {
  return { kind: "message", id, parentId, timestamp: nextTimestamp(), message: body }
}

beforeEach(() => {
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-session-tree-pages-"))
  nowCounter = 0
  store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
})

afterEach(() => {
  store.close()
  fs.rmSync(baseDir, { recursive: true, force: true })
})

describe("guarded append over damaged saved pages", () => {
  it("reads the facts again when the write gate meets a damaged saved page, so the append commits or the gate refuses it", async () => {
    const next = async (state: ConversationTreeProjectionState) => [message("next", state.leafId, { kind: "user", content: "next" })]
    const stray = async (state: ConversationTreeProjectionState) => [message("stray", state.leafId, { kind: "toolResult", toolUseId: "r2", content: [{ type: "text", text: "no call" }] })]
    const cases = [
      { name: "extend", append: (storage: ConversationTreeStorage) => storage.extendBranch(next), committed: true },
      { name: "once", append: (storage: ConversationTreeStorage) => storage.appendEntryIfAbsent("next", next), committed: true },
      { name: "stray", append: (storage: ConversationTreeStorage) => storage.extendBranch(stray), committed: false },
    ]
    for (const { name, append, committed } of cases) {
      const conversationId = `paged-${name}`
      const seeding = await ConversationTreeStorage.create({ conversationId, sessionId, now: nextTimestamp, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
      expect((await seeding.appendEntries([
        message("ask", null, { kind: "user", content: "read it" }),
        message("call", "ask", { kind: "assistant", content: [{ type: "tool_use", id: "r1", name: "read", input: { note: `CALL-MARK ${"y".repeat(4000)}` } }] }),
        message("res", "call", { kind: "toolResult", toolUseId: "r1", content: [{ type: "text", text: "file text" }] }),
      ])).kind).toBe("committed")
      seeding.dispose()
      // The saved block of the call is damaged, and the write gate reads the call.
      const later = await laterProcessWithDamagedPages({ dbFile: resolveEventStoreDbFile(projectStateDir(baseDir)), cachePath: path.join(baseDir, `${conversationId}.sqlite`), conversationId, marker: "CALL-MARK" })
      const storage = await ConversationTreeStorage.open({ conversationId, sessionId, now: nextTimestamp, store: later.reader, writer: later.writer })
      try {
        const outcome = await append(storage)
        if (committed) {
          expect(outcome).toEqual({ kind: "committed" })
          expect((await storage.getActiveBranch()).map((entry) => entry.id)).toEqual(["ask", "call", "res", "next"])
        } else {
          expect(outcome.kind).toBe("notCommitted")
          expect(outcome.kind === "notCommitted" && outcome.cause instanceof ProjectionPageError).toBe(false)
          expect(await storage.getLeafId()).toBe("res")
        }
      } finally {
        storage.dispose()
        await later.close()
      }
    }
  })
})
