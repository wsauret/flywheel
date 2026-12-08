import { describe, expect, it } from "bun:test"
import { join } from "node:path"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { createSubagentDispatch } from "../../../../../src/orchestration/modules/subagents/execution/tool.js"
import type { Agent, AgentOptions, AgentRunResult } from "../../../../../src/orchestration/agent-runtime/types.js"
import { createConversationTreeWriterController } from "../../../../../src/orchestration/chat/tree-writer.js"
import { makeContext, makeDeps, TEST_RATIONALE } from "./_fixtures.js"
import { createDurableHarness, notificationRegistry, completed, childId } from "./_durable-harness.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

describe("subagent durable conversation fork and recall", () => {
  it("forks the canonical committed parent history when the live loop missed an external notification", async () => {
    const harness = createDurableHarness(temporaryDirectory("flywheel-subagent-durable-"))
    const parent = createConversationTreeWriterController({
      conversationId: "parent-conversation",
      sessionId: harness.sessionId,
      projectRoot: harness.projectRoot,
      store: asAsyncEventReadSurface(harness.store),
      projectionReader: asAsyncEventReadSurface(harness.store),
      writer: asAsyncEventWriter(harness.store),
    })
    await parent.buildContext()
    parent.beginTurn()
    parent.recordCanonicalMessage({ kind: "user", content: "launch the workflow" })
    parent.recordCanonicalMessage({ kind: "assistant", content: [{ type: "text", text: "workflow started" }] })
    await parent.endTurn()
    const external = createConversationTreeWriterController({
      conversationId: "parent-conversation",
      sessionId: harness.sessionId,
      projectRoot: harness.projectRoot,
      store: asAsyncEventReadSurface(harness.store),
      projectionReader: asAsyncEventReadSurface(harness.store),
      writer: asAsyncEventWriter(harness.store),
    })
    await external.commitSystemTurn("workflow finished", "workflow-completion:child")
    await external.dispose()
    expect(await parent.captureCommittedForkMessages()).toContainEqual({
      kind: "user",
      content: "workflow finished",
      origin: "system",
    })
    parent.beginTurn()
    parent.recordCanonicalMessage({ kind: "assistant", content: [{ type: "text", text: "workflow completed" }] })
    await parent.endTurn()
    parent.beginTurn()
    parent.recordCanonicalMessage({ kind: "user", content: "finish the cutover" })
    parent.recordCanonicalMessage({
      kind: "assistant",
      content: [{
        type: "tool_use",
        id: "fork-call",
        name: "subagent",
        input: { persona: "explorer", prompt: "finish the cutover", fork: true },
      }, {
        type: "tool_use",
        id: "finished-sibling",
        name: "read",
        input: { path: "README.md" },
      }],
    })
    parent.recordCanonicalMessage({
      kind: "toolResult",
      toolUseId: "finished-sibling",
      content: [{ type: "text", text: "finished sibling result" }],
    })
    await parent.flushSavePoint(new Set(["fork-call"]))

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

    const launch = await tool.execute(
      { persona: "explorer", rationale: TEST_RATIONALE, prompt: "finish the cutover", fork: true },
      makeContext({
        projectRoot: harness.projectRoot,
        executionCwd: harness.projectRoot,
        snapshotConversation: () => parent.captureCommittedForkMessages(),
      }),
    )
    expect(launch.outcome).toBe("ok")
    await notifications.next

    expect(attempts).toHaveLength(1)
    const conversation = attempts[0]!.conversation
    if (conversation.kind !== "durable-tree") throw new Error("expected durable child conversation")
    expect(conversation.priorMessages.slice(0, 4)).toEqual([
      { kind: "user", content: "launch the workflow" },
      { kind: "assistant", content: [{ type: "text", text: "workflow started" }] },
      { kind: "user", content: "workflow finished", origin: "system" },
      { kind: "assistant", content: [{ type: "text", text: "workflow completed" }] },
    ])
    await parent.dispose()
    await harness.close()
  })

  it("persists a fork seed and the child's checkpoint in one conversation", async () => {
    const harness = createDurableHarness(temporaryDirectory("flywheel-subagent-durable-"))
    const notifications = notificationRegistry()
    const attempts: AgentOptions[] = []
    const factory = (options: AgentOptions): Agent => {
      attempts.push(options)
      const done = Promise.withResolvers<AgentRunResult>()
      return {
        send(): void {
          void (async () => {
            if (options.conversation.kind !== "durable-tree") throw new Error("expected durable child conversation")
            options.conversation.append({ kind: "user", content: "durable retry checkpoint" })
            await options.conversation.flush?.()
            done.resolve(completed())
          })().catch(done.reject)
        },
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
      { persona: "explorer", rationale: TEST_RATIONALE, prompt: "continue", fork: true },
      makeContext({
        projectRoot: harness.projectRoot,
        executionCwd: harness.projectRoot,
        snapshotConversation: async () => [{ kind: "user", content: "parent fork seed" }],
      }),
    )
    await notifications.next

    expect(attempts).toHaveLength(1)
    const first = attempts[0]!.conversation
    if (first.kind !== "durable-tree") throw new Error("expected durable child conversation")
    expect(first.conversationId).not.toBe(childId(acknowledgement))
    expect(first.priorMessages).toHaveLength(3)
    expect(first.priorMessages[0]).toEqual({ kind: "user", content: "parent fork seed" })
    expect(first.priorMessages[1]).toMatchObject({ kind: "user" })
    expect(first.priorMessages[1]?.content).toContain("continue")
    const reopened = harness.createChildConversation(first.conversationId)
    expect((await reopened.buildContext()).messages).toEqual([...first.priorMessages, { kind: "user", content: "durable retry checkpoint" }])
    await reopened.dispose()

    await harness.close()
  })

  it("recalls precompaction fork and tool context in a retained child", async () => {
    const harness = createDurableHarness(temporaryDirectory("flywheel-subagent-durable-"))
    const parent = harness.createChildConversation("parent-conversation")
    await parent.buildContext()
    parent.beginTurn()
    parent.recordCanonicalMessage({ kind: "user", content: "parent-only cedar marker" })
    await parent.flushSavePoint()
    await parent.dispose()
    const sibling = harness.createChildConversation("sibling-conversation")
    await sibling.buildContext()
    sibling.beginTurn()
    sibling.recordCanonicalMessage({ kind: "user", content: "sibling-only birch marker" })
    await sibling.flushSavePoint()
    await sibling.dispose()

    const notifications = notificationRegistry()
    const attempts: AgentOptions[] = []
    let recallEntryId = ""
    const failures: unknown[] = []
    const toolResultText = "tool result contains obsidian-recall marker and complete diagnostic output"
    const factory = (options: AgentOptions): Agent => {
      attempts.push(options)
      const done = Promise.withResolvers<AgentRunResult>()
      return {
        send(): void {
          void (async () => {
            if (options.conversation.kind !== "durable-tree") throw new Error("expected durable child conversation")
            const recall = options.runtimeSurfaces?.recall
            if (!recall) throw new Error("expected child-local recall")
              options.conversation.append({
                kind: "assistant",
                content: [{
                  type: "tool_use",
                  id: "tool_precompaction",
                  name: "search",
                  input: { pattern: "obsidian-recall" },
                }],
              })
              options.conversation.append({
                kind: "toolResult",
                toolUseId: "tool_precompaction",
                content: [{ type: "text", text: toolResultText }],
              })
              await options.conversation.flush?.()
              const hit = (await recall({ scope: "lineage", query: "obsidian-recall" })).hits.find(
                (candidate) => candidate.role === "tool_result",
              )
              if (!hit) throw new Error("expected durable tool-result recall hit")
              recallEntryId = hit.entryId
              const compacted = await options.conversation.recordCompaction?.({
                tokensBefore: 10_000,
                additions: [],
                after: "continue",
                measureTokensAfter: () => 1,
              })
              if (!compacted) throw new Error("expected compaction result")
            expect(compacted).toEqual([])
            const toolSearch = await recall({ scope: "lineage", query: "obsidian-recall" })
            expect(toolSearch.hits.some((entry) => entry.entryId === recallEntryId)).toBe(true)
            expect((await recall({ scope: "lineage", query: "willow" })).hits).toHaveLength(1)
            expect((await recall({ scope: "all", query: "cedar" })).hits).toHaveLength(0)
            expect((await recall({ scope: "all", query: "birch" })).hits).toHaveLength(0)
            const expanded = await recall({ scope: "lineage", expand: [recallEntryId], offset: 0, limit: 8_000 })
            expect(expanded.invalidExpand).toBeUndefined()
            expect(expanded.hits[0]).toMatchObject({ entryId: recallEntryId, text: expect.stringContaining(toolResultText) })
            done.resolve(completed())
          })().catch((error: unknown) => {
            failures.push(error)
            done.reject(error)
          })
        },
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

    await tool.execute(
      { persona: "explorer", rationale: TEST_RATIONALE, prompt: "inspect the marker", fork: true },
      makeContext({
        projectRoot: harness.projectRoot,
        executionCwd: harness.projectRoot,
        snapshotConversation: async () => [{ kind: "user", content: "fork seed willow marker" }],
      }),
    )
    await notifications.next

    expect(attempts).toHaveLength(1)
    expect(failures).toEqual([])
    expect(recallEntryId).not.toBe("")
    await harness.close()
  })

  it("binds recall to each child conversation", async () => {
    const harness = createDurableHarness(temporaryDirectory("flywheel-subagent-durable-"))
    const observedHits: number[] = []
    let dispatch = 0
    const runDispatch = async (marker: string, query: string): Promise<void> => {
      const notifications = notificationRegistry()
      const factory = (options: AgentOptions): Agent => {
        const done = Promise.withResolvers<AgentRunResult>()
        return {
          send(): void {
            void (async () => {
              if (options.conversation.kind !== "durable-tree") throw new Error("expected durable child conversation")
              const recall = options.runtimeSurfaces?.recall
              if (!recall) throw new Error("expected child-local recall")
              options.conversation.append({ kind: "user", content: marker })
              await options.conversation.flush?.()
              observedHits.push((await recall({ scope: "lineage", query })).hits.length)
              done.resolve(completed())
            })().catch(done.reject)
          },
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
      await tool.execute(
        { persona: "explorer", rationale: TEST_RATIONALE, prompt: `dispatch ${dispatch++}` },
        makeContext({ projectRoot: harness.projectRoot, executionCwd: harness.projectRoot }),
      )
      await notifications.next
    }

    await runDispatch("first child zebrafinch marker", "zebrafinch")
    await runDispatch("second child own marker", "zebrafinch")

    expect(observedHits).toEqual([1, 0])
    await harness.close()
  })
})
