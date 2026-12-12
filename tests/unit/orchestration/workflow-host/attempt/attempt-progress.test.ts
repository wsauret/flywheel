import { afterEach, describe, expect, it } from "bun:test"
import { Database } from "bun:sqlite"
import { createSqliteEventInserter } from "../../../../../src/infra/substrate/store/sqlite-event-store-core.js"
import { createSqliteEventReadSurface } from "../../../../../src/infra/substrate/store/sqlite-event-read-surface.js"
import { asAsyncEventReadSurface, type EventStoreAppend } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { buildSessionCreatedFact } from "../../../../../src/orchestration/session/metadata/session-metadata-facts.js"
import { buildSessionMetadataAppend } from "../../../../../src/orchestration/session/metadata/catalog/session-metadata-store.js"
import { emptyConversationCheckpoint } from "../../../../../src/orchestration/session/conversation-records/conversation-checkpoint.js"
import { conversationsWithServedResponse, memberConversationCheckpoint } from "../../../../../src/orchestration/workflow-host/attempt/attempt-progress.js"

const databases: Database[] = []
afterEach(() => { for (const db of databases.splice(0)) db.close() })

const timestamp = "2026-01-01T00:00:00.000Z"

function store() {
  const db = new Database(":memory:")
  databases.push(db)
  const inserter = createSqliteEventInserter(db)
  const surface = createSqliteEventReadSurface(db)
  const append = (fact: Omit<EventStoreAppend, "timestamp" | "payloadJson">): number =>
    inserter.insertEventRows([{ ...fact, id: crypto.randomUUID(), timestamp: 1 }])[0]!.position
  /** One recorded assistant message of `conversationId`, complete or cut off. */
  const assistant = (conversationId: string, incomplete: boolean): number => append({
    aggregateId: `conversation:${conversationId}`, sessionId: "member", type: "chat.entries.appended", version: 3, actor: "flywheel",
    payload: {
      conversationId,
      entries: [{
        kind: "message", id: crypto.randomUUID(), parentId: null, timestamp,
        message: { kind: "assistant", content: [{ type: "text", text: "partial" }], ...(incomplete ? { incomplete: true } : {}) },
      }],
    },
  })
  const queries: unknown[] = []
  const reader = asAsyncEventReadSurface(surface)
  const counted = { ...reader, readSlice: async (...args: Parameters<typeof reader.readSlice>) => { queries.push(args[0]); return reader.readSlice(...args) } }
  return { append, assistant, reader: counted, queries }
}

describe("attempt progress", () => {
  it("finds the conversations that recorded a complete response after their position, in one read", async () => {
    const { assistant, reader, queries } = store()
    const before = assistant("served", false)
    const cut = assistant("cut-off", false)
    assistant("cut-off", true)
    assistant("served", false)
    assistant("stale", false)

    const served = await conversationsWithServedResponse(reader, new Map([["served", before], ["cut-off", cut], ["stale", Number.MAX_SAFE_INTEGER]]))

    expect([...served]).toEqual(["served"])
    expect(queries).toHaveLength(1)
    expect(await conversationsWithServedResponse(reader, new Map())).toEqual(new Set())
  })

  it("renders the latest checkpoint of a workflow agent conversation from the member session that ran it", async () => {
    const { append, reader } = store()
    append({ ...buildSessionMetadataAppend("member-1", buildSessionCreatedFact({
      kind: "workflow-agent", command: "workflow-agent", conversationId: "earlier", label: "Work",
      lifecycleState: "inactive", lastUpdated: timestamp,
      launchedFrom: { parentSessionId: "chat", toolUseId: "launch" },
      workflowMembership: { kind: "attempt", workflowId: "workflow", attemptId: "node:attempt:1" },
    }), 1) })
    expect(await memberConversationCheckpoint(reader, "workflow", "earlier", () => true)).toBeNull()

    const checkpoint = { ...emptyConversationCheckpoint(), nextStep: "Finish the migration." }
    append({ aggregateId: "session:member-1", sessionId: "member-1", type: "conversation.checkpoint.updated", version: 1, actor: "flywheel", payload: { conversationId: "earlier", checkpoint } })

    const allOn = await memberConversationCheckpoint(reader, "workflow", "earlier", () => true)
    expect(allOn).toContain("# Next step\n\nFinish the migration.")
    expect(allOn).toContain("# Relevant skills")
    // An agent that cannot load skills, as an advisor, reads no empty skills section.
    const withoutSkills = await memberConversationCheckpoint(reader, "workflow", "earlier", (term) => term !== "skill")
    expect(withoutSkills).toContain("# Next step\n\nFinish the migration.")
    expect(withoutSkills).not.toContain("# Relevant skills")
    expect(await memberConversationCheckpoint(reader, "workflow", "unknown", () => true)).toBeNull()

    // The continuing agent's checkpoint tools reach its own new conversation, so every decision is in the brief, even
    // past the intent limit, and nothing points to checkpoint_read.
    const decisions = Array.from({ length: 80 }, (_, index) => ({ date: "2026-12-12", words: `[d${index}] ${"Keep the exact words. ".repeat(10)}`, replaces: null }))
    append({ aggregateId: "session:member-1", sessionId: "member-1", type: "conversation.checkpoint.updated", version: 1, actor: "flywheel", payload: { conversationId: "earlier", checkpoint: { ...checkpoint, decisions } } })
    const continued = await memberConversationCheckpoint(reader, "workflow", "earlier", () => true)
    expect(Buffer.byteLength(continued ?? "", "utf8")).toBeGreaterThan(16_384)
    for (const decision of decisions) expect(continued).toContain(decision.words)
    expect(continued).not.toContain("checkpoint_read")
  })
})
