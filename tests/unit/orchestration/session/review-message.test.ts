import { expect, test } from "bun:test"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types.js"
import { showMessageRow } from "../../../../src/orchestration/chat/lifecycle/message-row.js"
import { createConversationTreeWriterController } from "../../../../src/orchestration/chat/tree-writer.js"
import { ChatTurnMailbox } from "../../../../src/orchestration/chat/turn-mailbox.js"
import { forkConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-fork.js"
import { tryOpenConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle.js"
import { createOutputSession } from "../../../../src/orchestration/session-store/output-session.js"
import { branchBlocks } from "../../../helpers/branch-blocks.js"
import { projectFolders } from "../../../helpers/directories.js"
import { createSavePointContext, disposeSavePointContext } from "./_save-point-fixtures.js"

const input = {
  text: "/repo\n\na.ts:2-3 (new)\n> a < b\n> c\nExplain",
  review: [{ root: "/repo", comments: [{ id: "c", anchor: { path: "a.ts", side: "new", line: 2, endLine: 3, quote: ["a < b", "c"] }, body: "Explain" }] }],
  submissionIds: ["review-1"],
} as const

test("a review stays separate from ordinary messages on either side", () => {
  const mailbox = new ChatTurnMailbox()
  mailbox.enqueueNextTurn("before")
  mailbox.enqueueNextTurn(input)
  mailbox.enqueueNextTurn("after")
  expect(mailbox.drainPending()).toMatchObject({ text: "before" })
  expect(mailbox.drainPending()).toMatchObject(input)
  expect(mailbox.drainPending()).toMatchObject({ text: "after" })
})

test("a held review survives restart, renders as the live row on reopen and fork, and keeps its model content", async () => {
  await using cleanup = new AsyncDisposableStack()
  const ctx = await createSavePointContext()
  cleanup.defer(() => disposeSavePointContext(ctx))
  const { conversationId, sessionId, baseDir } = ctx
  const store = asAsyncEventReadSurface(ctx.store)
  const writer = asAsyncEventWriter(ctx.store)
  const open = () => {
    const controller = createConversationTreeWriterController({ conversationId, sessionId, ...projectFolders(baseDir), store, writer, projectionReader: store })
    cleanup.defer(() => controller.dispose())
    return controller
  }
  const initial = open()
  const key = await initial.holdQueuedUserInput(input)
  const recovered = open()
  const [held] = await recovered.readHeldMessages()
  if (!held) throw new Error("missing held input")
  expect(held.input).toMatchObject(input)
  const live = createOutputSession({ executionCwd: baseDir, updateEntry: () => {} })
  cleanup.defer(() => live.dispose())
  showMessageRow(live, held.input, { queued: true, entryId: key })
  const row = { kind: "userMessage", id: key, content: input.text, submissionIds: input.submissionIds }
  expect(live.getBlocks()).toMatchObject([{ ...row, pending: true }])
  expect(await recovered.commitHeldMessage(held.input)).toBe(key)
  expect(await recovered.readHeldMessages()).toEqual([])
  await forkConversationTree({
    source: await ctx.storage.captureCommittedActiveBranch(), sourceSessionId: sessionId,
    destinationConversationId: "forked", destinationSessionId: "child", store, writer,
  })
  for (const ids of [{ conversationId, sessionId }, { conversationId: "forked", sessionId: "child" }]) {
    const tree = await tryOpenConversationTree({ ...ids, store })
    if (!tree) throw new Error("missing conversation")
    cleanup.defer(() => tree.dispose())
    const rows = branchBlocks(await tree.getBranch(), { executionCwd: baseDir })
    expect(rows).toMatchObject([{ ...row, pending: false }])
    expect((await tree.buildContext()).messages).toMatchObject([{
      kind: "user", origin: "human", review: input.review, content: expect.stringContaining("<quote>\na &lt; b\nc\n</quote>"),
    }])
  }
})
