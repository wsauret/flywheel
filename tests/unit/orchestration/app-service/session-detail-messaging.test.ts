import { describe, expect, test } from "bun:test"
import { asAsyncEventReadSurface, type EventStoreReadSurface, type StoredFact } from "../../../../src/infra/substrate/store/event-store-types.js"
import { createProjectControlClient } from "../../../../src/orchestration/app-service/account/projects/project-control-client.js"
import { chatEntriesFacts } from "../../../../src/orchestration/session/conversation/conversation-facts.js"
import type { ConversationEntry } from "../../../../src/orchestration/session/conversation/conversation-entry-types.js"
import { interruptedTurnEnd, interruptedTurnMessage, turnEndEntryId, type TurnInterruption } from "../../../../src/orchestration/session/conversation/turn-end-record.js"
import { buildSessionCreatedFact } from "../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { buildSessionMetadataAppend } from "../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import { replyWaitLabel, WAITING_ON_PARENT } from "../../../../src/protocol/client/work/session-controls.js"
import { FIXTURE_EXECUTION_CWD } from "../../../helpers/directories.js"
import { inMemoryEventReader } from "../../../helpers/in-memory-event-reader.js"
import { chatEntry, durableRow, managerWithSessions } from "./_frontend-projection-fixtures.js"
import { fixture } from "./_project-control-client-fixture.js"
import { testSessionDetailProjection } from "../../../helpers/session-detail-projection.js"

/** The detail of chat-1 over `reader`, with a runner (`live`) or without one. */
function detail(reader: EventStoreReadSurface, live: boolean) {
  const projectionReader = asAsyncEventReadSurface(reader)
  const manager = managerWithSessions([durableRow("chat-1", { lifecycleState: "active", executionCwd: FIXTURE_EXECUTION_CWD }), durableRow("parent", { label: "Design chat", lifecycleState: "active", executionCwd: FIXTURE_EXECUTION_CWD, conversationId: "parent-conv" })])
  return testSessionDetailProjection({ projectRoot: FIXTURE_EXECUTION_CWD, sessionStore: { get: () => live ? chatEntry() : undefined }, manager, reader: projectionReader, projectionReader })
}

const timestamp = "2026-10-04T00:00:00.000Z"
const activeChat: StoredFact = {
  ...buildSessionMetadataAppend("chat-1", buildSessionCreatedFact({ kind: "chat", command: "chat", label: "Chat", lifecycleState: "active", executionCwd: FIXTURE_EXECUTION_CWD, conversationId: "conv-1", lastUpdated: timestamp })),
  id: "created", position: 1, seq: 0,
}

/** One entry batch of chat-1's conversation at `position`. */
function batch(position: number, entries: readonly ConversationEntry[]): StoredFact {
  return {
    ...chatEntriesFacts("conv-1", entries)[0],
    id: `c-${position}`, position, seq: position - 1, aggregateId: "conversation:conv-1", sessionId: "chat-1", timestamp: position,
  }
}

/** A person's message and the interrupt `by` that cut its turn. */
function interruptedBy(by: TurnInterruption): ConversationEntry[] {
  const end = interruptedTurnEnd(by)
  return [
    { kind: "message", id: "u-1", parentId: null, timestamp, message: { kind: "user", content: "sleep 60", origin: "human" } },
    { kind: "message", id: turnEndEntryId(end, "k"), parentId: "u-1", timestamp, message: { kind: "user", content: interruptedTurnMessage(end.pausedBy, true), origin: "system" } },
  ]
}

describe("session messaging in a session's detail", () => {
  test("messages held for an interrupted chat, each in its own batch after the interrupt, keep the chat's Resume", async () => {
    const end = interruptedTurnEnd("person")
    const interrupted = interruptedBy("person")
    // Each held message commits its own batch.
    const held = (call: number): ConversationEntry[] => [{ kind: "message", id: `msg:sender:call-${call}`, parentId: call === 1 ? turnEndEntryId(end, "k") : `msg:sender:call-${call - 1}`, timestamp, message: { kind: "user", content: "PING", producer: { kind: "session", sessionId: "sender", conversationId: "sender-conv", toolUseId: `call-${call}`, hop: 0, envelope: { name: "Sender", relation: "other", waits: false } } } }]
    const reader = inMemoryEventReader([batch(1, interrupted), ...[1, 2, 3].map((call) => batch(call + 1, held(call)))])
    for (const live of [false, true]) {
      const history = detail(reader, live)
      try {
        // The detail's row is the catalog row a client shows.
        expect((await history.sessionDetail("chat-1")).view?.row.admittedActions).toEqual(["chat.interrupt", "chat.resume", "session.delete"])
      } finally {
        await history.dispose()
      }
    }
  })

  test("a status the history serves lists the reply waits the session stores, and shows the turn parked on them while a successor owes it", async () => {
    // The stored wait survives the runtime's exit and a person's interrupt.
    const cell = { kind: "session.reply_wait", key: "parent:call-1", payload: { openedAtMs: 1 }, raw: JSON.stringify({ openedAtMs: 1 }) }
    const cutBy = (by: TurnInterruption): EventStoreReadSurface => ({
      ...inMemoryEventReader([activeChat, batch(2, interruptedBy(by))]),
      readInFlight: (sessionId, kind) => {
        if (sessionId !== "chat-1") return []
        const kinds = typeof kind === "string" ? [kind] : kind
        return kinds.includes(cell.kind) ? [cell] : []
      },
    })
    const waits = [{ sessionId: "parent", name: "Design chat" }]
    for (const by of ["exit", "person"] as const) {
      for (const live of [false, true]) {
        const history = detail(cutBy(by), live)
        try {
          const status = (await history.sessionDetail("chat-1")).view?.status
          expect(status?.replyWaits).toEqual(waits)
          // The turn the successor resumes reads as parked on its wait, so
          // its card names the wait; an interrupted waiter waits on nothing.
          expect(replyWaitLabel(status, "parent")).toBe(by === "exit" ? WAITING_ON_PARENT : undefined)
        } finally {
          await history.dispose()
        }
      }
    }
    const reader = cutBy("exit")
    // The project control serves the status of a session the executor does
    // not hold from the history, as after an exit.
    const history = detail(reader, false)
    const f = fixture()
    f.metadata.set("chat-1", durableRow("chat-1", { lifecycleState: "active" }))
    const client = createProjectControlClient({ ...f.options, history: { ...f.options.history, sessionDetail: ({ sessionId }: { sessionId: string }) => history.sessionDetail(sessionId) } })
    try {
      await client.query({ type: "snapshot" })
      const status = (await client.query({ type: "statusSnapshot", sessionIds: ["chat-1"] })).views[0]?.view
      expect(status?.replyWaits).toEqual(waits)
      expect(replyWaitLabel(status ?? undefined, "parent")).toBe(WAITING_ON_PARENT)
    } finally {
      await client.close()
      await history.dispose()
    }
  })
})
