import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, realpath, rm } from "node:fs/promises"
import { join } from "node:path"
import { projectFolders, temporaryDirectories } from "../../../../helpers/directories.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { makeContext, TEST_RATIONALE } from "../../agent-runtime/subagent/_fixtures.js"
import { childIds, createRoot, heldRunner, runs, subagentChildHarnesses, waitForSettled } from "./_subagent-child-fixtures.js"
import { deliverSessionInput } from "../../../../../src/orchestration/session/control/messaging/session-input-delivery.js"
import { prepareSessionFactAppend } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js"
import { buildSubagentPrompted } from "../../../../../src/orchestration/modules/subagents/history/subagent-run-fact-writers.js"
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
const temporaryDirectory = temporaryDirectories()
const input = {
  persona: "ship", prompt: "Publish the verified change.", rationale: TEST_RATIONALE,
  publication: [{ repository: ".", files: ["selected.ts"] }],
}
const commit = "b".repeat(40)
const tip = "c".repeat(40)
const published = { repository: ".", remote: "origin", branch: "main", commit }

/** Git for the checkout `root` of the repository `gitDirectory`. The remote's only branch, main, is at `tip` and holds `commit`, which this checkout's HEAD does not contain. */
function gitDouble(root: string, gitDirectory: string, { ignored = "", unreadable = false } = {}): NonNullable<ToolContext["spawnOwned"]> {
  return async (args, options) => {
    if (!options?.cwd || !existsSync(options.cwd)) throw new Error("ENOENT")
    const has = (word: string) => args.includes(word)
    const answers = new Map<string, { code?: number; stdout?: string }>([
      ["rev-parse", { stdout: `${root}\n${gitDirectory}\n` }],
      ["check-ignore", { code: ignored ? 0 : 1, stdout: ignored }],
      ["remote", { stdout: "https://user:secret@host.invalid/repository.git\n" }],
      ["ls-remote", unreadable ? { code: 128 } : { stdout: has("refs/heads/main") ? `${tip}\trefs/heads/main\n` : "" }],
      ["merge-base", { code: has(commit) && args.at(-1) === tip ? 0 : 128 }],
    ])
    const { code = 0, stdout = "" } = answers.get(args.find((word) => answers.has(word)) ?? "") ?? {}
    return makeMockOwnedProcess({ stdout: streamOf(stdout), exited: Promise.resolve({ code, signal: null, statusOf: "payload", ownership: "surrendered" }) })
  }
}

/** Creates the Git directory that the named checkouts of one repository share, and then those checkouts. */
async function checkouts(root: string, ...names: string[]) {
  const paths = ["shared.git", ...names].map((name) => join(root, name))
  await Promise.all(paths.map((path) => mkdir(path, { recursive: true })))
  return paths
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
        instruction: null, executionCwd: harness.projectRoot, userDataRoot: harness.projectRoot, ...projectFolders(harness.projectRoot),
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
      ...root, ...projectFolders(harness.projectRoot), store: harness.reader, projectionReader: harness.reader, writer: harness.writer,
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

interface Attempt {
  publication?: typeof input.publication
  claim: object
  executionCwd: string
  spawnOwned?: ToolContext["spawnOwned"]
  /** Runs while the Ship run is still open. */
  beforeEnd?: (child: string, runId: string) => Promise<void>
}

/** Runs `use` in one chat. Each `ship` call ends a Ship run with the claim and gives the reminder that the chat then owes. */
async function withShippingChat(use: (ship: (attempt: Attempt) => Promise<string | undefined>, harness: ReturnType<typeof createHarness>, root: Awaited<ReturnType<typeof createRoot>>) => Promise<void>) {
  const held = heldRunner()
  const harness = createHarness(held.createAgent)
  try {
    const root = await createRoot(harness.manager)
    const tool = harness.tool(root.sessionId, { agentRegistry: repoDefinitions().personas() })
    await use(async ({ publication = input.publication, claim, executionCwd, spawnOwned, beforeEnd }) => {
      const attempt = held.options.length
      const context = { ...makeContext({ conversationId: root.conversationId, executionCwd, toolUseId: `publish-${attempt}` }), spawnOwned }
      expect((await tool.execute({ ...input, publication }, context)).outcome).toBe("ok")
      const handoff = held.options[attempt]?.runtimeSurfaces?.handoff
      const child = (await childIds(harness.manager, root.sessionId)).at(-1)
      const run = child && runs(harness.store, child)[0]
      if (!run || !handoff?.schema?.accept) throw new Error("Expected Ship")
      const outcome = await handoff.schema.accept({ summary: "Done", files_modified: [], publications: [claim] }, context)
      if (!outcome.ok) throw new Error(outcome.issues.join("\n"))
      await beforeEnd?.(child, run.childRunId)
      handoff.onContent(outcome.payload)
      held.results[attempt]?.resolve({ servedRequests: 1, durationMs: 1, terminal: { kind: "completed" } })
      await waitForSettled(harness, root.sessionId)
      return subagentTasks.completionReminder?.(harness.reader, root.sessionId, [], root.conversationId)
    }, harness, root)
  } finally {
    for (const result of held.results) result.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "aborted" } })
    await harness.close()
  }
}

