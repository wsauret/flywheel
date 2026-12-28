import { describe, expect, it, spyOn } from "bun:test"
import * as abort from "../../../../../src/infra/timing/abort.js"
import { join, resolve } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { createSubagentDispatch } from "../../../../../src/orchestration/modules/subagents/execution/tool.js"
import { createSubagentSessionAuthority } from "../../../../../src/orchestration/modules/subagents/execution/session-authority.js"
import { createSessionManager } from "../../../../../src/orchestration/session/manager.js"
import { liveChildRun } from "../../../../../src/orchestration/session/control/live-session-control.js"
import { readConversationBackgroundNotifications } from "../../../../../src/orchestration/session/conversation/queued-background-notifications.js"
import { readConversationQueuedUserInputs } from "../../../../../src/orchestration/session/conversation/queued-user-inputs.js"
import { readSubagentRuns } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-projection.js"
import type { Agent, AgentOptions, AgentRunResult } from "../../../../../src/orchestration/agent-runtime/types.js"
import type { ChildSessionConversation } from "../../../../../src/orchestration/module-contract/module-seams.js"
import { createConversationTreeWriterController } from "../../../../../src/orchestration/chat/tree-writer.js"
import { childTask, makeContext, makeDeps, TEST_RATIONALE } from "./_fixtures.js"
import { createDurableHarness, notificationRegistry, completed, childId } from "./_durable-harness.js"
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js"
import { noAccountRequests } from "../../../../helpers/account-requests.js"
import { workCopyEnvironment } from "../../../../helpers/work-copy.js"

const temporaryDirectory = temporaryDirectories()

