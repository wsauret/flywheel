import type { Database } from "bun:sqlite"
import type { EventStoreAppend } from "../../src/infra/substrate/store/event-store-types.js"
import { hashSystemPrompt, hashToolInputFormat, hashToolSurface } from "../../src/orchestration/session/diagnostics/provider-request-audit-hash.js"

/** The text between two sections of a system prompt. */
export const SEPARATOR = "\n\n---\n\n"

/** A prompt section that is larger than its reference. */
export const section = (name: string): string => `# ${name}\n\n${`${name} é😀 "quoted" `.repeat(20)}`

/** Tools that are larger than their reference, as a request records them. */
export const toolsOf = (name: string) => [{
  name, registrationId: `flywheel:${name}`, executableId: name, description: section(`${name} tool`),
  input_schema: { type: "object", properties: { path: { type: "string" } } }, kind: "function" as const, inputFormatSha256: hashToolInputFormat(null),
}]

const identityOf = (sessionId: string) => ({ providerSessionKey: `${sessionId}-provider`, conversationId: `${sessionId}-conversation` })

/** The facts of `sessionId` that hold text which sessions share, in the shape that every writer appends. */
function sharedFact(sessionId: string, type: string, version: number, payload: EventStoreAppend["payload"]): EventStoreAppend {
  return { aggregateId: `session:${sessionId}`, sessionId, type, version, actor: "flywheel", timestamp: 1, payload }
}

/** The fact of a prepared request. Without `systemPrompt` it repeats a prompt that an earlier request stored. */
export function promptAssembled(sessionId: string, requestId: string, systemPrompt: string | undefined, repeated = ""): EventStoreAppend {
  return sharedFact(sessionId, "prompt.assembled", 5, {
    requestId, identity: identityOf(sessionId), turn: 1, promptKind: "chat", systemPromptHash: hashSystemPrompt(systemPrompt ?? repeated),
    ...(systemPrompt === undefined ? {} : { systemPrompt }),
    toolSurfaceHash: hashToolSurface(toolsOf("read"), []), promptSha256: "0".repeat(64), messageCount: 1, estimatedContextTokens: 1, attemptStaticTokens: 1,
    contextWindow: 1000, treeLeafEntryId: null,
  })
}

export function promptFixed(sessionId: string, texts: readonly string[]): EventStoreAppend {
  return sharedFact(sessionId, "conversation.prompt.fixed", 1, {
    conversationId: `${sessionId}-conversation`, opening: "opening", identity: "identity",
    parts: texts.map((text, index) => ({ label: `part ${index}`, tier: "stable", change: "replace", text })),
  })
}

/** The recorder states the omitted tools before the tools. */
export function toolSurface(sessionId: string, requestId: string, tools: ReturnType<typeof toolsOf> = toolsOf("read")): EventStoreAppend {
  const omittedTools = [{ name: "web", reason: "disabled" }]
  return sharedFact(sessionId, "tool_surface.selected", 5, { requestId, identity: identityOf(sessionId), turn: 1, toolSurfaceHash: hashToolSurface(tools, omittedTools), omittedTools, tools })
}

/** Rewrites each stored row that names shared text as a build without the shared store wrote it, and empties that
 *  store. `inline` answers the facts as a reader receives them. */
export function storeInline(db: Database, inline: readonly { readonly position: number; readonly version: number; readonly payload: unknown }[]): void {
  // One commit for all rows. A commit for each row waits for the disk hundreds of times, which takes a minute on a slow one.
  db.transaction(() => {
    const update = db.query("update event set version = ?2, payload = ?3 where position = ?1")
    for (const { position, version, payload } of inline) update.run(position, version, JSON.stringify(payload))
    db.exec("delete from shared_content_use; delete from shared_content")
  })()
}

/** The stored texts and names, which every test of their lifetime compares. */
export function sharedTextOf(db: Database) {
  return {
    texts: db.query<{ content: string }, []>("select content from shared_content order by id").all().map(({ content }) => content),
    names: db.query<{ sessionId: string; content: string }, []>("select session_id as sessionId, content from shared_content_use join shared_content on id = content_id order by session_id, id").all().map(({ sessionId, content }) => [sessionId, content]),
    unnamed: db.query<{ n: number }, []>("select count(*) as n from shared_content where id not in (select content_id from shared_content_use)").get()?.n,
  }
}