test("a retry with Git available clears the failure of a dispatch that found no repository, even when unread input decorates its receipt", async () => {
  await withShippingChat(async (ship, harness, root) => {
    const [gitDirectory = "", checkout = ""] = await checkouts(harness.projectRoot, "checkout")
    expect(await ship({ claim: published, executionCwd: checkout })).toStartWith("[publication recovery:")
    let decorated = ""
    const reminder = await ship({
      claim: published, executionCwd: checkout, spawnOwned: gitDouble(checkout, gitDirectory),
      beforeEnd: async (child) => {
        decorated = child
        const delivery = { manager: harness.manager, projectionReader: harness.reader, eventWriter: harness.writer }
        await deliverSessionInput(delivery, child, { text: "unread note", producer: { kind: "session", ...root, toolUseId: "question", hop: 0, envelope: { name: "Root", relation: "parent", waits: false } } })
      },
    })
    expect(runs(harness.store, decorated)[0]?.result).toContain("<returned_messages")
    expect(reminder).toBeUndefined()
  })
})

test("a verified publication of a failed file clears the failure from another checkout, file list, and destination, but not from another repository", async () => {
  await withShippingChat(async (ship, harness) => {
    const [gitDirectory = "", first = "", second = "", other = ""] = await checkouts(harness.projectRoot, "first", "second", "other")
    const failure = { repository: ".", problem: "git", detail: "Concurrent changes", recovery: "Publish whole selected files." }
    const named = [{ repository: ".", files: ["./selected.ts"], remote: "origin", branch: "side" }]
    expect(await ship({ publication: named, claim: failure, executionCwd: first, spawnOwned: gitDouble(first, gitDirectory) })).toContain("Concurrent changes")
    expect(await ship({ claim: published, executionCwd: other, spawnOwned: gitDouble(other, other) })).toContain("Concurrent changes")
    const wider = [{ repository: ".", files: ["other.ts", "selected.ts"] }]
    expect(await ship({ publication: wider, claim: published, executionCwd: second, spawnOwned: gitDouble(second, gitDirectory) })).toBeUndefined()
  })
})

/** The first line that v0.1.7 recorded for a dispatch from a checkout of the repository `gitDirectory`. */
const releasedLine = (gitDirectory: string) => `Publication scope: ${JSON.stringify([{
  repository: ".", files: ["selected.ts"], remote: "origin", branch: "main",
  destination: {
    remote: "origin", branch: "main", urlHash: "1".repeat(64), repositoryId: new Bun.CryptoHasher("sha256").update(gitDirectory).digest("hex"),
    base: "a".repeat(40), contents: "2".repeat(64),
  },
}])}\nPublish the verified change.`

