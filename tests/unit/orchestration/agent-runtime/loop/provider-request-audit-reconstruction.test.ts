import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store"
import { asAsyncEventReadSurface, asAsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types"
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths"
import { appendProviderRequestFacts } from "../../session/_provider-request-audit-fixtures"
import { loadProviderRequestAuditFromEvents } from "../../../../../src/orchestration/session/diagnostics/provider-request-audit-projection"
import { hashSystemPrompt } from "../../../../../src/orchestration/session/diagnostics/provider-request-audit-hash"
import { createConversationTree } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-handle"
import { buildSessionContext } from "../../../../../src/orchestration/session/conversation/tree/conversation-tree-context"
import { reconstructProviderRequestPrompt } from "../../../../../src/orchestration/agent-runtime/loop/provider-request-audit-reconstruction"
import { DELIVERY_CONFIRMATION } from "../../../../../src/infra/substrate/output/notify/delivery-confirmation"
import { replayHistoricalToolMasks } from "../../../../../src/orchestration/agent-runtime/compaction/historical-tool-masks"
import type { ConversationMessage } from "../../../../../src/infra/providers/llm/conversation/conversation-message"
import { lowerToolHistoryById } from "../../../../../src/orchestration/agent-runtime/llm/history/tool-history-projection"
import { applyHistoryLowering, planHistoryLowering } from "../../../../../src/orchestration/agent-runtime/llm/history/provider-history"
import { openAIResponsesTarget } from "../../../../../src/orchestration/agent-runtime/llm/adapters/openai/openai-adapter-helpers"
import { anthropicHistoryTarget } from "../../../../../src/orchestration/agent-runtime/llm/adapters/anthropic/anthropic-adapter-helpers"
import type { ProviderRequestAuditEntry } from "../../../../../src/orchestration/session/runtime-facts/provider-request-audit-types"
import { DISPATCH_TEXT } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/agent-host/engine-text"
import { conversationTierEntry, ENGINE_INSTRUCTIONS } from "../../../../helpers/hosted-engine-text.js"

let tmpDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "audit-reconstruction-"))
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true })
})

const tools = [{ name: "read", registrationId: "read.native", executableId: "read", description: "Read", input_schema: { type: "object" }, kind: "function" as const, inputFormatSha256: "a".repeat(64) }]

