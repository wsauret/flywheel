import { afterEach, describe, expect, test } from "bun:test"
import { recoverProject } from "../../../../../helpers/project-recovery.js"
import { createSessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { tryOpenConversationTree } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { putCapacityWait } from "../../../../../../src/orchestration/session/control/capacity-wait-cell.js"
import { createConversationTreeWriter } from "../../../../../../src/orchestration/session/conversation/tree/conversation-tree-writer.js"
import { holdReplyWait } from "../../../../../../src/orchestration/session/conversation/reply-wait-cells.js"
import { cleanup, closeFixtures, fixture } from "./_project-state-recovery-fixture.js"

afterEach(closeFixtures)

describe("the stop that a dead owner of a chat left out (ARCH-SESSIONS-051)", () => {
  /** A chat left active whose last turn the owner answered, with a start fact when `started`. */
  async function answeredChat(started: boolean) {
    const { store, reader, writer, manager, directories } = fixture()
    const sessionId = await manager.createChat({ name: "answered", initialState: "active" })
    const session = await manager.read(sessionId)
    if (session?.kind !== "chat") throw new Error("expected chat")
    const { conversationId } = session
    const facts = createSessionFactWriter({ sessionId, writer })
    cleanup.push(() => { facts.dispose() })
    if (started) await facts.record({ type: "chat.turn.started", version: 1, actor: "flywheel", payload: { conversationId } })
    const tree = await tryOpenConversationTree({ sessionId, conversationId, store: reader, writer })
    if (!tree) throw new Error("missing tree")
    let answer: { readonly id: string; readonly timestamp: string } | undefined
    try {
      const saved = await tree.appendMessages([{ kind: "user", content: "Hi.", origin: "human" }, { kind: "assistant", content: "**Done.**\nDetails." }])
      if (saved.kind !== "committed") throw saved.cause
      answer = (await tree.getBranch()).at(-1)
    } finally { tree.dispose() }
    const answerId = answer?.id
    const answeredAt = answer === undefined ? undefined : Date.parse(answer.timestamp)
    const stops = () => store.read({ aggregateId: `session:${sessionId}`, types: ["chat.turn.stopped"] }).map((fact) => fact.payload)
    return { store, reader, writer, manager, directories, facts, sessionId, conversationId, answerId, answeredAt, stops }
  }

  test("records the stop for an owner that died after the final message, once, at the time of that message", async () => {
    const chat = await answeredChat(true)
    expect(await recoverProject(chat, true)).toMatchObject({ sessionIds: [chat.sessionId], degraded: [] })
    // The turn ended at its answer, not at the restart that recorded its stop.
    expect(chat.stops()).toEqual([{ conversationId: chat.conversationId, ending: { kind: "completed" }, finalEntryId: chat.answerId, firstLine: "Done.", endedAt: chat.answeredAt }])
    // A later pass over the same chat finds the stop newest and records none.
    await chat.manager.updateLifecycleState(chat.sessionId, "active")
    expect(await recoverProject(chat, true)).toMatchObject({ sessionIds: [chat.sessionId] })
    expect(chat.stops()).toHaveLength(1)
  })

  test("records none for a chat with no start fact", async () => {
    const chat = await answeredChat(false)
    await recoverProject(chat, true)
    expect(chat.stops()).toEqual([])
  })

  test.each<readonly [string, (chat: Awaited<ReturnType<typeof answeredChat>>) => Promise<void>]>([
    ["a capacity wait is held", (chat) => putCapacityWait(chat.writer, { sessionId: chat.sessionId, continuesAt: Date.now() + 60_000 })],
    ["a reply wait is open", (chat) => holdReplyWait(chat.writer, chat.sessionId, { addresseeSessionId: "peer", toolUseId: "message-1", openedAtMs: Date.now() })],
    ["a person's interruption is recorded", async ({ sessionId, conversationId, reader, writer }) => {
      const tree = await tryOpenConversationTree({ sessionId, conversationId, store: reader, writer })
      if (!tree) throw new Error("missing tree")
      try { await createConversationTreeWriter({ tree }).commitTurnEnd("person") } finally { tree.dispose() }
    }],
  ])("records none while %s", async (_name, hold) => {
    const chat = await answeredChat(true)
    await hold(chat)
    await recoverProject(chat, true)
    expect(chat.stops()).toEqual([])
  })
})