test("a failure that v0.1.7 recorded is cleared by a verified publication from another checkout", async () => {
  await withShippingChat(async (ship, harness) => {
    const [gitDirectory = "", first = "", second = ""] = await checkouts(harness.projectRoot, "first", "second")
    const reminder = await ship({
      claim: { repository: ".", problem: "verification", detail: "Destination does not match the recorded dispatch", recovery: "Retry publication." }, executionCwd: first,
      beforeEnd: async (child, childRunId) => {
        await harness.writer.append(prepareSessionFactAppend(child, buildSubagentPrompted({ childRunId, prompt: releasedLine(gitDirectory), task: input.prompt, toolNames: [] })))
      },
    })
    expect(reminder).toContain("Destination does not match")
    expect(await ship({ claim: published, executionCwd: second, spawnOwned: gitDouble(second, gitDirectory) })).toBeUndefined()
  })
})

test("a Ship dispatch of files that a nested or ignoring repository owns is refused with the corrected selection", async () => {
  const held = heldRunner()
  const harness = createHarness(held.createAgent)
  try {
    const root = await createRoot(harness.manager)
    const tool = harness.tool(root.sessionId, { agentRegistry: repoDefinitions().personas() })
    await mkdir(join(harness.projectRoot, "private", ".git"), { recursive: true })
    const spawnOwned = gitDouble(harness.projectRoot, join(harness.projectRoot, ".git"), { ignored: "secret.env\0" })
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

const toMain = { ...input.publication[0], remote: "origin", branch: "main" }
const missing = "d".repeat(40)
test.each([
  { name: "a merge that the caller's HEAD does not contain", selection: toMain },
  { name: "a destination that the request did not name" },
  { name: "a checkout that is gone at the check", removed: true },
  { name: "a dispatch that v0.1.7 recorded", released: true },
  { name: "another destination than the request named", selection: toMain, claim: { branch: "side" }, refused: "the request named origin/main, but the files were published to origin/side", recovery: "origin/main" },
  { name: "a commit that the branch does not hold", claim: { commit: missing }, refused: "origin/main is at ccccccccc, which does not contain ddddddddd" },
  { name: "a branch that the remote does not have", claim: { branch: "side" }, refused: "origin has no branch side" },
  { name: "a remote that cannot be read", unreadable: true, refused: "could not read origin (git ls-remote failed with exit code 128)", recovery: "do not push again" },
  { name: "a requested pull request without its URL", selection: { ...toMain, pull_request: true }, refused: "the report gives no URL of the requested pull request" },
])("the check of $name asks the remote for the commit that Ship names", async ({ selection = input.publication[0], claim, removed, released, unreadable, refused, recovery = "" }) => {
  const [gitDirectory = "", executionCwd = ""] = await checkouts(await realpath(temporaryDirectory("flywheel-ship-")), "checkout")
  const spawnOwned = gitDouble(executionCwd, gitDirectory, { unreadable })
  const dispatch = await publicationBrief([selection], input.prompt, { executionCwd, spawnOwned })
  const scope = publicationScope(released ? releasedLine(gitDirectory) : "brief" in dispatch ? dispatch.brief : "")
  if (!scope) throw new Error("Missing the recorded scope")
  if (removed) await rm(executionCwd, { recursive: true })
  const tool = createHandoffTool({ schema: publicationHandoff(scope) })
  const results: unknown[] = []
  const context = makeToolContext({ executionCwd, spawnOwned, handoff: { onContent: (result) => { results.push(result) } } })
  const report = { summary: "Published", files_modified: ["selected.ts"], publications: [{ ...published, ...claim }] }
  await tool.execute(report, { ...context, signal: AbortSignal.abort() })
  expect(results).toEqual([])
  await dispatchTool(tool, report, context)
  expect(results).toMatchObject([{ publications: [refused === undefined
    ? { verified: true, commit, tip }
    : { verified: false, problem: "verification", detail: refused, recovery: expect.stringContaining(recovery) }] }])
  expect(JSON.stringify(results)).not.toContain("secret")
})