describe("provider-request-audit reconstruction (historical-fold)", () => {
  test("reconstructs the second request with shared bodies and provider tool names after later compaction", async () => {
    const sessionId = "recon-compact"
    const conversationId = "conv-recon-compact"

    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    const dedup = {}
    const request = {
      identity: { providerSessionKey: "agent-run", conversationId }, promptKind: "chat" as const,
      systemPrompt: "sys",
      estimatedContextTokens: 20, contextWindow: 200_000,
      tools: [{ ...tools[0]!, name: "mcp__flywheel__read" }], omittedTools: [],
      attemptStaticTokens: 1, interactionProfileId: "default" as const,
      model: "m", accessProvider: "anthropic_api" as const, modelFamily: "anthropic" as const,
    }
    await tree.appendMessage({ kind: "user", content: "q1" })
    await appendProviderRequestFacts(store, sessionId, {
      ...request, turn: 1, messages: buildSessionContext(await tree.getBranch()).messages,
      messageCount: 1, treeLeafEntryId: await tree.getLeafId(),
    }, dedup)
    // The effort that a response recorded is part of the history that a later request reads (ARCH-CONTEXT-041).
    await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "toolu_read", name: "read", input: { path: "a.ts" } }], reasoningEffort: "high" })
    await tree.appendMessage({ kind: "toolResult", toolUseId: "toolu_read", content: [{ type: "text", text: "result" }] })
    await tree.appendMessage({ kind: "user", content: "q2" })
    const recordedLeaf = await tree.getLeafId()
    const contextAtRequest = buildSessionContext(await tree.getBranch())
    const wireMessages = contextAtRequest.messages.map((message) => message.kind === "assistant"
      ? { ...message, content: [{ type: "tool_use" as const, id: "toolu_read", name: "mcp__flywheel__read", input: { path: "a.ts" } }] }
      : message)
    const secondId = await appendProviderRequestFacts(store, sessionId, {
      ...request, turn: 2, messages: wireMessages, messageCount: wireMessages.length,
      treeLeafEntryId: recordedLeaf,
    }, dedup)

    // The conversation grows and is compacted AFTER the request was recorded.
    await tree.appendMessage({ kind: "assistant", content: "a2" })
    await tree.appendCompaction({
      sourceLeafId: recordedLeaf!,
      tokensBefore: 999,
      tokensAfter: 12,
      opening: [],
    })
    await tree.dispose()

    const sessionEvents = store.read({ aggregateId: `session:${sessionId}` })
    const entry = loadProviderRequestAuditFromEvents(sessionEvents).find((candidate) => candidate.requestId === secondId)

    const result = await reconstructProviderRequestPrompt({ entry: entry!, store, sessionEvents })
    if (result.kind !== "reconstructed") throw new Error(`expected a reconstruction, got ${result.kind}`)

    expect(result.verified).toBe(true)
    expect(entry!.prompt?.promptSha256).toBe(result.computedSha256)
    // The recorded leaf includes q2 but not the answer or compaction.
    expect(result.messages).toEqual(wireMessages)
    store.close()
  })

  test.each(["results", "single", "batch"])("verifies historical tool masks and a thinking prefix repair (%s)", async (mode) => {
    const withArguments = mode !== "results"
    const sessionId = "recon-masked"
    const conversationId = "conv-recon-masked"

    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    await tree.appendMessage({ kind: "user", content: "inspect the repo" })
    const edit = { type: "tool_use", id: "tu-1", name: "edit" } as const
    const input = {
      path: "src/a.ts", edits: JSON.stringify([{ old_string: "short", new_string: "commit ".repeat(200) }]),
      ...(mode === "single" ? { new_string: "commit ".repeat(200) } : {}),
    }
    await tree.appendMessage({ kind: "assistant", content: [{ ...edit, input }] })
    await tree.appendMessage({
      kind: "toolResult",
      toolUseId: "tu-1",
      content: [{ type: "text", text: "commit ".repeat(200) }],
    })
    await tree.appendMessage({
      kind: "assistant", accessProvider: "anthropic_api", provider: "anthropic", api: "anthropic-messages", model: "m",
      content: [{ type: "thinking", thinking: "private", signature: "signed" }, { type: "text", text: "Read the log." }],
    })
    await tree.appendMessage({ kind: "user", content: "now summarize" })
    const leafEntryId = await tree.getLeafId()
    const context = buildSessionContext(await tree.getBranch())
    await tree.dispose()

    // Specify the old wire bytes independently of the renderer that must reproduce them.
    const masked: ConversationMessage[] = [...context.messages]
    if (mode === "single") masked[1] = { kind: "assistant", content: [{ ...edit, input: {
      ...input, new_string: "[stale-masked edit.new_string] (1 lines, 1.4KB); input masked as stale, read the file for its current contents",
    } }] }
    if (mode === "batch") masked[1] = { kind: "assistant", content: [{ ...edit, input: {
      path: "src/a.ts", edits: [{ old_string: "short", new_string: "[stale-masked edit.edits.0.new_string] (1 lines, 1.4KB); input masked as stale, read the file for its current contents" }],
    } }] }
    masked[2] = { kind: "toolResult", toolUseId: "tu-1", content: [
      { type: "text", text: "[stale-masked edit] path=src/a.ts (1 lines, 1.4KB); result masked as stale, re-run the tool if needed" },
    ] }
    const edits = planHistoryLowering(masked, anthropicHistoryTarget("anthropic_api", "m", false), "omit-replayed-thinking")
    expect(edits).toEqual([{ at: 3, block: 0, reason: "thinking-prefix-mismatch" }])
    const sent = applyHistoryLowering(masked, edits)

    await appendProviderRequestFacts(store, sessionId, {
      identity: { providerSessionKey: conversationId, conversationId }, turn: 1, promptKind: "chat",
      systemPrompt: "sys",
      messages: sent,
      historyLowering: { edits },
      messageCount: masked.length,
      estimatedContextTokens: 10, contextWindow: 200_000,
      tools, omittedTools: [],
      attemptStaticTokens: 1, interactionProfileId: "default",
      model: "m", accessProvider: "anthropic_api", modelFamily: "anthropic",
      treeLeafEntryId: leafEntryId,
    })

    // Only historical facts carry the mask. Current request writers never emit it.
    const staleMasking = {
      cutoffIndex: 3, masksApplied: withArguments ? 2 : 1, bytesSaved: withArguments ? 2581 : 1299,
      maskedToolUseIds: ["tu-1"],
      ...(withArguments ? { zone: 0, maskedToolUseInputIds: ["tu-1"] } : {}),
    }
    const sessionEvents = store.read({ aggregateId: `session:${sessionId}` }).map((event) =>
      event.type === "prompt.assembled" ? { ...event, payload: { ...event.payload, staleMasking } } : event)
    const entry = loadProviderRequestAuditFromEvents(sessionEvents)[0]
    expect(entry?.prompt?.staleMasking).toEqual(staleMasking)

    const result = await reconstructProviderRequestPrompt({ entry: entry!, store, sessionEvents })
    if (result.kind !== "reconstructed") throw new Error(`expected a reconstruction, got ${result.kind}`)

    expect(result.verified).toBe(true)
    expect(result.messages).toEqual(sent)
    store.close()
  })

  test("historical replay respects the cutoff and exempt writes when a provider reused a call ID", () => {
    const write = (path: string): ConversationMessage => ({
      kind: "assistant", content: [{ type: "tool_use", id: "same", name: "write", input: { path, content: "a".repeat(500) } }],
    })
    const result: ConversationMessage = { kind: "toolResult", toolUseId: "same", content: [{ type: "text", text: "b".repeat(500) }] }
    const history = [write("a.txt"), result, write("AGENTS.md"), result, write("later.txt"), result]
    const replayed = replayHistoricalToolMasks(history, {
      cutoffIndex: 4, masksApplied: 3, bytesSaved: 1000, maskedToolUseIds: ["same", "same"], maskedToolUseInputIds: ["same"],
    })
    expect(replayed[0]).not.toEqual(history[0])
    expect(replayed[2]).toEqual(history[2])
    expect(replayed.slice(4)).toEqual(history.slice(4))
  })

  test("historical masks replay only recorded fields, images and delivery receipts", () => {
    const large = "x".repeat(500)
    const receipt = { type: "text", text: DELIVERY_CONFIRMATION } as const
    const history: ConversationMessage[] = [
      { kind: "assistant", content: [
        { type: "tool_use", id: "skill", name: "skill", input: { action: "load" } },
        { type: "tool_use", id: "answer", name: "ask_user", input: { question: "Which?" } },
        { type: "tool_use", id: "write", name: "write", input: { path: "a", content: large } },
        { type: "tool_use", id: "patch", name: "apply_patch", input: { input: large } },
        { type: "tool_use", id: "edit", name: "edit", input: { path: "b", old_string: large, new_string: "short" } },
      ] },
      { kind: "toolResult", toolUseId: "skill", content: [{ type: "text", text: large }] },
      { kind: "toolResult", toolUseId: "answer", content: [{ type: "text", text: large }] },
      { kind: "toolResult", toolUseId: "write", content: [{ type: "image", mediaType: "image/png", data: "aGVsbG8=" }, receipt] },
      { kind: "toolResult", toolUseId: "patch", content: [{ type: "text", text: large }] },
      { kind: "toolResult", toolUseId: "edit", content: [{ type: "text", text: "done" }] },
    ]
    const replayed = replayHistoricalToolMasks(history, {
      cutoffIndex: 4, zone: 0, masksApplied: 6, bytesSaved: 2000,
      maskedToolUseIds: ["skill", "answer", "write"], maskedToolUseInputIds: ["write", "patch", "edit"],
    })
    expect(replayed[0]).toMatchObject({ content: [
      { input: { action: "load" } }, { input: { question: "Which?" } },
      { input: { path: "a", content: "[stale-masked write.content] (1 lines, 500B); input masked as stale, read the file for its current contents" } },
      { input: { input: "[stale-masked apply_patch.input] (1 lines, 500B); input masked as stale, read the file for its current contents" } },
      { input: { old_string: "[stale-masked edit.old_string] (1 lines, 500B); input masked as stale, read the file for its current contents", new_string: "short" } },
    ] })
    expect(replayed[1]?.content).toEqual([{ type: "text", text: "[stale-masked skill] (1 lines, 500B); result masked as stale, re-run the tool if needed" }])
    expect(replayed[2]?.content).toEqual([{ type: "text", text: "[stale-masked ask_user] (1 lines, 500B); result masked as stale, re-run the tool if needed" }])
    expect(replayed[3]?.content).toEqual([{ type: "text", text: `[stale-masked write] path=a (1 lines, ${DELIVERY_CONFIRMATION.length}B, 1 images); result masked as stale, re-run the tool if needed` }, receipt])
    expect(replayed.slice(4)).toEqual(history.slice(4))
  })

  test("replays recorded cross-model tool-history lowering", async () => {
    const sessionId = "recon-tool-history"
    const conversationId = "conv-recon-tool-history"
    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    await tree.appendMessage({
      kind: "assistant",
      provider: "openai",
      model: "gpt-5",
      content: [{ type: "tool_use", id: "patch-1", name: "apply_patch", registrationId: "apply_patch", input: { input: "patch" } }],
    })
    await tree.appendMessage({
      kind: "toolResult",
      toolUseId: "patch-1",
      content: [{ type: "text", text: "updated a.ts" }],
    })
    const leafEntryId = await tree.getLeafId()
    const context = buildSessionContext(await tree.getBranch())
    await tree.dispose()
    const projected = lowerToolHistoryById(context.messages, ["patch-1"])

    await appendProviderRequestFacts(store, sessionId, {
      identity: { providerSessionKey: conversationId, conversationId }, turn: 1, promptKind: "chat",
      systemPrompt: "sys", messages: projected, messageCount: projected.length,
      estimatedContextTokens: 10, contextWindow: 200_000, tools, omittedTools: [],
      attemptStaticTokens: 1, interactionProfileId: "default",
      model: "claude", accessProvider: "anthropic_api", modelFamily: "anthropic",
      treeLeafEntryId: leafEntryId,
      toolHistoryProjection: { loweredToolUseIds: ["patch-1"] },
    })

    const sessionEvents = store.read({ aggregateId: `session:${sessionId}` })
    const entry = loadProviderRequestAuditFromEvents(sessionEvents)[0]
    expect(entry?.prompt?.toolHistoryProjection).toEqual({ loweredToolUseIds: ["patch-1"] })
    const reconstructed = await reconstructProviderRequestPrompt({ entry: entry!, store, sessionEvents })
    if (reconstructed.kind !== "reconstructed") throw new Error(`expected a reconstruction, got ${reconstructed.kind}`)
    expect(reconstructed.verified).toBe(true)
    expect(reconstructed.messages).toEqual(projected)
    store.close()
  })

  test("replays recorded provider-history lowering after a model switch", async () => {
    const sessionId = "recon-history-lowering"
    const conversationId = "conv-recon-history-lowering"
    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    await tree.appendMessage({ kind: "user", content: "Fix it." })
    await tree.appendMessage({ kind: "user", origin: "system", framing: "agent-host", content: ENGINE_INSTRUCTIONS })
    await tree.appendMessage({
      kind: "assistant", accessProvider: "anthropic_api", provider: "anthropic", api: "anthropic-messages", model: "claude",
      content: [
        { type: "thinking", thinking: "The person wants the short answer.", signature: "sig-private" },
        { type: "thinking", thinking: "Reading the config first.", signature: "sig-progress", presentation: "progress" },
        { type: "tool_use", id: "read-1", name: "read", input: { path: "a" } },
      ],
    })
    await tree.appendMessage({ kind: "toolResult", toolUseId: "read-1", content: [{ type: "text", text: "ok" }] })
    await tree.appendMessage({ kind: "user", content: "Go on." })
    const leafEntryId = await tree.getLeafId()
    const context = buildSessionContext(await tree.getBranch())
    await tree.dispose()
    const edits = planHistoryLowering(context.messages, openAIResponsesTarget("openai_api", "gpt-5"))
    expect(edits.map(({ reason }) => reason)).toEqual(["agent-host-framing", "foreign-deliberation", "progress-as-text"])
    const sent = applyHistoryLowering(context.messages, edits)

    await appendProviderRequestFacts(store, sessionId, {
      identity: { providerSessionKey: conversationId, conversationId }, turn: 1, promptKind: "chat",
      systemPrompt: "sys", messages: sent, messageCount: sent.length,
      estimatedContextTokens: 10, contextWindow: 200_000, tools, omittedTools: [],
      attemptStaticTokens: 1, interactionProfileId: "default",
      model: "gpt-5", accessProvider: "openai_api", modelFamily: "openai",
      treeLeafEntryId: leafEntryId,
      historyLowering: { edits },
    })

    const sessionEvents = store.read({ aggregateId: `session:${sessionId}` })
    const entry = loadProviderRequestAuditFromEvents(sessionEvents)[0]
    expect(entry?.prompt?.historyLowering).toEqual({ edits })
    const result = await reconstructProviderRequestPrompt({ entry: entry!, store, sessionEvents })
    if (result.kind !== "reconstructed") throw new Error(`expected a reconstruction, got ${result.kind}`)
    expect(result.verified).toBe(true)
    expect(result.messages).toEqual(sent)
    store.close()
  })

  test("replays the content-substitution decisions on the recorded branch and verifies the substituted prompt sha256", async () => {
    const sessionId = "recon-repair"
    const conversationId = "conv-recon-repair"
    const withholdNote = "The provider refused the image of read shot.png, so it is withheld."
    const removeNote = "The provider refused the call bad-call and its result, so both are removed."
    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    await tree.appendMessage({ kind: "user", content: "look" })
    await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "shot", name: "read", input: { path: "shot.png" } }] })
    await tree.appendMessage({ kind: "toolResult", toolUseId: "shot", content: [{ type: "text", text: "now" }, { type: "image", mediaType: "image/png", data: "aGVsbG8=" }] })
    await tree.appendMessage({ kind: "assistant", content: [{ type: "tool_use", id: "bad-call", name: "read", input: { path: "bad.txt" } }] })
    await tree.appendMessage({ kind: "toolResult", toolUseId: "bad-call", content: [{ type: "text", text: "refused bytes" }] })
    await tree.appendMessage({ kind: "system", content: withholdNote, contentRepair: { kind: "withhold", toolUseId: "shot", partIndex: 1, partKind: "image" } })
    await tree.appendMessage({ kind: "system", content: removeNote, contentRepair: { kind: "remove", toolUseIds: ["bad-call"] } })
    const leafEntryId = await tree.getLeafId()
    // A later decision on the same conversation is not on the recorded branch.
    await tree.appendMessage({ kind: "system", content: "later", contentRepair: { kind: "withhold", toolUseId: "shot", partIndex: 0, partKind: "text" } })
    await tree.dispose()

    // The view the live request sent: the image is the note, the removed call and
    // its result are gone, the remove note is an instruction, and the withhold
    // decision stays a system message for the converters to drop.
    const sent = [
      { kind: "user", content: "look" },
      { kind: "assistant", content: [{ type: "tool_use", id: "shot", name: "read", input: { path: "shot.png" } }] },
      { kind: "toolResult", toolUseId: "shot", content: [{ type: "text", text: "now" }, { type: "text", text: withholdNote }] },
      { kind: "system", content: withholdNote, contentRepair: { kind: "withhold", toolUseId: "shot", partIndex: 1, partKind: "image" } },
      { kind: "user", origin: "system", content: removeNote },
    ] as const
    await appendProviderRequestFacts(store, sessionId, {
      identity: { providerSessionKey: conversationId, conversationId }, turn: 1, promptKind: "chat",
      systemPrompt: "sys", messages: [...sent], messageCount: sent.length,
      estimatedContextTokens: 10, contextWindow: 200_000, tools, omittedTools: [],
      attemptStaticTokens: 1, interactionProfileId: "default",
      model: "m", accessProvider: "anthropic_api", modelFamily: "anthropic",
      treeLeafEntryId: leafEntryId,
    })

    const sessionEvents = store.read({ aggregateId: `session:${sessionId}` })
    const entry = loadProviderRequestAuditFromEvents(sessionEvents)[0]
    const result = await reconstructProviderRequestPrompt({ entry: entry!, store, sessionEvents })
    if (result.kind !== "reconstructed") throw new Error(`expected a reconstruction, got ${result.kind}`)
    expect(result.messages).toEqual([...sent])
    expect(result.verified).toBe(true)
    expect(entry!.prompt?.promptSha256).toBe(result.computedSha256)
    store.close()
  })

  test("an audit that a build before 2026-10-26 recorded over unlabeled hidden entries still verifies after the reader labels them", async () => {
    const sessionId = "recon-unlabeled"
    const conversationId = "conv-recon-unlabeled"
    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    // The messages as that build stored and sent them: no entry carried framing.
    const sent = [
      { kind: "user", content: "Do the work." },
      { kind: "user", origin: "system", content: "<system-reminder>\nYou are powered by the model named Opus 5.5. The exact model ID is claude-opus-5-5.\n</system-reminder>" },
      { kind: "user", origin: "system", content: conversationTierEntry("# Scratchpad Directory\n\nUse the scratchpad.") },
      { kind: "user", origin: "system", content: ENGINE_INSTRUCTIONS },
      { kind: "user", origin: "system", content: DISPATCH_TEXT },
    ] as const
    for (const message of sent) await tree.appendMessage(message)
    const leafEntryId = await tree.getLeafId()
    const read = buildSessionContext(await tree.getBranch()).messages
    await tree.dispose()
    expect(read.map((message) => message.kind === "user" ? message.framing : undefined)).toEqual([undefined, "claude", "agent-host", "agent-host", "agent-host"])
    await appendProviderRequestFacts(store, sessionId, {
      identity: { providerSessionKey: conversationId, conversationId }, turn: 1, promptKind: "chat",
      systemPrompt: "sys", messages: [...sent], messageCount: sent.length,
      estimatedContextTokens: 10, contextWindow: 200_000, tools, omittedTools: [],
      attemptStaticTokens: 1, interactionProfileId: "default",
      model: "claude", accessProvider: "anthropic_api", modelFamily: "anthropic",
      treeLeafEntryId: leafEntryId,
    })

    const sessionEvents = store.read({ aggregateId: `session:${sessionId}` })
    const entry = loadProviderRequestAuditFromEvents(sessionEvents)[0]
    const result = await reconstructProviderRequestPrompt({ entry: entry!, store, sessionEvents })
    if (result.kind !== "reconstructed") throw new Error(`expected a reconstruction, got ${result.kind}`)
    expect(result.verified).toBe(true)
    store.close()
  })

  test("verification fails when the conversation history under the leaf diverges from the recorded sha", async () => {
    const sessionId = "recon-tamper"
    const conversationId = "conv-recon-tamper"

    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    await tree.appendMessage({ kind: "user", content: "hello" })
    const leafEntryId = await tree.getLeafId()
    const context = buildSessionContext(await tree.getBranch())
    await tree.dispose()

    await appendProviderRequestFacts(store, sessionId, {
      identity: { providerSessionKey: conversationId, conversationId }, turn: 1, promptKind: "chat",
      systemPrompt: "sys",
      // Record a sha for messages that do NOT match the tree (simulating drift
      // between recorded history and recorded hash — a hard error per ARCH-CONTEXT-007).
      messages: [...context.messages, { kind: "user", content: "phantom" }],
      messageCount: 2,
      estimatedContextTokens: 1, contextWindow: 200_000,
      tools, omittedTools: [],
      attemptStaticTokens: 1, interactionProfileId: "default",
      model: "m", accessProvider: "anthropic_api", modelFamily: "anthropic",
      treeLeafEntryId: leafEntryId,
    })

    const sessionEvents = store.read({ aggregateId: `session:${sessionId}` })
    const entry = loadProviderRequestAuditFromEvents(sessionEvents)[0]

    const result = await reconstructProviderRequestPrompt({ entry: entry!, store, sessionEvents })
    if (result.kind !== "reconstructed") throw new Error(`expected a reconstruction, got ${result.kind}`)
    expect(result.verified).toBe(false)
    store.close()
  })

  test("reports an honest unavailable result for a subagent request, with the evidence that IS recorded", async () => {
    const sessionId = "recon-subagent"
    const conversationId = "conv-recon-subagent"

    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    await appendProviderRequestFacts(store, sessionId, {
      identity: { providerSessionKey: conversationId, conversationId }, turn: 1, promptKind: "subagent",
      systemPrompt: "assembled subagent system prompt",
      messages: [{ kind: "user", content: "do the thing" }],
      messageCount: 1,
      estimatedContextTokens: 1, contextWindow: 200_000,
      tools, omittedTools: [],
      attemptStaticTokens: 1, interactionProfileId: "default",
      model: "m", accessProvider: "anthropic_api", modelFamily: "anthropic",
      // No treeLeafEntryId — a subagent conversation is not a durable tree.
    })

    const sessionEvents = store.read({ aggregateId: `session:${sessionId}` })
    const entry = loadProviderRequestAuditFromEvents(sessionEvents)[0]

    const result = await reconstructProviderRequestPrompt({ entry: entry!, store, sessionEvents })
    if (result.kind !== "unavailable") throw new Error("subagent requests have no durable message history")

    expect(result.reason).toBe("no-durable-messages")
    expect(result.detail).toContain("non-durable")
    expect(result.promptSha256).toBe(entry!.prompt!.promptSha256)
    // The system prompt and tool surface ARE durable, and are reported.
    expect(result.systemPrompt).toBe("assembled subagent system prompt")
    expect(result.tools).toEqual(tools)
    store.close()
  })

  test("rejects doctored v3 subagent bodies before no-tree-pointer reconstruction", async () => {
    const sessionId = "recon-subagent-doctored"
    const conversationId = "conv-recon-subagent-doctored"
    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    await appendProviderRequestFacts(store, sessionId, {
      identity: { providerSessionKey: conversationId, conversationId }, turn: 1, promptKind: "subagent",
      systemPrompt: "authentic system prompt",
      messages: [{ kind: "user", content: "do the thing" }],
      messageCount: 1, estimatedContextTokens: 1, contextWindow: 200_000,
      tools, omittedTools: [], attemptStaticTokens: 1, interactionProfileId: "default",
      model: "m", accessProvider: "anthropic_api", modelFamily: "anthropic",
    })

    const sessionEvents = store.read({ aggregateId: `session:${sessionId}` })
    const doctoredSystemPrompt = sessionEvents.map((event) => event.type === "prompt.assembled"
      ? { ...event, payload: { ...event.payload, systemPrompt: "doctored system prompt" } }
      : event)
    expect(() => loadProviderRequestAuditFromEvents(doctoredSystemPrompt)).toThrow(/system prompt body does not match hash/)

    const doctoredToolSurface = sessionEvents.map((event) => event.type === "tool_surface.selected"
      ? { ...event, payload: { ...event.payload, tools: [{ ...tools[0]!, description: "Doctored" }] } }
      : event)
    expect(() => loadProviderRequestAuditFromEvents(doctoredToolSurface)).toThrow(/tool surface body does not match hash/)
    store.close()
  })

  test("fails, naming the body, when the referenced system-prompt body was never stored", async () => {
    const sessionId = "recon-lost-body"
    const conversationId = "conv-recon-lost-body"

    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    await tree.appendMessage({ kind: "user", content: "hello" })
    const leafEntryId = await tree.getLeafId()
    const context = buildSessionContext(await tree.getBranch())
    await tree.dispose()

    await appendProviderRequestFacts(store, sessionId, {
      identity: { providerSessionKey: conversationId, conversationId }, turn: 1, promptKind: "chat",
      systemPrompt: "sys",
      messages: context.messages,
      messageCount: context.messages.length,
      estimatedContextTokens: 1, contextWindow: 200_000,
      tools, omittedTools: [],
      attemptStaticTokens: 1, interactionProfileId: "default",
      model: "m", accessProvider: "anthropic_api", modelFamily: "anthropic",
      treeLeafEntryId: leafEntryId,
    })

    const sessionEvents = store.read({ aggregateId: `session:${sessionId}` })
    const entry = loadProviderRequestAuditFromEvents(sessionEvents)[0]
    expect(entry?.auditVersion).toBe(6)
    const withoutBody = sessionEvents.map((event) => {
      if (event.type !== "prompt.assembled") return event
      const { systemPrompt: _dropped, ...payload } = event.payload
      return { ...event, payload }
    })

    await expect(
      reconstructProviderRequestPrompt({ entry: entry!, store, sessionEvents: withoutBody }),
    ).rejects.toThrow(/no stored system prompt body/)
    store.close()
  })

  // Stores from before v0.0.1 hold version 1 requests, whose projection does not check the bodies.
  test.each([
    { damage: "has no stored system-prompt body", body: {}, error: /no stored system prompt body/ },
    { damage: "has a tool surface that does not match its hash", body: { systemPrompt: "sys" }, error: /tool surface body does not match hash/ },
  ])("fails for a version 1 request that $damage", async ({ body, error }) => {
    const sessionId = "recon-version-1"
    const request = { requestId: "req-version-1", conversationId: "conv-recon-version-1", turn: 1 }
    const toolSurfaceHash = "a".repeat(64)
    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    try {
      for (const fact of [
        { type: "prompt.assembled", version: 2, payload: {
          ...request, ...body, promptKind: "chat", systemPromptHash: hashSystemPrompt("sys"), toolSurfaceHash,
          promptSha256: "b".repeat(64), messageCount: 1, estimatedContextTokens: 1, contextWindow: 200_000,
          treePointer: { conversationId: request.conversationId, leafEntryId: "leaf" },
        } },
        { type: "tool_surface.selected", version: 2, payload: {
          ...request, toolSurfaceHash, tools: [{ name: "read", description: "Read", input_schema: { type: "object" } }], omittedTools: [],
        } },
        { type: "model.requested", version: 1, payload: { ...request, model: "m", accessProvider: "anthropic_api", modelFamily: "anthropic" } },
      ]) store.append({ aggregateId: `session:${sessionId}`, sessionId, timestamp: 1, actor: "flywheel", ...fact })

      const sessionEvents = store.read({ aggregateId: `session:${sessionId}` })
      const entry = loadProviderRequestAuditFromEvents(sessionEvents)[0]
      expect(entry?.auditVersion).toBe(1)
      await expect(reconstructProviderRequestPrompt({ entry: entry!, store, sessionEvents })).rejects.toThrow(error)
    } finally {
      store.close()
    }
  })

  test("reports a clear error when the audit entry has no prompt ref", async () => {
    const entry: ProviderRequestAuditEntry = {
      requestId: "req-no-prompt",
      identity: { providerSessionKey: "provider-no-prompt", conversationId: "conv-no-prompt" },
      turn: 1,
    }
    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    try {
      await expect(
        reconstructProviderRequestPrompt({ entry, store, sessionEvents: [] }),
      ).rejects.toThrow(/has no prompt Ref/)
    } finally {
      store.close()
    }
  })

  test("throws on a malformed prompt.assembled fact instead of skipping it", async () => {
    const sessionId = "recon-v1"
    const conversationId = "conv-recon-v1"

    const store = createSqliteEventStore(resolveEventStoreDbFile(tmpDir))
    const tree = await createConversationTree({ conversationId, sessionId, store: asAsyncEventReadSurface(store), writer: asAsyncEventWriter(store) })
    await tree.appendMessage({ kind: "user", content: "legacy question" })
    const leafEntryId = await tree.getLeafId()
    const context = buildSessionContext(await tree.getBranch())
    await tree.dispose()

    await appendProviderRequestFacts(store, sessionId, {
      identity: { providerSessionKey: conversationId, conversationId }, turn: 1, promptKind: "chat",
      systemPrompt: "be helpful",
      messages: context.messages,
      messageCount: context.messages.length,
      estimatedContextTokens: 10, contextWindow: 200_000,
      tools, omittedTools: [],
      attemptStaticTokens: 1, interactionProfileId: "default",
      model: "m", accessProvider: "anthropic_api", modelFamily: "anthropic",
      treeLeafEntryId: leafEntryId,
    })

    const sessionEvents = store.read({ aggregateId: `session:${sessionId}` })
    const entry = loadProviderRequestAuditFromEvents(sessionEvents)[0]

    // Doctor the stored v2 fact into an unparseable shape. prompt.assembled is
    // internal Flywheel-written state, so reconstruction must fail loudly on a
    // malformed fact (producer bug) rather than skip it.
    const doctored = sessionEvents.map((event) => {
      if (event.type !== "prompt.assembled") return event
      return { ...event, version: 1, payload: { requestId: event.payload.requestId } }
    })

    await expect(
      reconstructProviderRequestPrompt({ entry: entry!, store, sessionEvents: doctored }),
    ).rejects.toThrow(/prompt\.assembled@3: version 1/)
    store.close()
  })
})
