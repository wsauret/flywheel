import { expect, test } from "bun:test"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { makeContext, TEST_RATIONALE } from "../../agent-runtime/subagent/_fixtures.js"
import { childIds, createRoot, heldRunner, runs, subagentChildHarnesses, waitForSettled } from "./_subagent-child-fixtures.js"
import { deliverSessionInput } from "../../../../../src/orchestration/session/control/messaging/session-input-delivery.js"
import { subagentTasks } from "../../../../../src/orchestration/modules/subagents/agent-tasks.js"
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message.js"
import { runAgentLoop } from "../../../../../src/orchestration/agent-runtime/loop/agent-loop.js"
import { stableSystemPrompt } from "../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js"
import { makeCaptureClient } from "../../agent-runtime/context/_loop-fixtures.js"
import { RequestToolMap } from "../../../../helpers/request-tool-surface.js"
import { asAsyncEventReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js"
import { dispatchTool, makeMockOwnedProcess, streamOf } from "../../agent-runtime/tools/bash/_bash-fixtures.js"
import { makeContext as makeToolContext } from "../../agent-runtime/tools/_fixtures.js"
import { publicationBrief, publicationHandoff, publicationScope } from "../../../../../src/orchestration/modules/subagents/execution/publication.js"
import { createHandoffTool } from "../../../../../src/orchestration/agent-runtime/tools/sessions/handoff.js"
import type { ToolContext } from "../../../../../src/orchestration/agent-runtime/tools/types.js"
import { createConversationTreeWriterController } from "../../../../../src/orchestration/chat/tree-writer.js"

const createHarness = subagentChildHarnesses()
const input = {
  persona: "ship", prompt: "Publish the verified change.", rationale: TEST_RATIONALE,
  publication: [{ repository: ".", files: ["selected.ts"] }],
}

/** Git for a repository at `root` whose branch main pushes to origin, where `merge` is the selected and remote revision. */
function gitDouble(root: string, merge: string, remotes = "origin", ignored = ""): ToolContext["spawnOwned"] {
  return async (args) => {
    const output = new Map([
      ["rev-parse", root], ["branch", "main"], ["for-each-ref", `${merge}\0origin\0`],
      ["remote", args.includes("get-url") ? "local-remote" : remotes],
      ["log", merge], ["ls-tree", "100644 blob integrated\tselected.ts\0"], ["ls-remote", `${merge}\trefs/heads/main`],
    ])
    return makeMockOwnedProcess({ stdout: streamOf(args[2] === "check-ignore" ? ignored : output.get(args[3] ?? "") ?? "") })
  }
}

test("Ship alone requires the publication scope and reports an unverified handoff independently of child completion", async () => {
  const held = heldRunner()
  const harness = createHarness(held.createAgent)
  try {
    const root = await createRoot(harness.manager)
    const tool = harness.tool(root.sessionId, { agentRegistry: repoDefinitions().personas() })
    const context = makeContext({ conversationId: root.conversationId, toolUseId: "publish" })
    const missing = await tool.execute({ ...input, publication: undefined }, { ...context, toolUseId: "missing" })
    expect(missing.content).toContain("publication")
    expect((await tool.execute(input, context)).outcome).toBe("ok")
    const handoff = held.options[0]?.runtimeSurfaces?.handoff
    const accept = handoff?.schema?.accept
    if (!accept || !handoff) throw new Error("Ship needs its own acceptance contract")
    const refusal = { summary: "Not published. Another chat owns unpublished Watch changes.", files_modified: [] }
    expect((await accept(refusal, context)).ok).toBe(false)
    const outcome = await accept({
      ...refusal,
      publications: [{ repository: ".", problem: "git", detail: "Concurrent changes", recovery: "Publish whole selected files." }],
    }, context)
    if (!outcome.ok) throw new Error(outcome.issues.join("\n"))
    handoff.onContent(outcome.payload)
    held.results[0]?.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "completed" } })
    await waitForSettled(harness, root.sessionId)
    expect(harness.backgroundTasks.processRecords()[0]?.status).toBe("completed")
    const messages: ConversationMessage[] = [
      { kind: "user", origin: "system", content: "Runtime resumed." },
      { kind: "user", origin: "human", content: "What is the status?" },
    ]
    let sealed = ""
    const notices: string[] = []
    const runLoop = async (owner: { readonly sessionId: string; readonly conversationId?: string }) => {
      const { client, capturedMessages } = makeCaptureClient([1, 2].map(() => ({ events: [
        { kind: "text_delta" as const, blockKey: "text", text: "Done." },
        { kind: "done" as const, stopReason: "end_turn" as const },
      ] })))
      await runAgentLoop({
        ...owner, client, tools: new RequestToolMap(), systemPrompt: stableSystemPrompt("test"),
        instruction: null, executionCwd: harness.projectRoot, userDataRoot: harness.projectRoot, projectRoot: harness.projectRoot,
        providerSessionKey: "root", promptCacheKey: "root", artifactScopeId: "root", retrievalSessionId: "root",
        seed: { kind: "resume", priorMessages: messages }, persistence: { history: { append: () => {} } },
        sessionEventReader: asAsyncEventReadSurface(harness.store),
        completeOnIdle: { seal: (answer) => { sealed = answer; return true } },
        onEvent: () => {}, onSystemMessage: (notice) => notices.push(notice),
      })
      return capturedMessages
    }
    // A learning review runs beside the conversation, under the same session, and owes none of its publications.
    expect(await runLoop({ sessionId: root.sessionId })).toHaveLength(1)
    const capturedMessages = await runLoop(root)
    expect(capturedMessages).toHaveLength(2)
    expect(JSON.stringify(capturedMessages[1])).toContain("Publish whole selected files.")
    // A retry without progress gets no second reminder, and the runtime tells the person nothing itself.
    expect(notices).toEqual([])
    expect(sealed).toBe("Done.")
    const recovery = await subagentTasks.completionReminder?.(harness.reader, root.sessionId, [], root.conversationId)
    if (!recovery) throw new Error("Expected a recovery instruction")
    // Without the Ship agent the chat cannot retry, so the reminder asks only for the report that the person needs.
    const unpublishable = await subagentTasks.completionReminder?.(harness.reader, root.sessionId, [], root.conversationId, (term) => term !== "persona:ship")
    expect(unpublishable).toContain("You cannot publish now. Tell the person that these files are not published, and why.")
    expect(unpublishable).not.toContain("delegate")
    const cancelled: ConversationMessage[] = [...messages, { kind: "user", origin: "human", content: "Cancel publication." }]
    expect(await subagentTasks.completionReminder?.(harness.reader, root.sessionId, cancelled, root.conversationId)).toBeUndefined()
    const conversation = createConversationTreeWriterController({
      ...root, projectRoot: harness.projectRoot, store: harness.reader, projectionReader: harness.reader, writer: harness.writer,
    })
    try {
      await conversation.commitSystemTurn(recovery)
      expect(await subagentTasks.completionReminder?.(asAsyncEventReadSurface(harness.store), root.sessionId, [], root.conversationId)).toBeUndefined()
    } finally { await conversation.dispose() }
  } finally {
    for (const result of held.results) result.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "aborted" } })
    await harness.close()
  }
})

