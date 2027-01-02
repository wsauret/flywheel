import { afterEach, beforeEach, expect, test } from "bun:test"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSupervisorTestContext, disposeSupervisorTestContext, mockRunner, supervisorWithRunner, type SupervisorTestContext } from "../../../../fixtures/runtime-supervisor-fixtures.js"
import { createReviewState, heldReview } from "../../../../../src/orchestration/modules/review/state.js"
import { recordSource } from "../../../../../src/orchestration/modules/review/facts.js"
import { holdQueuedUserInput, QUEUED_USER_INPUT_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/conversation/queued-user-inputs.js"
import { tryOpenConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import type { ReviewResult, ReviewViewState } from "../../../../../src/protocol/modules/review/index.js"

let ctx: SupervisorTestContext
beforeEach(() => { ctx = createSupervisorTestContext() })
afterEach(async () => { await disposeSupervisorTestContext(ctx) })

function view(result: ReviewResult<ReviewViewState>) {
  if (!result.ok) throw new Error(result.error)
  return result.value
}

const anchor = { path: "a.ts", side: "new", line: 2, endLine: 2, quote: ["hello"] } as const
function add(id: string, repositoryId = "one") {
  return { kind: "add", id, repositoryId, snapshot: "frame", fileId: "file", side: anchor.side, line: 2, endLine: 2, body: `fix ${id}` } as const
}

async function setup() {
  const eventWriter = asAsyncEventWriter(ctx.store)
  const projectionReader = asAsyncEventReadSurface(ctx.store)
  const supervisor = supervisorWithRunner(ctx, async ({ sessionId }) => mockRunner(sessionId))
  const sessionId = await supervisor.openSessionRuntime({ name: "Review" })
  const session = await ctx.manager.read(sessionId)
  if (session?.kind !== "chat") throw new Error("Missing chat")
  const services = { manager: ctx.manager, projectionReader, eventWriter, sendChat: supervisor.sendChat, enabled: () => true }
  const source = (repositoryId: string) => ({
    id: repositoryId, repositoryId, label: repositoryId, ownerSessionId: sessionId, actorSessionId: sessionId,
    commonDir: join(ctx.baseDir, repositoryId, ".git"), checkout: join(ctx.baseDir, "branch"), branch: "topic",
    start: "base", upstream: "base", head: "base", commits: [], published: false,
  })
  await recordSource(eventWriter, sessionId, source("one"))
  return { services, sessionId, conversationId: session.conversationId, supervisor, source, state: createReviewState(services) }
}

test("simultaneous sends deliver one message across repositories; a stale edit cannot resurrect either draft", async () => {
  const { services, sessionId, conversationId, state, source, supervisor } = await setup()
  await recordSource(services.eventWriter, sessionId, source("two"))
  const first = view(await state.comment(sessionId, add("a"), anchor))
  expect(first.comments).toHaveLength(1)
  const second = view(await state.comment(sessionId, add("b", "two"), anchor))
  const [sent, repeated, edit] = await Promise.all([
    state.sendReview(sessionId, second.revision), state.sendReview(sessionId, second.revision),
    state.comment(sessionId, { kind: "edit", id: "a", revision: first.comments[0]!.revision, body: "late" }),
  ])
  const comments = view(sent).comments
  expect(comments.map(c => c.sent)).toEqual([true, true])
  expect(repeated).toMatchObject({ ok: false, kind: "stale" })
  expect(edit).toMatchObject({ ok: false, kind: "stale" })
  const tree = await tryOpenConversationTree({ conversationId, sessionId, store: services.projectionReader })
  if (!tree) throw new Error("Missing conversation")
  try {
    const messages = (await tree.getBranch()).filter(entry => entry.kind === "message" && entry.message.kind === "user")
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ message: { review: [
      { root: join(ctx.baseDir, "one"), comments: [{ id: "a", body: "fix a", anchor }] },
      { root: join(ctx.baseDir, "two"), comments: [{ id: "b", body: "fix b", anchor }] },
    ] } })
  } finally { tree.dispose() }
  const resolved = view(await state.comment(sessionId, { kind: "resolve", id: "a", revision: comments[0]!.revision, resolved: true }))
  const another = createReviewState({ ...services, projectionReader: asAsyncEventReadSurface(ctx.store) })
  expect(view(await another.snapshot(sessionId))).toEqual(resolved)
  expect(resolved.comments[0]?.resolved).toBe(true)
  const fork = await supervisor.forkSession(sessionId)
  expect(view(await another.snapshot(fork)).comments).toEqual([])
  await supervisor.closeChat(sessionId)
  expect(await another.comment(sessionId, add("late"), anchor)).toMatchObject({ ok: false, kind: "unavailable" })
})

