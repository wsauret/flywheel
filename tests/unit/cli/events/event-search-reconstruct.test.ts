import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { Database } from "bun:sqlite"
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { runEventSearch } from "../../../../src/cli/events/event-search"
import { formatReconstruction } from "../../../../src/cli/events/event-search-format"
import * as hardExitClock from "../../../../src/infra/process/workers/hard-exit-clock"
import { createSqliteEventStore } from "../../../../src/infra/substrate/store/sqlite-event-store"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../src/infra/platform/files/paths"
import { resolveDebugLogDirectory } from "../../../../src/infra/diagnostics/debug-log"
import { appendProviderRequestFacts, auditTool, providerRequestFacts } from "../../orchestration/session/_provider-request-audit-fixtures"
import { buildSessionContext } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-context"
import { createConversationTree } from "../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { sharedPromptTextWriter, sharePromptText } from "../../../../src/orchestration/workspace-state/migrations/shared-prompt-text"
import { prepareWorkspaceState } from "../../../../src/orchestration/workspace-state/workspace-state"
import { temporaryDirectories, testDirectories, projectFolders } from "../../../helpers/directories"
import { projectStateDir } from "../../../../src/infra/platform/files/project-state-directory.js"
import { section, SEPARATOR, storeInline } from "../../../helpers/shared-prompt-facts"

const temporaryDirectory = temporaryDirectories()
let tmpDir: string

beforeEach(() => {
  const directories = testDirectories(temporaryDirectory("event-search-reconstruct-"))
  tmpDir = directories.projectRoot
  prepareWorkspaceState(directories).generation.release()
})

afterEach(() => {
  process.exitCode = 0
})

/** What `flywheel events search --session <sessionId> --reconstruct
 *  <requestId>` prints, with `flags` after it. The command's hard-exit clock
 *  is a Worker, which this test does not start. */
async function reconstruct(sessionId: string, requestId: string, ...flags: string[]): Promise<{ readonly out: string; readonly err: string }> {
  const out: string[] = []
  const err: string[] = []
  const clock = spyOn(hardExitClock, "startHardExitClock").mockImplementation(() => ({ cancel: async () => {} }))
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(" ")) })
  const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => { err.push(args.map(String).join(" ")) })
  try {
    await runEventSearch(["--session", sessionId, "--reconstruct", requestId, ...flags], projectFolders(tmpDir))
  } finally {
    clock.mockRestore()
    log.mockRestore()
    error.mockRestore()
  }
  return { out: out.join("\n"), err: err.join("\n") }
}

const tools = [auditTool("read", "Read")]

// A workflow member's audit facts live on `workflow:<sessionId>`, not on its
// session aggregate.
async function recordFirstOfTurnRequest(
  sessionId: string,
  conversationId: string,
  auditAggregate: "session" | "workflow" = "session",
  systemPrompt = "be helpful",
  offered = tools,
): Promise<string> {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
  const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
  await tree.appendMessage({ kind: "user", content: "first question" })
  const leafEntryId = await tree.getLeafId()
  const context = buildSessionContext(await tree.getBranch())
  await tree.dispose()

  const auditStore: Pick<typeof store, "append"> = {
    append: (fact) => store.append({ ...fact, aggregateId: `${auditAggregate}:${sessionId}` }),
  }
  const requestId = await appendProviderRequestFacts(auditStore, sessionId, {
    requestId: crypto.randomUUID(),
    identity: { providerSessionKey: conversationId, conversationId }, turn: 1, promptKind: "chat",
    systemPrompt,
    messages: context.messages,
    messageCount: context.messages.length,
    estimatedContextTokens: 10, contextWindow: 200_000,
    tools: offered, omittedTools: [],
    attemptStaticTokens: 1, interactionProfileId: "default",
    model: "m", accessProvider: "anthropic_api", modelFamily: "anthropic",
    treeLeafEntryId: leafEntryId,
  })
  store.close()
  return requestId
}

// Mirrors the live recorder: audit facts land in the debug log as JSONL
// records of {ts, sessionId, type, actor, payload}; the conversation tree
// stays durable in the store.
async function recordFirstOfTurnRequestInDebugLog(sessionId: string, conversationId: string): Promise<string> {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(tmpDir)))
  const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
  await tree.appendMessage({ kind: "user", content: "first question" })
  const leafEntryId = await tree.getLeafId()
  const context = buildSessionContext(await tree.getBranch())
  await tree.dispose()
  store.close()

  const requestId = crypto.randomUUID()
  const facts = await providerRequestFacts({
    requestId,
    identity: { providerSessionKey: conversationId, conversationId }, turn: 1, promptKind: "chat",
    systemPrompt: "be helpful",
    messages: context.messages,
    messageCount: context.messages.length,
    estimatedContextTokens: 10, contextWindow: 200_000,
    tools, omittedTools: [],
    attemptStaticTokens: 1, interactionProfileId: "default",
    model: "m", accessProvider: "anthropic_api", modelFamily: "anthropic",
    treeLeafEntryId: leafEntryId,
  }, {})
  const logDir = resolveDebugLogDirectory({ stateDir: projectStateDir(tmpDir) })
  mkdirSync(logDir, { recursive: true })
  writeFileSync(
    join(logDir, "2026-01-01T000000000Z-1-test.jsonl"),
    facts.map((fact, index) => `${JSON.stringify({
      ts: 1000 + index,
      sessionId,
      type: fact.type,
      actor: fact.actor,
      payload: fact.payload,
    })}\n`).join(""),
  )
  return requestId
}

