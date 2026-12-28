import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import type { ConversationEntry, MessageEntry } from "../../../../src/orchestration/session/conversation/conversation-entry-types"
import { forkConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-fork"
import { ConversationTreeStorage } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-storage"
import { chatEntriesFacts } from "../../../../src/orchestration/session/conversation/conversation-facts"
import { PROJECT_STATE_MAX_BYTES } from "../../../../src/orchestration/app-service/project-state/project-state-protocol"
import { closeFixtures, fixture } from "../app-service/_project-state-worker-fixture"
import { branchBlocks } from "../../../helpers/branch-blocks"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"

const SOURCE_ID = "source-conversation"
const DESTINATION_ID = "destination-conversation"
const SOURCE_SESSION_ID = "source-session"
const DESTINATION_SESSION_ID = "destination-session"
const LARGE_TOOL_CONTENT = "owned fork content quixotic\n".repeat(300)

let baseDir: string
let store: LocalSqliteEventStore
let timestamp = 0

function now(): string {
  timestamp += 1
  return new Date(Date.UTC(2026, 8, 11, 0, 0, timestamp)).toISOString()
}

function message(id: string, parentId: string | null, value: MessageEntry["message"]): ConversationEntry {
  return { kind: "message", id, parentId, timestamp: now(), message: value }
}

async function createSource(): Promise<ConversationTreeStorage> {
  return ConversationTreeStorage.create({ conversationId: SOURCE_ID, sessionId: SOURCE_SESSION_ID, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store), now })
}

function destination(): Promise<ConversationTreeStorage | null> {
  return ConversationTreeStorage.tryOpen({ conversationId: DESTINATION_ID, sessionId: DESTINATION_SESSION_ID, store: asAsyncEventReadSurface(store), now })
}

beforeEach(() => {
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-conversation-fork-"))
  store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(baseDir)))
  timestamp = 0
})

afterEach(async () => {
  store.close()
  fs.rmSync(baseDir, { recursive: true, force: true })
  await closeFixtures()
})