test("configuring the missing remote clears the original failure even when unread input decorates the rechecked merge receipt", async () => {
  const held = heldRunner()
  const harness = createHarness(held.createAgent)
  try {
    const root = await createRoot(harness.manager)
    const tool = harness.tool(root.sessionId, { agentRegistry: repoDefinitions().personas() })
    const merge = "a".repeat(40)
    const claim = { repository: ".", remote: "origin", branch: "main", commit: merge }
    for (const attempt of [0, 1]) {
      const spawnOwned = gitDouble(harness.projectRoot, merge, attempt ? "origin" : "")
      const context = { ...makeContext({ conversationId: root.conversationId, executionCwd: harness.projectRoot, toolUseId: `publish-${attempt}` }), spawnOwned }
      expect((await tool.execute(input, context)).outcome).toBe("ok")
      const handoff = held.options[attempt]?.runtimeSurfaces?.handoff
      const child = (await childIds(harness.manager, root.sessionId)).at(-1)
      if (!child || !handoff?.schema?.accept) throw new Error("Expected Ship")
      const outcome = await handoff.schema.accept({ summary: "Published", files_modified: ["selected.ts"], publications: [claim] }, context)
      if (!outcome.ok) throw new Error(outcome.issues.join("\n"))
      if (attempt) {
        const delivery = { manager: harness.manager, projectionReader: harness.reader, eventWriter: harness.writer }
        await deliverSessionInput(delivery, child, { text: "unread note", producer: { kind: "session", ...root, toolUseId: "question", hop: 0, envelope: { name: "Root", relation: "parent", waits: false } } })
      }
      handoff.onContent(outcome.payload)
      held.results[attempt]?.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "completed" } })
      await waitForSettled(harness, root.sessionId)
      const reminder = await subagentTasks.completionReminder?.(harness.reader, root.sessionId, [], root.conversationId)
      if (attempt) {
        expect(runs(harness.store, child)[0]?.result).toContain("<returned_messages")
        expect(reminder).toBeUndefined()
      } else expect(reminder).toStartWith("[publication recovery:")
    }
  } finally {
    for (const result of held.results) result.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "aborted" } })
    await harness.close()
  }
})

