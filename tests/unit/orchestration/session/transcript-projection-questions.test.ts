import { describe, expect, it } from "bun:test"
import { join } from "node:path"
import { openExistingTree, transcriptFixture, transcriptStores } from "./_transcript-projection-fixtures"
import { asAsyncEventReadSurface, type LocalSqliteEventStore } from "../../../../src/infra/substrate/store/event-store-types"
import { SessionTranscriptProjection } from "../../../../src/orchestration/session/conversation/transcript/transcript-projection"
import { createTranscriptProjectionCache } from "../../../../src/orchestration/app-service/projections/output/transcript-projection-cache"
import { readAllOutputBlocks } from "../../../helpers/indexed-output"
import { planStoredAttachment } from "../../../../src/infra/substrate/stored-images"
import { projectShellFor } from "../../../../src/infra/substrate/person-shell"

let baseDir: string
let store: LocalSqliteEventStore

const { appendSessionFact, createChat, immediateWriter } = transcriptFixture(() => store, () => baseDir)
transcriptStores((nextStore, directory) => {
  store = nextStore
  baseDir = directory
})

describe("SessionTranscriptProjection questions", () => {
  it("keeps unreadable answers nonactionable at their ask and orphan gaps only in primary history", async () => {
    const { sessionId, conversationId } = await createChat()
    const writer = await openExistingTree({ conversationId, sessionId, store })
    const cache = createTranscriptProjectionCache({ sessionStore: { get: () => undefined }, reader: asAsyncEventReadSurface(store), projectionReader: asAsyncEventReadSurface(store), projectRoot: baseDir })
    try {
      await writer.appendMessages([
        { kind: "user", content: "healthy history" },
        { kind: "assistant", content: [{ type: "tool_use", id: "bad", name: "ask_user", input: {} }, { type: "tool_use", id: "good", name: "ask_user", input: {} }] },
      ])
      for (const interactionId of ["bad", "good"]) appendSessionFact(sessionId, {
        type: "agent_input.requested", version: 3, actor: "agent",
        payload: { interactionId, conversationId, toolUseId: interactionId, request: [{ question: "Q", choices: [], multiSelect: false }] },
      })
      appendSessionFact(sessionId, { type: "agent_input.answered", version: 1, actor: "user", payload: { interactionId: "bad", answers: { Q: 5 } } })
      appendSessionFact(sessionId, { type: "agent_input.answered", version: 1, actor: "user", payload: { interactionId: "orphan", answers: { Q: 5 } } })
      const workerView = cache.createSessionReader(sessionId, baseDir)
      const captured = await workerView.readAgentInput()
      appendSessionFact(sessionId, { type: "agent_input.answered", version: 3, actor: "user", payload: { interactionId: "good", answers: { Q: { kind: "freeform", text: "readable" } } } })
      const before = store.read({ aggregateId: `session:${sessionId}` })
      const bad = before.find((fact) => fact.type === "agent_input.answered" && fact.payload.interactionId === "bad")!
      const orphan = before.find((fact) => fact.payload.interactionId === "orphan")!
      const primary = await cache.read(sessionId, conversationId, baseDir)
      if (!primary) throw new Error("missing primary history")
      const blocks = await readAllOutputBlocks(primary)
      expect(blocks.map((block) => block.kind)).toEqual(["userMessage", "degraded", "question", "degraded"])
      expect(blocks[1]).toMatchObject({ factFamily: "agent_input", eventPosition: bad.position, eventVersion: 1, failureClass: "decode_failure" })
      expect(blocks[2]).toMatchObject({ answers: { Q: "Other: readable" } })
      expect(blocks[3]).toMatchObject({ factFamily: "agent_input", eventPosition: orphan.position })
      const worker = await workerView.readConversation(conversationId)
      const workerBlocks = worker && await readAllOutputBlocks(worker)
      expect(workerBlocks?.map((block) => block.kind)).toEqual(["userMessage", "degraded", "question"])
      expect(workerBlocks?.[2]).not.toHaveProperty("answers")
      expect(await workerView.readAgentInput()).toBe(captured)
      const currentWorker = await cache.createSessionReader(sessionId, baseDir).readConversation(conversationId)
      expect(currentWorker && (await readAllOutputBlocks(currentWorker))[2]).toMatchObject({ kind: "question", answers: { Q: "Other: readable" } })
      expect(await readAllOutputBlocks((await cache.read(sessionId, conversationId, baseDir))!)).toEqual(blocks)
      expect(store.read({ aggregateId: `session:${sessionId}` })).toEqual(before)
    } finally {
      await cache.dispose()
      writer.dispose()
    }
  })

  it("reprojects durable ask_user answers into the saved question row", async () => {
    const { sessionId, conversationId } = await createChat()
    const writer = await openExistingTree({ conversationId, sessionId, store })
    const sourceQuestion = "Choose the issue source"
    const modelQuestion = "Choose the model name"
    await writer.appendMessages([
      {
        kind: "assistant",
        content: [{
          type: "tool_use",
          id: "ask-1",
          name: "ask_user",
          input: {
            questions: [
              { question: sourceQuestion, options: [{ label: "GitHub" }] },
              { question: modelQuestion, options: [{ label: "Named model" }] },
            ],
          },
        }],
      },
      {
        kind: "toolResult",
        toolUseId: "ask-1",
        content: [{ type: "text", text: `User answered:\n- ${sourceQuestion}: GitHub\n- ${modelQuestion}: Custom name` }],
      },
    ])
    const githubImage = planStoredAttachment({ marker: "[Image #1]", mediaType: "image/png", data: "AAAA" })
    store.stageSessionContentNodes(sessionId, githubImage.nodes)
    appendSessionFact(sessionId, {
      type: "agent_input.requested",
      version: 3,
      actor: "agent",
      payload: {
        interactionId: "ask-1",
        conversationId,
        toolUseId: "ask-1",
        request: [
          {
            question: sourceQuestion,
            header: "Source",
            choices: [
              { kind: "option", choiceId: "github", label: "GitHub", image: { attachment: githubImage.stored, width: 40, height: 30 } },
              { kind: "freeform", label: "Other" },
            ],
            multiSelect: false,
          },
          {
            question: modelQuestion,
            header: "Model",
            choices: [
              { kind: "option", choiceId: "named-model", label: "Named model" },
              { kind: "freeform", label: "Other" },
            ],
            multiSelect: false,
          },
        ],
      },
    })
    const projection = new SessionTranscriptProjection({ conversationId, sessionId, store: asAsyncEventReadSurface(store), executionCwd: baseDir })
    const pending = await projection.read()
    const pendingBlock = await pending?.readBlock(0)

    expect(pendingBlock).toMatchObject({ kind: "question", toolUseId: "ask-1" })
    if (pendingBlock?.kind !== "question") throw new Error("expected pending question")
    expect(pendingBlock.answers).toBeUndefined()

    appendSessionFact(sessionId, {
      type: "agent_input.answered",
      version: 3,
      actor: "user",
      payload: {
        interactionId: "ask-1",
        answers: {
          [sourceQuestion]: {
            kind: "choice",
            selections: [{ choiceId: "github" }],
            text: "GitHub",
          },
          [modelQuestion]: { kind: "freeform", text: "Custom name" },
        },
      },
    })
    const answered = await projection.read()

    expect(await answered?.readBlock(0)).toMatchObject({
      kind: "question",
      toolUseId: "ask-1",
      questions: [
        expect.objectContaining({ header: "Source", question: sourceQuestion, choices: [{ kind: "option", choiceId: "github", label: "GitHub", image: { mediaType: "image/png", width: 40, height: 30 } }, { kind: "freeform", label: "Other" }] }),
        expect.objectContaining({ header: "Model", question: modelQuestion }),
      ],
      answers: {
        [sourceQuestion]: "GitHub",
        [modelQuestion]: "Other: Custom name",
      },
      chosen: { [sourceQuestion]: ["github"] },
    })
    expect(answered?.consistencyToken).not.toBe(pending?.consistencyToken)
    await projection.dispose()

    const reopened = new SessionTranscriptProjection({ conversationId, sessionId, store: asAsyncEventReadSurface(store), executionCwd: baseDir })
    expect(await (await reopened.read())?.readBlock(0)).toMatchObject({
      kind: "question",
      answers: {
        [sourceQuestion]: "GitHub",
        [modelQuestion]: "Other: Custom name",
      },
    })
    await reopened.dispose()
    writer.dispose()
  })

  it("reprojects a durable ask_user cancellation", async () => {
    const { sessionId, conversationId } = await createChat()
    const writer = await openExistingTree({ conversationId, sessionId, store })
    await writer.appendMessage({
      kind: "assistant",
      content: [{ type: "tool_use", id: "ask-cancelled", name: "ask_user", input: { question: "Continue?" } }],
    })
    appendSessionFact(sessionId, {
      type: "agent_input.requested",
      version: 3,
      actor: "agent",
      payload: {
        interactionId: "ask-cancelled",
        conversationId,
        toolUseId: "ask-cancelled",
        request: [{
          question: "Continue?",
          choices: [
            { kind: "option", choiceId: "yes", label: "Yes" },
            { kind: "freeform", label: "Other" },
          ],
          multiSelect: false,
        }],
      },
    })
    appendSessionFact(sessionId, {
      type: "agent_input.cancelled",
      version: 1,
      actor: "user",
      payload: { interactionId: "ask-cancelled", reason: "user_cancelled" },
    })

    const projection = new SessionTranscriptProjection({ conversationId, sessionId, store: asAsyncEventReadSurface(store), executionCwd: baseDir })
    expect(await (await projection.read())?.readBlock(0)).toMatchObject({
      kind: "question",
      toolUseId: "ask-cancelled",
      cancelled: true,
    })
    await projection.dispose()
    writer.dispose()
  })

  it("shows a person's command where it was accepted, in the project root, before and after the question it follows settles", async () => {
    const { sessionId, conversationId } = await createChat()
    const tree = await openExistingTree({ conversationId, sessionId, store, writer: immediateWriter() })
    const id = "person-shell:0c6f0d3e-8f4e-4b55-9d0a-6f2d8e1b7a90"
    await tree.appendMessages([
      { kind: "user", content: "ask" },
      { kind: "assistant", content: [{ type: "tool_use", id: "ask-1", name: "ask_user", input: {} }] },
    ])
    const shell = projectShellFor(process.platform)
    const content = JSON.stringify({ shell, projectRoot: baseDir, command: "pwd" })
    await tree.appendMessage({ kind: "system", content, displayOnly: true }, id)
    await tree.appendMessage({ kind: "system", content: "other notice", displayOnly: true }, "notice")
    const read = async () => {
      const projection = new SessionTranscriptProjection({ conversationId, sessionId, store: asAsyncEventReadSurface(store), executionCwd: join(baseDir, "worktree") })
      try {
        return await readAllOutputBlocks(await projection.read())
      } finally {
        await projection.dispose()
      }
    }
    const pending = await read()
    const row = pending.findIndex((block) => "id" in block && block.id === id)
    expect(pending[row]).toMatchObject({ kind: "tool", presentation: { name: `You · ${shell}`, detail: "pwd" }, executionCwd: baseDir, personShell: { shell } })
    expect(pending[row + 1]).toMatchObject({ kind: "system", id: "notice", message: "other notice" })
    await tree.appendMessage({ kind: "toolResult", toolUseId: "ask-1", content: [{ type: "text", text: "yes" }] })
    const settled = await read()
    expect(settled.findIndex((block) => "id" in block && block.id === id)).toBe(row)
    expect(settled.filter((block) => "id" in block && block.id === id)).toHaveLength(1)
    tree.dispose()
  })
})