test.each(["cell", "entry", "retry"] as const)("after %s acceptance, a lost sent fact is repaired before another draft can enter the batch", async destination => {
  const { services, sessionId, conversationId } = await setup()
  const state = createReviewState({ ...services,
    sendChat: destination !== "cell" ? services.sendChat : async (id, input) => {
      await holdQueuedUserInput(services.eventWriter, id, { target: "conversation", conversationId }, input)
      return { ok: true }
    },
    eventWriter: { ...services.eventWriter, append: async event => {
      if (event.type === "review.sent") throw new Error("lost write")
      return services.eventWriter.append(event)
    } },
  })
  const before = view(await state.comment(sessionId, add("old"), anchor))
  expect(await state.sendReview(sessionId, before.revision)).toMatchObject({ ok: false })
  const restart = createReviewState({
    ...services, projectionReader: asAsyncEventReadSurface(ctx.store),
    sendChat: async () => { throw new Error("An accepted message must not need a second submission") },
  })
  if (destination === "cell") {
    expect(await services.projectionReader.readInFlight(sessionId, [QUEUED_USER_INPUT_IN_FLIGHT_KIND])).toHaveLength(1)
    expect(view(await restart.snapshot(sessionId)).comments[0]?.sent).toBe(true)
  }
  if (destination === "retry") expect(view(await restart.sendReview(sessionId, before.revision)).comments[0]?.sent).toBe(true)
  const after = view(await restart.comment(sessionId, add("new"), anchor))
  expect(after.comments.map(c => [c.id, c.sent])).toEqual([["old", true], ["new", false]])
  expect(await restart.sendReview(sessionId, before.revision)).toMatchObject({ ok: false, kind: "stale" })
  expect(view(await restart.snapshot(sessionId))).toEqual(after)
})

test("refusal keeps drafts, retries do not duplicate them and a delayed add cannot undo removal", async () => {
  const { services, sessionId } = await setup()
  const state = createReviewState({ ...services, sendChat: async () => ({ ok: false, reason: "not available" }) })
  const before = view(await state.comment(sessionId, add("draft"), anchor))
  expect(await state.sendReview(sessionId, before.revision)).toMatchObject({ ok: false, error: "not available" })
  expect(view(await state.comment(sessionId, add("draft"), anchor))).toEqual(before)
  const removed = view(await state.comment(sessionId, { kind: "remove", id: "draft", revision: before.comments[0]!.revision }))
  expect(removed.comments).toEqual([])
  await state.comment(sessionId, add("draft"), anchor)
  expect(view(await state.snapshot(sessionId))).toEqual(removed)
})

test("finish compares the checkpoint inside the lane, preserves versions not shown, and moves the review point", async () => {
  const { state, sessionId, source, services } = await setup()
  const first = { repositoryId: "one", path: "a", version: "one", upstream: "base" }
  const second = { ...first, path: "b" }
  const point = { repositoryId: "one", tip: "tip", base: "base", reviewed: "tree", settled: ["first"], omitted: [], extends: false }
  const request = { type: "review.finish", sessionId, snapshot: "first", checkpoint: null, files: [first, second].map(file => ({ ...file, fileId: file.path })) } as const
  const [finished, stale] = await Promise.all([state.finish(request, { files: [first, second], packs: [], points: [point] }), state.finish(request, { files: [first, second], packs: [] })])
  expect(stale).toMatchObject({ ok: false, kind: "stale" })
  const changed = { ...first, version: "two" }
  view(await state.finish({ ...request, snapshot: "next", files: [{ ...changed, fileId: "a" }], checkpoint: view(finished).checkpoint }, { files: [changed], packs: [], points: [{ ...point, tip: "next", settled: ["second"], extends: true }] }))
  const published = { ...source("one"), published: true, commits: ["tip"], head: "tip" }
  await recordSource(services.eventWriter, sessionId, published)
  await recordSource(services.eventWriter, sessionId, "Missing history")
  const saved = await heldReview(asAsyncEventReadSurface(ctx.store), sessionId).replay()
  expect(saved.reviewed).toEqual([changed, second])
  expect([...saved.points]).toEqual([["one", { tip: "next", base: "base", reviewed: "tree", settled: new Set(["first", "second"]), omitted: [] }]])
  expect(saved.sources).toEqual([published])
  expect(saved.warnings).toEqual(["Missing history"])
})