test("a verified publication of a failed file on the same destination clears the failure under another file list", async () => {
  const held = heldRunner()
  const harness = createHarness(held.createAgent)
  try {
    const root = await createRoot(harness.manager)
    const tool = harness.tool(root.sessionId, { agentRegistry: repoDefinitions().personas() })
    const merge = "a".repeat(40)
    const spawnOwned = gitDouble(harness.projectRoot, merge)
    const attempts = [
      { files: ["selected.ts"], claim: { repository: ".", problem: "git", detail: "Concurrent changes", recovery: "Publish whole selected files." } },
      { files: ["selected.ts", "other.ts"], claim: { repository: ".", remote: "origin", branch: "main", commit: merge } },
    ]
    for (const [attempt, { files, claim }] of attempts.entries()) {
      const context = { ...makeContext({ conversationId: root.conversationId, executionCwd: harness.projectRoot, toolUseId: `publish-${attempt}` }), spawnOwned }
      expect((await tool.execute({ ...input, publication: [{ repository: ".", files }] }, context)).outcome).toBe("ok")
      const handoff = held.options[attempt]?.runtimeSurfaces?.handoff
      if (!handoff?.schema?.accept) throw new Error("Expected Ship")
      const outcome = await handoff.schema.accept({ summary: "Published", files_modified: files, publications: [claim] }, context)
      if (!outcome.ok) throw new Error(outcome.issues.join("\n"))
      handoff.onContent(outcome.payload)
      held.results[attempt]?.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "completed" } })
      await waitForSettled(harness, root.sessionId)
      const reminder = await subagentTasks.completionReminder?.(harness.reader, root.sessionId, [], root.conversationId)
      if (attempt) expect(reminder).toBeUndefined()
      else expect(reminder).toContain("Concurrent changes")
    }
  } finally {
    for (const result of held.results) result.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "aborted" } })
    await harness.close()
  }
})

test("a Ship dispatch of files that a nested or ignoring repository owns is refused with the corrected selection", async () => {
  const held = heldRunner()
  const harness = createHarness(held.createAgent)
  try {
    const root = await createRoot(harness.manager)
    const tool = harness.tool(root.sessionId, { agentRegistry: repoDefinitions().personas() })
    await mkdir(join(harness.projectRoot, "private", ".git"), { recursive: true })
    const spawnOwned = gitDouble(harness.projectRoot, "a".repeat(40), "origin", "secret.env\0")
    const context = { ...makeContext({ conversationId: root.conversationId, executionCwd: harness.projectRoot, toolUseId: "publish" }), spawnOwned }
    const files = ["private/scripts/sync-inspiration.ts", "./private/docs/plan.md", "secret.env", "selected.ts"]
    const result = await tool.execute({ ...input, publication: [{ repository: ".", files }] }, context)
    expect(result.outcome).toBe("error")
    expect(result.content).toBe("Publication refused before it started. These files belong to the nested repository `private`: send repository \"private\" with files `scripts/sync-inspiration.ts`, `docs/plan.md`. Repository \".\" ignores `secret.env`, so Git cannot publish them.")
    expect(held.options).toEqual([])
  } finally {
    await harness.close()
  }
})

test("an interrupted push needs fresh evidence of the selected commit, including after the destination advances", async () => {
  const base = "a".repeat(40)
  const commit = "b".repeat(40)
  const tip = "c".repeat(40)
  let contains = false
  let stagedOnly = false
  const executionCwd = makeContext().executionCwd
  const spawnOwned: ToolContext["spawnOwned"] = async (args) => {
    const output = new Map([
      ["rev-parse", executionCwd], ["branch", "main"], ["for-each-ref", `${base}\0origin\0`],
      ["remote", args.includes("get-url") ? "local-remote" : "origin"], ["status", " M selected.ts\0"],
      ["ls-remote", `${tip}\trefs/heads/main`],
      ["write-tree", "d".repeat(40)],
      ["ls-tree", stagedOnly && args.includes(commit) ? "100644 blob partial\tselected.ts\0" : "100644 blob whole\tselected.ts\0"],
    ])
    const code = args.includes("merge-base") && args.at(-1) === tip && !contains ? 1 : 0
    return makeMockOwnedProcess({
      stdout: streamOf(output.get(args[3] ?? "") ?? ""),
      exited: Promise.resolve({ code, signal: null, statusOf: "payload", ownership: "surrendered" }),
    })
  }
  const brief = await publicationBrief(input.publication, input.prompt, { executionCwd, spawnOwned })
  const scope = "brief" in brief ? publicationScope(brief.brief) : undefined
  if (!scope) throw new Error("Missing the recorded scope")
  const tool = createHandoffTool({ schema: publicationHandoff(scope) })
  const results: unknown[] = []
  const context = makeToolContext({ executionCwd, spawnOwned, handoff: { onContent: (result) => { results.push(result) } } })
  const claim = (id: string) => ({
    summary: "Published", files_modified: ["selected.ts"],
    publications: [{ repository: ".", remote: "origin", branch: "main", commit: id }],
  })
  await tool.execute(claim(commit), { ...context, signal: AbortSignal.abort() })
  expect(results).toEqual([])
  await dispatchTool(tool, claim(commit), context)
  contains = true
  await dispatchTool(tool, claim(base), context)
  stagedOnly = true
  await dispatchTool(tool, claim(commit), context)
  stagedOnly = false
  await dispatchTool(tool, claim(commit), context)
  expect(results).toMatchObject([
    { publications: [{ verified: false, problem: "verification" }] },
    { publications: [{ verified: false }] },
    { publications: [{ verified: false, detail: expect.stringContaining("contents") }] },
    { publications: [{ verified: true, commit, tip }] },
  ])
})