describe("events search --reconstruct", () => {
  test("verifies a first-of-turn request by id and refuses a different id in that session", async () => {
    const sessionId = "cli-recon-1"
    const requestId = await recordFirstOfTurnRequest(sessionId, "conv-cli-recon-1")

    expect(JSON.parse((await reconstruct(sessionId, requestId, "--json")).out)).toMatchObject({ requestId, kind: "reconstructed", verified: true, systemPrompt: "be helpful", tools })

    const text = (await reconstruct(sessionId, requestId)).out
    expect(text).toContain("verified=true")
    expect(text).toContain("be helpful")
    expect(text).not.toContain("mid-turn")

    expect(await reconstruct(sessionId, "no-such-request")).toEqual({
      out: "",
      err: `no provider request no-such-request in session ${sessionId}`,
    })
    expect(process.exitCode).toBe(1)
  })

  test("reconstructs a workflow member's request from its workflow aggregate", async () => {
    const sessionId = "cli-recon-workflow"
    const requestId = await recordFirstOfTurnRequest(sessionId, "conv-cli-recon-workflow", "workflow")

    expect(JSON.parse((await reconstruct(sessionId, requestId, "--json")).out)).toMatchObject({ kind: "reconstructed", verified: true, systemPrompt: "be helpful", tools })
  })

  test("verifies a request whose prompt and tools the store shares, also after the conversion of older rows", async () => {
    const sessionId = "cli-recon-shared"
    const systemPrompt = [section("stable"), section("session")].join(SEPARATOR)
    const offered = [auditTool("read", section("Read"))]
    const requestId = await recordFirstOfTurnRequest(sessionId, "conv-cli-recon-shared", "session", systemPrompt, offered)
    const dbFile = resolveEventStoreDbFile(projectStateDir(tmpDir))
    const stored = () => {
      using db = new Database(dbFile, { readonly: true })
      return db.query("select type, version from event where type in ('prompt.assembled', 'tool_surface.selected') order by type").all()
    }
    const shared = [{ type: "prompt.assembled", version: 6 }, { type: "tool_surface.selected", version: 6 }]
    const request = { requestId, kind: "reconstructed", verified: true, systemPrompt, tools: offered }
    const reconstructed = async () => JSON.parse((await reconstruct(sessionId, requestId, "--json")).out)
    expect(stored()).toEqual(shared)
    expect(await reconstructed()).toMatchObject(request)

    const store = createSqliteEventStore(dbFile)
    const inline = store.read({ types: ["prompt.assembled", "tool_surface.selected"] })
    store.close()
    {
      using db = new Database(dbFile)
      storeInline(db, inline)
    }
    expect(stored()).toEqual(shared.map(({ type }) => ({ type, version: 5 })))
    await sharePromptText(dbFile, sharedPromptTextWriter(dbFile), {})
    expect(stored()).toEqual(shared)
    expect(await reconstructed()).toMatchObject(request)

    // A lost text is reported, never printed as an empty prompt.
    {
      using db = new Database(dbFile)
      db.exec("delete from shared_content")
    }
    expect(await reconstruct(sessionId, requestId)).toEqual({ out: "", err: expect.stringMatching(/shared text [a-f0-9]{64} is missing/) })
    expect(process.exitCode).toBe(1)
  })

  test("does not use debug logs as reconstruction state", async () => {
    const sessionId = "cli-recon-log"
    const requestId = await recordFirstOfTurnRequestInDebugLog(sessionId, "conv-cli-recon-log")

    expect(await reconstruct(sessionId, requestId)).toEqual({
      out: "",
      err: `no provider request ${requestId} in session ${sessionId}`,
    })
    expect(process.exitCode).toBe(1)
  })

  test("explains the mid-turn caveat when verification fails", () => {
    const text = formatReconstruction("req-mid", {
      kind: "reconstructed",
      systemPrompt: "sys",
      messages: [],
      tools: [],
      computedSha256: "aaa",
      verified: false,
    }, { json: false })

    expect(text).toContain("verified=false")
    expect(text).toContain("mid-turn")
    expect(text).toContain("turn-end save point")
  })

  test("reports an unavailable reconstruction as unavailable, never as a verified prompt", () => {
    const text = formatReconstruction("req-subagent", {
      kind: "unavailable",
      reason: "no-durable-messages",
      detail: "a subagent conversation is not a durable tree",
      promptSha256: "bbb",
      systemPrompt: "assembled subagent system prompt",
      tools,
    }, { json: false })

    expect(text).toContain("reconstruction=unavailable reason=no-durable-messages")
    expect(text).toContain("assembled subagent system prompt")
    expect(text).toContain(`tools (${tools.length}):`)
    expect(text).not.toContain("verified=")
  })
})