describe("forkConversationTree", () => {
  test("captures one committed active-branch snapshot and excludes abandoned and pending entries", async () => {
    const source = await createSource()
    await source.appendEntries([
      message("root", null, { kind: "user", content: "question" }),
      message("abandoned", "root", { kind: "assistant", content: "old answer" }),
    ])
    await source.setLeafId("root")
    const branchPoint = await source.getLeafId()
    if (branchPoint === null) throw new Error("expected branch point")
    store.append({
      aggregateId: `conversation:${SOURCE_ID}`, sessionId: SOURCE_SESSION_ID,
      type: "chat.entries.appended", version: 3, actor: "flywheel", timestamp: Date.now(),
      payload: { conversationId: SOURCE_ID, entries: [
        { kind: "session_info", id: "marker", parentId: branchPoint, timestamp: now() },
        message("active", "marker", { kind: "assistant", content: "new answer" }),
      ] },
    })
    expect(await source.getLeafId()).toBe("active")
    source.appendPending(message("pending", "active", { kind: "user", content: "not committed" }))

    let clock = 0
    let yielded = false
    const capture = await source.captureCommittedActiveBranch({
      now: () => {
        clock += 8
        return clock
      },
      yieldToNextTask: async () => {
        if (yielded) return
        yielded = true
        store.append({
          aggregateId: `conversation:${SOURCE_ID}`, sessionId: SOURCE_SESSION_ID,
          type: "chat.entries.appended", version: 999, actor: "flywheel", timestamp: Date.now(),
          payload: { unreadable: true },
        })
        await source.getState()
        await source.appendEntry(message("later", "active", { kind: "user", content: "after capture" }))
      },
    })

    expect(yielded).toBe(true)
    expect(capture.entries.map((entry) => entry.id)).toEqual(["root", "marker", "active"])
    expect(capture.rootEntryId).toBe("root")
    expect(capture.leafEntryId).toBe("active")
    expect(capture.foldedPosition).toBeGreaterThan(0)
    expect(capture.degraded).toBe(false)

    const result = await forkConversationTree({ source: capture, sourceSessionId: SOURCE_SESSION_ID, destinationConversationId: DESTINATION_ID, destinationSessionId: DESTINATION_SESSION_ID, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store), now })
    expect(result).toEqual({ sourcePrefixPosition: capture.foldedPosition, entryCount: 3, rootEntryId: "root", leafEntryId: "active" })
    const copied = await destination()
    if (!copied) throw new Error("expected destination")
    const branch = await copied.getPathToRoot(await copied.getLeafId())
    expect(branch.map((entry) => entry.id)).toEqual(["root", "marker", "active"])
    const blocks = branchBlocks(branch, { executionCwd: baseDir })
    expect(blocks.map((block) => "id" in block ? block.id : undefined)).toEqual(["root", "active"])
    copied?.dispose()
    source.dispose()
  })

  test("copies compaction and hydrated large tool content through destination storage", async () => {
    const source = await createSource()
    await source.appendEntries([
      message("root", null, { kind: "user", content: "question" }),
      message("tool-call", "root", { kind: "assistant", content: [{ type: "tool_use", id: "tool-1", name: "read", input: {} }] }),
      message("tool-result", "tool-call", { kind: "toolResult", toolUseId: "tool-1", content: [{ type: "text", text: LARGE_TOOL_CONTENT }] }),
      message("answer", "tool-result", { kind: "assistant", content: "answer" }),
      { kind: "compaction", id: "compact", parentId: "answer", timestamp: now(), mode: "reset", sourceLeafId: "answer", tokensBefore: 100, tokensAfter: 10 },
      message("after", "compact", { kind: "user", content: "continue" }),
    ])

    const capture = await source.captureCommittedActiveBranch()
    const toolResult = capture.entries.find((entry) => entry.id === "tool-result")
    if (toolResult?.kind !== "message" || toolResult.message.kind !== "toolResult") throw new Error("expected hydrated tool result")
    expect(toolResult.message.content[0]).toEqual({ type: "text", text: LARGE_TOOL_CONTENT })

    await forkConversationTree({ source: capture, sourceSessionId: SOURCE_SESSION_ID, destinationConversationId: DESTINATION_ID, destinationSessionId: DESTINATION_SESSION_ID, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store), now })
    const copied = await destination()
    if (!copied) throw new Error("expected destination")
    const copiedResult = await copied.getEntry("tool-result")
    if (copiedResult?.kind !== "message" || copiedResult.message.kind !== "toolResult") throw new Error("expected copied tool result")
    expect(copiedResult.message.content[0]).toEqual({ type: "text", text: LARGE_TOOL_CONTENT })
    expect((await copied.getPathToRoot(await copied.getLeafId())).some((entry) => entry.kind === "compaction")).toBe(true)
    copied?.dispose()
    source.dispose()
  })

  test("leaves an open last tool exchange out of the copy instead of refusing", async () => {
    const source = await createSource()
    await source.appendEntries([
      message("root", null, { kind: "user", content: "question" }),
      message("answer", "root", { kind: "assistant", content: "answer" }),
      message("next", "answer", { kind: "user", content: "read both" }),
      message("tool-call", "next", { kind: "assistant", content: [{ type: "tool_use", id: "tool-1", name: "read", input: {} }, { type: "tool_use", id: "tool-2", name: "read", input: {} }] }),
      message("tool-result", "tool-call", { kind: "toolResult", toolUseId: "tool-1", content: [{ type: "text", text: "first" }] }),
    ])

    const result = await forkConversationTree({ source: await source.captureCommittedActiveBranch(), sourceSessionId: SOURCE_SESSION_ID, destinationConversationId: DESTINATION_ID, destinationSessionId: DESTINATION_SESSION_ID, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store), now })
    expect(result).toMatchObject({ entryCount: 3, rootEntryId: "root", leafEntryId: "next" })
    const copied = await destination()
    if (!copied) throw new Error("expected destination")
    expect((await copied.getPathToRoot(await copied.getLeafId())).map((entry) => entry.id)).toEqual(["root", "answer", "next"])
    copied.dispose()
    source.dispose()
  })

  test("a fork of a branch larger than a state response stores bounded facts that read back through the state client", async () => {
    const fx = await fixture()
    const sourceSessionId = await fx.manager.createChat({ name: "long", initialState: "inactive" })
    const source = await fx.manager.read(sourceSessionId)
    if (source?.kind !== "chat") throw new Error("expected chat")
    const tree = await ConversationTreeStorage.open({ conversationId: source.conversationId, sessionId: sourceSessionId, store: asAsyncEventReadSurface(fx.store), writer: asAsyncEventWriter(fx.store) })
    const filler = "x".repeat(160 * 1024)
    const entries: ConversationEntry[] = []
    for (let index = 0; entries.length * filler.length <= PROJECT_STATE_MAX_BYTES; index += 1) {
      const parentId = entries.at(-1)?.id ?? null
      entries.push(index % 2 === 0
        ? message(`e${index}`, parentId, { kind: "user", content: filler })
        : message(`e${index}`, parentId, { kind: "assistant", content: [{ type: "text", text: filler }], reasoningTokens: index }))
    }
    for (let start = 0; start < entries.length; start += 8) expect((await tree.appendEntries(entries.slice(start, start + 8))).kind).toBe("committed")
    tree.dispose()

    const forkId = await fx.manager.forkChat(sourceSessionId)
    const fork = await fx.manager.read(forkId)
    if (fork?.kind !== "chat") throw new Error("expected fork")
    const stored = fx.store.read({ aggregateId: `conversation:${fork.conversationId}`, types: ["chat.entries.appended"] })
    expect(stored.length).toBeGreaterThan(1)
    expect(stored.every((fact) => Buffer.byteLength(JSON.stringify(fact.payload)) < 512 * 1024)).toBe(true)
    const copied = await ConversationTreeStorage.open({ conversationId: fork.conversationId, sessionId: forkId, store: fx.client })
    try {
      const capture = await copied.captureCommittedActiveBranch()
      expect(capture.degraded).toBe(false)
      expect(capture.entries).toEqual(entries)
    } finally {
      copied.dispose()
    }
  })

  test("a split never separates a compaction from the context-reset opening that follows it", () => {
    const filler = "x".repeat(200 * 1024)
    const compactedAt = now()
    const entries: ConversationEntry[] = [
      message("root", null, { kind: "user", content: filler }),
      { kind: "compaction", id: "compact", parentId: "root", timestamp: compactedAt, mode: "reset", sourceLeafId: "root", tokensBefore: 100, tokensAfter: 10 },
      { kind: "message", id: "opening", parentId: "compact", timestamp: compactedAt, message: { kind: "user", content: filler } },
      { kind: "message", id: "brief", parentId: "opening", timestamp: compactedAt, message: { kind: "user", content: filler } },
      message("later", "brief", { kind: "user", content: filler }),
    ]
    const batches = chatEntriesFacts(DESTINATION_ID, entries).flatMap((fact) => fact.type === "chat.entries.appended" ? [fact.payload.entries.map((entry) => entry.id)] : [])
    expect(batches).toEqual([["root", "compact", "opening", "brief"], ["later"]])
  })

  test("rejects a branch-visible degraded record before creating the destination", async () => {
    const source = await createSource()
    await source.appendEntry(message("root", null, { kind: "user", content: "question" }))
    store.append({
      aggregateId: `conversation:${SOURCE_ID}`,
      sessionId: SOURCE_SESSION_ID,
      type: "chat.entries.appended",
      version: 3,
      actor: "flywheel",
      timestamp: Date.now(),
      payload: {
        conversationId: SOURCE_ID,
        entries: [
          { kind: "message", id: "broken", parentId: "root", timestamp: "invalid", message: { kind: "assistant", content: "broken" } },
          message("tail", "root", { kind: "assistant", content: "answer" }),
        ],
      },
    })

    const capture = await source.captureCommittedActiveBranch()
    expect(capture.degraded).toBe(true)
    await expect(forkConversationTree({ source: capture, sourceSessionId: SOURCE_SESSION_ID, destinationConversationId: DESTINATION_ID, destinationSessionId: DESTINATION_SESSION_ID, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store), now })).rejects.toThrow(/degraded/)
    expect(await destination()).toBeNull()
    source.dispose()
  })
})