describe("subagent durable conversation", () => {
  // A local fault can end a run after a call ran but before its result was
  // saved. The recovery attempt closes that call with an interrupted result
  // instead of failing on the open exchange, and never runs the call again
  // (ARCH-SESSIONS-053, ARCH-SUBSTRATE-038).
  it("closes the call that a failed run left without a result before the recovery attempt builds its context", async () => {
    const harness = createDurableHarness(temporaryDirectory("flywheel-subagent-durable-"))
    const notifications = notificationRegistry()
    const attempts: AgentOptions[] = []
    const tool = createSubagentDispatch(makeDeps({
      sessionDir: join(harness.projectRoot, ".flywheel", "sessions", harness.sessionId),
      sessionId: harness.sessionId,
      createChildConversation: harness.createChildConversation,
      backgroundTasks: notifications.backgroundTasks,
      createRunner: (options) => {
        attempts.push(options)
        const first = attempts.length === 1
        const done = Promise.withResolvers<AgentRunResult>()
        return {
          send() {
            void (async () => {
              if (!first) return done.resolve(completed())
              if (options.conversation.kind !== "durable-tree") throw new Error("expected durable context")
              await options.conversation.append({ kind: "assistant", content: [{ type: "tool_use", id: "ran-once", name: "bash", input: { command: "make" } }] })
              await options.conversation.flush?.()
              done.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "api_error", message: "local fault", recovery: { kind: "retry" } } })
            })()
          },
          abort() { done.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "aborted" } }) },
          done: done.promise,
        }
      },
    }))
    const realSleep = abort.abortableSleep
    const sleep = spyOn(abort, "abortableSleep").mockImplementation((ms, signal) => ms < 5_000 ? realSleep(ms, signal) : Promise.resolve())
    try {
      await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "build it" }, makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot }))
      await notifications.next
      expect(attempts).toHaveLength(2)
      const recovered = attempts[1]!.conversation
      if (recovered.kind !== "durable-tree") throw new Error("expected durable context")
      expect(recovered.priorMessages.filter((message) => message.kind === "toolResult")).toEqual([expect.objectContaining({ toolUseId: "ran-once", isError: true, interrupted: true })])
    } finally {
      sleep.mockRestore()
      await harness.close()
    }
  })
  it.each([false, true])("retains a held completion across pause and commits it once after Resume (held-read failure: %s)", async (injectFailure) => {
    const harness = createDurableHarness(temporaryDirectory("flywheel-subagent-durable-"))
    const reader = asAsyncEventReadSurface(harness.store)
    const writer = asAsyncEventWriter(harness.store)
    const manager = createSessionManager({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, projectionReader: reader, writer })
    await manager.createChat({ id: "root", conversationId: "root-conversation", name: "Root" })
    let failHeldRead = false
    const faultReader = {
      ...reader,
      readInFlight: async (...args: Parameters<typeof reader.readInFlight>) => {
        if (failHeldRead && args[1] === "chat.queued_user_input") {
          failHeldRead = false
          throw new Error("injected held-input read failure")
        }
        return reader.readInFlight(...args)
      },
    }
    const authority = createSubagentSessionAuthority({ manager, reader, projectionReader: faultReader, writer, ...projectFolders(harness.projectRoot) })
    const attempts: AgentOptions[] = []
    const notification = notificationRegistry()
    const tool = createSubagentDispatch(makeDeps({
      sessionId: "root", sessionDir: harness.projectRoot, sessionEventStore: reader,
      subagentSessions: authority, backgroundTasks: notification.backgroundTasks,
      createRunner: (options) => {
        attempts.push(options)
        const done = Promise.withResolvers<AgentRunResult>()
        return { send() {}, abort() { done.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "aborted" } }) }, done: done.promise }
      },
    }))
    const context = makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, conversationId: "root-conversation" })
    try {
      const launched = JSON.parse((await tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "inspect" }, context)).content)
      const run = (await readSubagentRuns(reader, launched.session_id))[0]!
      if (!run.conversationId) throw new Error("expected a saved child conversation")
      const held = createConversationTreeWriterController({ sessionId: launched.session_id, conversationId: run.conversationId, ...projectFolders(harness.projectRoot), store: reader, projectionReader: reader, writer, recall: async () => ({ hits: [] }) })
      await held.holdBackgroundNotification("held completion marker", "subagent-completions:grandchild")
      await held.holdBackgroundNotification("second held marker", "subagent-completions:second")
      await held.dispose()
      const first = liveChildRun(reader, launched.session_id)!
      await first.child.interrupt("runtime")
      expect(attempts).toHaveLength(1)
      // The parent hears of the interrupt; no held completion reaches it.
      expect(notification.notifications).toHaveLength(1)
      expect(notification.notifications[0]).toContain("The runtime interrupted this child.")
      expect(await readConversationBackgroundNotifications(reader, launched.session_id, run.conversationId)).toHaveLength(2)
      let failedRun: Awaited<ReturnType<typeof readSubagentRuns>>[number] | undefined
      if (injectFailure) {
        const steering = createConversationTreeWriterController({ sessionId: launched.session_id, conversationId: run.conversationId, ...projectFolders(harness.projectRoot), store: reader, projectionReader: reader, writer, recall: async () => ({ hits: [] }) })
        await steering.holdQueuedUserInput("saved steering marker")
        await steering.dispose()
        const heldInputs = await readConversationQueuedUserInputs(reader, launched.session_id, run.conversationId)
        expect(heldInputs).toHaveLength(1)
        failHeldRead = true
        const refused = await tool.resume(launched.session_id, context)
        expect(refused.outcome).toBe("error")
        expect(refused.content).toContain("injected held-input read failure")
        expect(notification.backgroundTasks.activeSubagentCount()).toBe(0)
        expect(liveChildRun(reader, launched.session_id)).toBeUndefined()
        expect((await manager.read(launched.session_id))?.lifecycleState).toBe("inactive")
        failedRun = (await readSubagentRuns(reader, launched.session_id))[0]!
        expect(failedRun.status).toBe("failed")
        expect(await readConversationQueuedUserInputs(reader, launched.session_id, run.conversationId)).toEqual(heldInputs)
        expect(await readConversationBackgroundNotifications(reader, launched.session_id, run.conversationId)).toHaveLength(2)
      }
      await tool.resume(launched.session_id, context)
      const resumed = attempts[1]!
      expect(resumed.conversation.kind).toBe("durable-tree")
      if (resumed.conversation.kind !== "durable-tree") throw new Error("expected durable context")
      const saved = JSON.stringify(resumed.conversation.priorMessages)
      const interruption = saved.indexOf("The runtime interrupted this turn")
      expect(interruption).toBeGreaterThanOrEqual(0)
      expect(interruption).toBeLessThan(saved.indexOf("held completion marker"))
      expect(saved.match(/held completion marker/g)).toHaveLength(1)
      expect(saved.match(/second held marker/g)).toHaveLength(1)
      expect(saved.indexOf("held completion marker")).toBeLessThan(saved.indexOf("second held marker"))
      expect(await readConversationBackgroundNotifications(reader, launched.session_id, run.conversationId)).toEqual([])
      await liveChildRun(reader, launched.session_id)!.child.interrupt("person")
      if (failedRun) expect((await readSubagentRuns(reader, launched.session_id))[0]).toEqual(failedRun)
    } finally {
      await authority.settleReconciliation()
      await harness.close()
    }
  })
  it("commits the task once when a child that was cut before its task committed resumes", async () => {
    const harness = createDurableHarness(temporaryDirectory("flywheel-subagent-durable-"))
    const reader = asAsyncEventReadSurface(harness.store)
    const writer = asAsyncEventWriter(harness.store)
    const manager = createSessionManager({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, projectionReader: reader, writer })
    await manager.createChat({ id: "root", conversationId: "root-conversation", name: "Root" })
    const authority = createSubagentSessionAuthority({ manager, reader, projectionReader: reader, writer, ...projectFolders(harness.projectRoot) })
    const cutBeforeTask = {
      ...authority,
      async publish(publication: Parameters<typeof authority.publish>[0]) {
        const published = await authority.publish(publication)
        return { ...published, conversation: { ...published.conversation, commitSystemTurn: async () => null } }
      },
    }
    const attempts: AgentOptions[] = []
    const notification = notificationRegistry()
    const createRunner = (options: AgentOptions): Agent => {
      attempts.push(options)
      const done = Promise.withResolvers<AgentRunResult>()
      return { send() {}, abort() { done.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "aborted" } }) }, done: done.promise }
    }
    const shared = { sessionId: "root", sessionDir: harness.projectRoot, sessionEventStore: reader, backgroundTasks: notification.backgroundTasks, createRunner }
    const context = makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, conversationId: "root-conversation" })
    const tool = createSubagentDispatch(makeDeps({ ...shared, subagentSessions: authority }))
    try {
      const launched = JSON.parse((await createSubagentDispatch(makeDeps({ ...shared, subagentSessions: cutBeforeTask })).execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "inspect" }, context)).content)
      const opening = attempts[0]!
      if (opening.conversation.kind !== "durable-tree") throw new Error("expected durable context")
      expect(opening.conversation.priorMessages).toEqual([expect.objectContaining({ kind: "user", content: "inspect" })])
      for (const _resume of [1, 2]) {
        await liveChildRun(reader, launched.session_id)!.child.interrupt("person")
        expect((await tool.resume(launched.session_id, context)).outcome).toBe("ok")
      }
      const resumed = attempts.at(-1)!
      if (resumed.conversation.kind !== "durable-tree") throw new Error("expected durable context")
      const tasks = resumed.conversation.priorMessages.filter((message) => message.kind === "user" && message.origin === "system" && typeof message.content === "string" && message.content.includes("# Delegated Subtask"))
      expect(tasks).toHaveLength(1)
      await liveChildRun(reader, launched.session_id)!.child.interrupt("person")
    } finally {
      await authority.settleReconciliation()
      await harness.close()
    }
  })
  it("starts a child in a directory that only its parent's execution environment holds, in that environment", async () => {
    const harness = createDurableHarness(temporaryDirectory("flywheel-subagent-durable-"))
    const reader = asAsyncEventReadSurface(harness.store)
    const writer = asAsyncEventWriter(harness.store)
    const manager = createSessionManager({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, projectionReader: reader, writer })
    await manager.createChat({ id: "root", conversationId: "root-conversation", name: "Root" })
    const authority = createSubagentSessionAuthority({ manager, reader, projectionReader: reader, writer, ...projectFolders(harness.projectRoot) })
    const machineOnly = join(harness.projectRoot, "machine-only")
    const executionEnvironment = { ...workCopyEnvironment({ holds: (directory) => directory === machineOnly }).environment, directory: async (from: string, requested: string) => resolve(from, requested) }
    const attempts: AgentOptions[] = []
    const dispatchFrom = (surfaces: { executionEnvironment?: typeof executionEnvironment }) => createSubagentDispatch(makeDeps({
      parentPurpose: "subagent",
      sessionId: "root", sessionDir: harness.projectRoot, sessionEventStore: reader, subagentSessions: authority,
      backgroundTasks: notificationRegistry().backgroundTasks, inheritableRuntimeSurfaces: { accountRequests: noAccountRequests, ...surfaces },
      createRunner: (options) => {
        attempts.push(options)
        const done = Promise.withResolvers<AgentRunResult>()
        return { send() {}, abort() { done.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "aborted" } }) }, done: done.promise }
      },
    }))
    const input = { persona: "explorer", rationale: TEST_RATIONALE, prompt: "inspect" }
    const context = makeContext({ projectRoot: harness.projectRoot, executionCwd: harness.projectRoot, conversationId: "root-conversation" })
    try {
      const launched = JSON.parse((await dispatchFrom({ executionEnvironment }).execute({ ...input, cwd: "machine-only" }, context)).content)
      expect(await manager.read(launched.session_id)).toMatchObject({ executionCwd: machineOnly })
      expect(attempts[0]).toMatchObject({ executionCwd: machineOnly, runtimeSurfaces: { executionEnvironment } })
      // The same directory of a parent that works on the project's computer is missing there.
      await expect(dispatchFrom({}).execute(input, { ...context, executionCwd: machineOnly })).rejects.toThrow("does not exist")
      expect(attempts).toHaveLength(1)
      await liveChildRun(reader, launched.session_id)!.child.interrupt("person")
    } finally {
      await authority.settleReconciliation()
      await harness.close()
    }
  })
  it("records the dispatch prompt in the empty child tree so the first turn has a message to send", async () => {
    const harness = createDurableHarness(temporaryDirectory("flywheel-subagent-durable-"))
    const notifications = notificationRegistry()
    const attempts: AgentOptions[] = []
    const factory = (options: AgentOptions): Agent => {
      attempts.push(options)
      const done = Promise.withResolvers<AgentRunResult>()
      return {
        send(): void { done.resolve(completed()) },
        abort() { done.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "aborted" } }) },
        done: done.promise,
      }
    }
    const tool = createSubagentDispatch(makeDeps({
      sessionDir: join(harness.projectRoot, ".flywheel", "sessions", harness.sessionId),
      sessionId: harness.sessionId,
      createChildConversation: harness.createChildConversation,
      createRunner: factory,
      backgroundTasks: notifications.backgroundTasks,
    }))

    const acknowledgement = await tool.execute(
      { persona: "explorer", rationale: TEST_RATIONALE, prompt: "Trace the compaction trigger" },
      makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot }),
    )
    await notifications.next

    expect(attempts).toHaveLength(1)
    const conversation = attempts[0]!.conversation
    if (conversation.kind !== "durable-tree") throw new Error("expected a durable child conversation")
    expect(conversation.conversationId).not.toBe(childId(acknowledgement))
    // The parent's assignment opens the tree, and the child's task follows it.
    expect(conversation.priorMessages).toEqual([{ kind: "user", content: "Trace the compaction trigger" }, { kind: "user", content: childTask(attempts[0]!), origin: "system" }])
    // The same history comes back from the tree itself: the prompt is durable, not a one-life seed.
    const reopened = harness.createChildConversation(conversation.conversationId)
    expect((await reopened.buildContext()).messages).toEqual([...conversation.priorMessages])
    await reopened.dispose()

    await harness.close()
  })

  it("flushes and disposes a cancelled child without closing the shared store", async () => {
    const harness = createDurableHarness(temporaryDirectory("flywheel-subagent-durable-"))
    const notifications = notificationRegistry()
    const started = Promise.withResolvers<void>()
    let disposeCount = 0
    let durableConversationId = ""
    const createChildConversation = (id: string): ChildSessionConversation => {
      const controller = harness.createChildConversation(id)
      return {
        ...controller,
        async dispose() {
          disposeCount += 1
          await controller.dispose()
        },
      }
    }
    const factory = (options: AgentOptions): Agent => {
      const done = Promise.withResolvers<AgentRunResult>()
      return {
        send(): void {
          if (options.conversation.kind !== "durable-tree") throw new Error("expected durable child conversation")
          durableConversationId = options.conversation.conversationId
          options.conversation.append({ kind: "user", content: "pending cancellation marker" })
          started.resolve()
        },
        abort() { done.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "aborted" } }) },
        done: done.promise,
      }
    }
    const tool = createSubagentDispatch(makeDeps({
      sessionDir: join(harness.projectRoot, ".flywheel", "sessions", harness.sessionId),
      sessionId: harness.sessionId,
      createChildConversation,
      createRunner: factory,
      backgroundTasks: notifications.backgroundTasks,
    }))

    const acknowledgement = await tool.execute(
      { persona: "explorer", rationale: TEST_RATIONALE, prompt: "wait" },
      makeContext({ ...projectFolders(harness.projectRoot), executionCwd: harness.projectRoot, toolUseId: "tc_cancel_durable" }),
    )
    await started.promise
    notifications.backgroundTasks.terminate("tc_cancel_durable")
    await notifications.next

    expect(disposeCount).toBe(1)
    expect(durableConversationId).not.toBe(childId(acknowledgement))
    const reopened = harness.createChildConversation(durableConversationId)
    const messages: ReadonlyArray<ConversationMessage> = (await reopened.buildContext()).messages
    expect(messages.map((message) => message.kind === "user" && typeof message.content === "string" ? message.content : "")).toEqual(["wait", expect.stringContaining("# Delegated Subtask"), "pending cancellation marker"])
    await reopened.dispose()
    expect(harness.store.read({}).length).toBeGreaterThan(0)

    await harness.close()
  })
})
