import { isClaudeTokenizer, prepareLocalTokenizer } from "../../../infra/providers/local-tokenizer.js"
import { MODEL_FAMILIES } from "../../../infra/providers/llm/conversation/messages.js"
import { redactSecrets } from "../../../infra/redact-secrets.js"
import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { sanitizeExternalText } from "../../../infra/substrate/output/control-characters.js"
import { asAsyncEventReadSurface, CorruptEventRowError, type EventStoreReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import type { contextViewProtocol, ContextRequest, ContextText, ContextView } from "../../../protocol/modules/context-view.js"
import { tokenCountingPolicy, type TokenCountingPolicy } from "../../agent-runtime/compaction/token-counter.js"
import { reconstructProviderRequestPrompt } from "../../agent-runtime/loop/provider-request-audit-reconstruction.js"
import type { ModuleBackgroundReaders } from "../../app-service/module-protocol-host.js"
import { composedPromptSections } from "../../module-contract/module-catalog.js"
import { composeFirstPartyModules } from "../../module-contract/module-composition.js"
import { readPromptBaselinesBefore } from "../../session/conversation-records/conversation-prompt-baseline.js"
import { parseConversationTreeFact } from "../../session/conversation/conversation-facts.js"
import { loadProviderRequestAuditFromEvents } from "../../session/diagnostics/provider-request-audit-projection.js"
import type { ProviderRequestAuditEntry } from "../../session/runtime-facts/provider-request-audit-types.js"
import { readRequestIndex, type IndexedRequest } from "./request-index.js"
import { fittedGroups, isPromptOf, requestParts } from "./request-parts.js"

/** The text of one read, in UTF-16 units. */
const TEXT_PAGE_UNITS = 32_768
/** The rebuilt requests that the reader holds: the one that a view shows, and one more that a person opened from it. */
const HELD_REQUESTS = 2
/** The fixed prompts to look through for the one that a request sent. A request of the conversation sends the newest
 *  one before it. One that Flywheel sent beside it can have started before a later render. */
const PROMPTS_BEFORE_REQUEST = 4

type SplitRequest = Pick<ContextRequest, "exact"> & { readonly conversationId: string | undefined; readonly parts: Awaited<ReturnType<typeof requestParts>> }

/** Counts text as the request's own estimate did, by the tokenizer that its record names. */
function recordedPolicy({ request, prompt }: ProviderRequestAuditEntry): TokenCountingPolicy {
  const model = request?.model ?? ""
  const family = MODEL_FAMILIES.find((candidate) => candidate === request?.modelFamily) ?? "chat-completions"
  const tokenizer = prompt?.tokenizer?.replace(/^local:/, "") ?? ""
  return tokenCountingPolicy(model, family, isClaudeTokenizer(tokenizer) ? tokenizer : undefined,
    request === undefined ? undefined : { accessProvider: request.accessProvider, model: request.wireModelId ?? model })
}

/**
 * Answers the two reads of the view from one project's stored history. It runs on the background Worker, so neither
 * the fold of a long chat nor the count of a long request holds the project's event loop. A read costs the facts that
 * the session gained since the last one and the request that it shows, never another session.
 */
export function createContextViewReader(store: EventStoreReadSurface): ModuleBackgroundReaders<typeof contextViewProtocol> {
  const reader = asAsyncEventReadSurface(store)
  const held = new Map<string, Promise<SplitRequest>>()

  async function split(sessionId: string, request: IndexedRequest): Promise<SplitRequest> {
    await prepareLocalTokenizer()
    const facts = store.read({ aggregateId: `session:${sessionId}`, positions: [...new Set(request.facts)] })
    const entry = loadProviderRequestAuditFromEvents(facts).find((candidate) => candidate.requestId === request.requestId)
    if (!entry?.prompt) throw new Error(`The record of request ${request.requestId} holds no prompt`)
    const rebuilt = await reconstructProviderRequestPrompt({ entry, store, sessionEvents: facts })
    const prompts = await readPromptBaselinesBefore(reader, { kind: "session", sessionId }, request.position, PROMPTS_BEFORE_REQUEST)
    return {
      conversationId: entry.identity.conversationId,
      exact: rebuilt.kind === "reconstructed" && rebuilt.verified,
      parts: await requestParts({
        entry: { ...entry, prompt: entry.prompt }, rebuilt,
        baseline: prompts.find((prompt) => isPromptOf(prompt, rebuilt.systemPrompt)),
        sections: composedPromptSections({ contributions: composeFirstPartyModules().installedContributions }),
        policy: recordedPolicy(entry),
      }),
    }
  }

  /** The parts of `request`, which stay the same until its response adds a fact. */
  function splitOnce(sessionId: string, request: IndexedRequest): Promise<SplitRequest> {
    const key = `${request.requestId}:${request.facts.length}`
    const known = held.get(key)
    const result = known ?? split(sessionId, request)
    held.delete(key)
    held.set(key, result)
    if (known === undefined) result.catch(() => { if (held.get(key) === result) held.delete(key) })
    for (const oldest of [...held.keys()].slice(0, -HELD_REQUESTS)) held.delete(oldest)
    return result
  }

  /** Whether `conversationId` opened a fresh context after `position`. The read holds only what the chat added since. */
  function resetAfter(conversationId: string, position: number): boolean {
    return store.readTolerant({ aggregateId: `conversation:${conversationId}`, types: ["chat.entries.appended"], afterPosition: position }).some((row) => {
      if (row instanceof CorruptEventRowError) return false
      const fact = parseProjectionFact(row, parseConversationTreeFact)
      return fact.type === "chat.entries.appended" && fact.payload.entries.some((entry) => entry.kind === "compaction")
    })
  }

  return {
    "context.request": async ({ sessionId, requestId }): Promise<ContextView> => {
      const index = await readRequestIndex(reader, sessionId)
      const request = requestId === undefined ? index.conversation : index.find(requestId)
      if (requestId !== undefined && request === undefined) throw new Error(`This session has no request ${requestId}`)
      const own = requestId === undefined ? index.own.flatMap(({ requestId: id, kind, model, sentAt, tokens }) =>
        kind === undefined || kind === "conversation" ? [] : [{ requestId: id, purpose: kind, model, sentAt, tokens }]) : []
      if (request === undefined) return { reading: index.reading, resetSince: false, request: null, own }
      const { parts, exact, conversationId } = await splitOnce(sessionId, request)
      const { kind } = request
      const resetSince = kind === "conversation" && conversationId !== undefined && resetAfter(conversationId, request.position)
      // The header shows this request's number until the next request or a reset.
      const inHeader = kind === "conversation" && request.position === index.newest && !resetSince && index.reading > 0
      const total = inHeader ? index.reading : request.tokens
      return {
        reading: index.reading, resetSince, own,
        request: {
          requestId: request.requestId, ...kind === undefined || kind === "conversation" ? {} : { purpose: kind }, model: request.model, sentAt: request.sentAt,
          total, exact, groups: fittedGroups(parts, total),
        },
      }
    },
    "context.text": async ({ sessionId, requestId, part, offset }): Promise<ContextText> => {
      const request = (await readRequestIndex(reader, sessionId)).find(requestId)
      const found = request && (await splitOnce(sessionId, request)).parts.find(({ id }) => id === part)
      if (!found) throw new Error(`Request ${requestId} has no part ${part}`)
      const text = sanitizeExternalText(found.text)
      return textPage(found.typed ? text : redactSecrets(text), offset)
    },
  }
}

/** One page of `shown` from `offset`, which never ends inside a surrogate pair. */
function textPage(shown: string, offset: number): ContextText {
  const cut = offset + TEXT_PAGE_UNITS
  if (cut >= shown.length) return { text: shown.slice(offset), next: null }
  const unit = shown.charCodeAt(cut - 1)
  const end = unit >= 0xd800 && unit <= 0xdbff ? cut - 1 : cut
  return { text: shown.slice(offset, end), next: end }
}
