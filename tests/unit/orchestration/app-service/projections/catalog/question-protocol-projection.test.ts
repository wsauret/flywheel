import { afterEach, describe, expect, test } from "bun:test"
import { join } from "node:path"
import { Schema } from "effect"
import type { QuestionBlock } from "../../../../../../src/infra/substrate/events/output-blocks.js"
import { createQuestionProtocolProjection } from "../../../../../../src/orchestration/app-service/projections/catalog/question-protocol-projection.js"
import { runtimeQueryResultSchema, RuntimeUiPatchPayloadSchema } from "../../../../../../src/protocol/rpc/runtime-protocol-schemas.js"
import { createSqliteEventStore } from "../../../../../../src/infra/substrate/store/sqlite-event-store.js"
import { asAsyncEventReadSurface, type LocalSqliteEventStore } from "../../../../../../src/infra/substrate/store/event-store-types.js"

import { planStoredAttachment } from "../../../../../../src/infra/substrate/stored-images.js"
import { sink } from "../../_status-projection-fixtures.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"

const directory = temporaryDirectories()
let activeReader: LocalSqliteEventStore | undefined

afterEach(() => {
  activeReader?.close()
  activeReader = undefined
})

function createTestEventStore(): LocalSqliteEventStore {
  activeReader = createSqliteEventStore(join(directory("flywheel-question-projection-"), "flywheel.sqlite"))
  return activeReader
}

function question(overrides: Partial<QuestionBlock> = {}): QuestionBlock {
  return {
    kind: "question",
    toolUseId: "tool-1",
    questions: [{ question: "Continue?", choices: [{ kind: "option", choiceId: "continue", label: "Yes" }], multiSelect: false }],
    timestamp: 2,
    ...overrides,
  }
}

describe("question protocol projection", () => {
  // Each terminal fact carries the version the strict registry parses; the
  // answered fact records the discriminated answer the dock resolved.
  test.each([
    ["answer", "agent_input.answered", 3, { interactionId: "tool-1", answers: { "Continue?": { kind: "choice", selections: [{ choiceId: "continue" }], text: "Yes" } } }],
    ["dismiss", "agent_input.cancelled", 1, { interactionId: "tool-1", reason: "user_cancelled" }],
    ["unreadable answer", "agent_input.answered", 3, { interactionId: "tool-1", answers: { "Continue?": 5 } }],
  ] as const)("inactive session snapshot publishes removal after %s", async (_action, type, version, payload) => {
    const out = sink()
    const reader = createTestEventStore()
    reader.append({ aggregateId: "session:inactive", sessionId: "inactive", type: "agent_input.requested", version: 3, actor: "agent", timestamp: 2, payload: { interactionId: "tool-1", conversationId: "conv-1", toolUseId: "tool-1", request: question().questions } })
    const projection = createQuestionProtocolProjection({ reader: asAsyncEventReadSurface(reader), onStored: reader.onStored, publish: out.publish })

    expect(await projection.snapshot("inactive")).toEqual(question())
    reader.append({ aggregateId: "session:inactive", sessionId: "inactive", type, version, actor: "user", timestamp: 3, payload })
    expect(await projection.snapshot("inactive")).toBeNull()

    expect(out.patches).toHaveLength(1)
    expect(out.patches[0]!.payload).toEqual({ kind: "question.removed" })
    projection.dispose()
  })

  test("publishes pending questions in request order and removes the last one when answered", async () => {
    const first = question({ toolUseId: "tool-b", timestamp: 2 })
    const second = question({ toolUseId: "tool-a", timestamp: 3 })
    const out = sink()
    const reader = createTestEventStore()
    const projection = createQuestionProtocolProjection({ reader: asAsyncEventReadSurface(reader), onStored: reader.onStored, publish: out.publish })
    const fact = { aggregateId: "session:chat-1", sessionId: "chat-1", version: 3 }
    reader.append({ ...fact, type: "agent_input.requested", actor: "agent", timestamp: 2, payload: { interactionId: "tool-b", conversationId: "conv-1", toolUseId: "tool-b", request: first.questions } })
    reader.append({ ...fact, type: "agent_input.requested", actor: "agent", timestamp: 3, payload: { interactionId: "tool-a", conversationId: "conv-1", toolUseId: "tool-a", request: second.questions } })
    expect(await projection.snapshot("chat-1")).toEqual(first)
    // A push states the session's current question, also when it did not change.
    expect(out.patches.map((patch) => patch.cursor)).toEqual(Array.from({ length: 2 }, () => ({ scope: "session", domain: "question", sessionId: "chat-1" })))
    expect(out.patches.splice(0).map((patch) => patch.payload)).toEqual(Array.from({ length: 2 }, () => ({ kind: "question.updated", question: first })))

    const answers = { "Continue?": { kind: "choice", selections: [{ choiceId: "continue" }], text: "Yes" } }
    reader.append({ ...fact, type: "agent_input.answered", actor: "user", timestamp: 4, payload: { interactionId: "tool-b", answers } })
    expect(await projection.snapshot("chat-1")).toEqual(second)
    reader.append({ ...fact, type: "agent_input.answered", actor: "user", timestamp: 5, payload: { interactionId: "tool-a", answers } })
    expect(await projection.snapshot("chat-1")).toBeNull()
    expect(out.patches.map((patch) => patch.payload)).toEqual([
      { kind: "question.updated", question: second },
      { kind: "question.removed" },
    ])
    projection.dispose()
  })

  // The project store answers reads from a connection of its own, so a
  // snapshot can hold a fact whose announcement has not arrived yet.
  test("a snapshot that reads a fact before its push leaves the push its patch and publishes nothing itself", async () => {
    const out = sink()
    const reader = createTestEventStore()
    const listeners = new Set<Parameters<typeof reader.onStored>[0]>()
    const onStored: typeof reader.onStored = (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }
    const append = (sessionId: string, toolUseId: string, type: string, payload: { readonly [key: string]: unknown }, timestamp: number) =>
      reader.append({ aggregateId: `session:${sessionId}`, sessionId, type, version: 3, actor: type === "agent_input.requested" ? "agent" : "user", timestamp, payload: { interactionId: toolUseId, ...payload } })
    const ask = (sessionId: string, toolUseId: string, timestamp: number) => append(sessionId, toolUseId, "agent_input.requested", { conversationId: "conv-1", toolUseId, request: question().questions }, timestamp)
    const push = async (...facts: Parameters<Parameters<typeof reader.onStored>[0]>[0]) => {
      for (const listener of listeners) listener(facts)
      await Bun.sleep(0)
    }
    const projection = createQuestionProtocolProjection({ reader: asAsyncEventReadSurface(reader), onStored, publish: out.publish })
    const payloads = () => out.patches.splice(0).map((patch) => patch.payload)

    const asked = question({ toolUseId: "tool-1", timestamp: 3 })
    const request = ask("chat-1", asked.toolUseId, 3)
    expect(await projection.snapshot("chat-1")).toEqual(asked)
    expect(payloads()).toEqual([])
    await push(request)
    expect(payloads()).toEqual([{ kind: "question.updated", question: asked }])

    const answer = append("chat-1", asked.toolUseId, "agent_input.answered", { answers: { "Continue?": { kind: "choice", selections: [{ choiceId: "continue" }], text: "Yes" } } }, 4)
    expect(await projection.snapshot("chat-1")).toBeNull()
    expect(payloads()).toEqual([])
    await push(answer)
    expect(payloads()).toEqual([{ kind: "question.removed" }])
    projection.dispose()
  })

  // Another client can still show what the failed push would have replaced, so
  // whichever comes first, a read or a later push, publishes the current value.
  test.each(["a read", "the next push"] as const)("a push that fails on its read reaches every client with %s", async (next) => {
    const out = sink()
    const reader = createTestEventStore()
    const local = asAsyncEventReadSurface(reader)
    let refuse = false
    const refusing = { ...local, readPage: async (...args: Parameters<typeof local.readPage>) => {
      if (refuse) {
        refuse = false
        throw new Error("state read refused")
      }
      return local.readPage(...args)
    } }
    const projection = createQuestionProtocolProjection({ reader: refusing, onStored: reader.onStored, publish: out.publish })
    const payloads = () => out.patches.splice(0).map((patch) => patch.payload)
    const append = async (toolUseId: string, type: string, timestamp: number, payload: { readonly [key: string]: unknown }, fails = false) => {
      refuse = fails
      reader.append({ aggregateId: "session:chat-1", sessionId: "chat-1", type, version: 3, actor: type === "agent_input.requested" ? "agent" : "user", timestamp, payload: { interactionId: toolUseId, ...payload } })
      await Bun.sleep(0)
      expect(refuse).toBe(false)
    }
    const ask = (toolUseId: string, timestamp: number, fails?: boolean) => append(toolUseId, "agent_input.requested", timestamp, { conversationId: "conv-1", toolUseId, request: question().questions }, fails)
    const answer = (toolUseId: string, timestamp: number, fails?: boolean) => append(toolUseId, "agent_input.answered", timestamp, { answers: { "Continue?": { kind: "choice", selections: [{ choiceId: "continue" }], text: "Yes" } } }, fails)
    const byRead = next === "a read"
    const read = async () => { if (byRead) await projection.snapshot("chat-1") }
    const first = { kind: "question.updated" as const, question: question({ toolUseId: "tool-1", timestamp: 1 }) }

    await ask("tool-1", 1, true)
    expect(payloads()).toEqual([])
    await read()
    expect(payloads()).toEqual(byRead ? [first] : [])
    await ask("tool-2", 2)
    expect(payloads()).toEqual([first])
    await answer("tool-1", 3)
    expect(payloads()).toEqual([{ kind: "question.updated", question: question({ toolUseId: "tool-2", timestamp: 2 }) }])

    await answer("tool-2", 4, true)
    expect(payloads()).toEqual([])
    await read()
    expect(payloads()).toEqual(byRead ? [{ kind: "question.removed" }] : [])
    await ask("tool-3", 5)
    expect(payloads()).toEqual([{ kind: "question.updated", question: question({ toolUseId: "tool-3", timestamp: 5 }) }])
    projection.dispose()
  })

  // A question row states each image's media type and size and never its
  // reference or bytes (ARCH-PROTOCOL-059); the questionImage query reads the
  // bytes for a pending and an answered question, and answers missing for an
  // address that holds no image or a tree that is gone (PI-INTERACTION-195).
  test("rows carry image metadata only and the image query reads the stored bytes", async () => {
    const reader = createTestEventStore()
    const local = asAsyncEventReadSurface(reader)
    const data = Buffer.from("png bytes of the mockup").toString("base64")
    const planned = planStoredAttachment({ marker: "[Image #1]", mediaType: "image/png", data })
    reader.stageSessionContentNodes("chat-1", planned.nodes)
    const image = { attachment: planned.stored, width: 40, height: 30 }
    const request = [{ question: "Which mockup?", image, choices: [{ kind: "option", choiceId: "choice-1", label: "A", image }, { kind: "option", choiceId: "choice-2", label: "B" }, { kind: "freeform", label: "Other" }], multiSelect: false }]
    reader.append({ aggregateId: "session:chat-1", sessionId: "chat-1", type: "agent_input.requested", version: 3, actor: "agent", timestamp: 2, payload: { interactionId: "tool-1", conversationId: "conv-1", toolUseId: "tool-1", request } })
    let treeGone = false
    const projection = createQuestionProtocolProjection({ reader: { ...local, readSessionContentText: async (...args: Parameters<NonNullable<typeof local.readSessionContentText>>) => treeGone ? null : local.readSessionContentText!(...args) }, onStored: reader.onStored, publish: sink().publish })
    const row = { mediaType: "image/png", width: 40, height: 30 }
    const read = (choiceId?: string) => projection.image({ type: "questionImage", sessionId: "chat-1", toolUseId: "tool-1", question: 0, ...(choiceId === undefined ? {} : { choiceId }) })

    const pending = await projection.snapshot("chat-1")
    expect(pending?.questions[0]).toEqual({ question: "Which mockup?", image: row, choices: [{ kind: "option", choiceId: "choice-1", label: "A", image: row }, { kind: "option", choiceId: "choice-2", label: "B" }, { kind: "freeform", label: "Other" }], multiSelect: false })
    expect(JSON.stringify(pending)).not.toContain(planned.stored.content.root)
    expect(await read("choice-1")).toEqual({ kind: "image", mediaType: "image/png", data })
    expect(await read()).toEqual({ kind: "image", mediaType: "image/png", data })
    expect(await read("choice-2")).toEqual({ kind: "missing" })

    reader.append({ aggregateId: "session:chat-1", sessionId: "chat-1", type: "agent_input.answered", version: 3, actor: "user", timestamp: 3, payload: { interactionId: "tool-1", answers: { "Which mockup?": { kind: "choice", selections: [{ choiceId: "choice-1" }], text: "A" } } } })
    expect(await projection.snapshot("chat-1")).toBeNull()
    expect(await read("choice-1")).toEqual({ kind: "image", mediaType: "image/png", data })
    treeGone = true
    expect(await read("choice-1")).toEqual({ kind: "missing" })
    projection.dispose()
  })

  test("schema round-trips question snapshot/patch and rejects output fields", () => {
    const pending = question()
    const snapshot = { snapshotPosition: 1, views: [{ sessionId: "s1", view: pending }] }
    const patch = { kind: "question.updated", question: pending } as const

    expect(Schema.decodeUnknownSync(runtimeQueryResultSchema("questionSnapshot"))(snapshot)).toEqual(snapshot)
    expect(Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)(patch)).toEqual(patch)
    expect(() => Schema.decodeUnknownSync(RuntimeUiPatchPayloadSchema)({ kind: "question.updated", question: { ...pending, content: "not output text" } }, { onExcessProperty: "error" })).toThrow()
  })
})
