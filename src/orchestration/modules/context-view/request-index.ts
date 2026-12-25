import { createEventProjection, parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import type { AsyncEventReadSurface, StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { REQUEST_PURPOSES, type RequestPurpose } from "../../../infra/providers/llm/usage/request-purpose.js"
import { parseProviderRequestAuditFact, type ProviderRequestAuditFact } from "../../session/runtime-facts/provider-request-audit-facts.js"
import { providerRequestBodyScope } from "../../session/runtime-facts/provider-request-audit-types.js"
import { parseSessionRuntimeFact } from "../../session/runtime-facts/session-runtime-event-types.js"

/** Whose request it is: the conversation's own, or the purpose for which Flywheel sent it by itself. */
type RequestKind = "conversation" | RequestPurpose

/** Where the facts that rebuild one request stand in the store. */
export interface IndexedRequest {
  readonly requestId: string
  /** Undefined for a request that the view does not list: one that an earlier release sent by itself without a stated
   *  purpose. A session holds only its own requests, so one that names a parent call is a subagent's own turn or a
   *  script's model call. */
  readonly kind: RequestKind | undefined
  readonly model: string
  /** When it left, in epoch milliseconds. Before that, when it was prepared. */
  readonly sentAt: number
  /** Its size: the provider's count once it reported one, else Flywheel's own estimate. */
  readonly tokens: number
  /** The position of the fact that opened the request, which also orders the requests. */
  readonly position: number
  /** The positions of the facts that hold its messages, when no conversation does: its own and those of the earlier
   *  requests that it continued from. */
  readonly history: readonly number[]
  /** The positions of every fact that rebuilds it: its own, its history, and those that hold its prompt and tools. */
  readonly facts: readonly number[]
}

type RequestIndexState = {
  /** The header's context reading, as the budget fold reads it. */
  reading: number
  /** The position of the newest request over a conversation, sent or not, for whatever purpose. */
  newest: number
  /** The latest request of each kind that was sent. */
  latest: Map<RequestKind, IndexedRequest>
  /** Every request, so a view that is open on an earlier one still reads its texts. */
  requests: Map<string, IndexedRequest>
  /** The positions of the facts that hold a prompt or a tool list, by scope and hash. */
  bodies: Map<string, readonly number[]>
}

const FACT_TYPES = ["prompt.assembled", "tool_surface.selected", "model.requested", "model.request.dispatched", "model.response_received", "model.usage.recorded", "model.context.measured"] as const

/** Folds `event` into `state`, which is the catch-up's own draft. */
function reduce(state: RequestIndexState, event: StoredFact): RequestIndexState {
  if (event.type === "model.context.measured") {
    const fact = parseProjectionFact(event, parseSessionRuntimeFact)
    if (fact.type === "model.context.measured" && fact.payload.parentToolUseId === undefined && fact.payload.promptTokens > 0) state.reading = fact.payload.promptTokens
    return state
  }
  const fact = parseProjectionFact(event, parseProviderRequestAuditFact)
  const { requestId, identity } = fact.payload
  const body = (hash: string): string => `${providerRequestBodyScope(identity, event.aggregateId)}\0${hash}`
  if (fact.type === "prompt.assembled") {
    openRequest(state, event, fact.payload, body)
    return state
  }
  const request = state.requests.get(requestId)
  if (request === undefined) return state
  // The audit accepts a tool list only beside the request that brought it.
  if (fact.type === "tool_surface.selected") state.bodies.set(body(fact.payload.toolSurfaceHash), [request.position, event.position])
  const updated: IndexedRequest = {
    ...request, facts: [...request.facts, event.position],
    ...fact.type === "model.requested" ? { model: fact.payload.model } : {},
    ...fact.type === "model.request.dispatched" ? { sentAt: event.timestamp } : {},
    ...fact.type === "model.usage.recorded" && fact.payload.promptTokens !== null ? { tokens: fact.payload.promptTokens } : {},
  }
  state.requests.set(requestId, updated)
  const { kind } = request
  if (kind === undefined) return state
  const latest = state.latest.get(kind)
  const isLatest = latest?.requestId === requestId || (fact.type === "model.request.dispatched" && (latest === undefined || latest.position < request.position))
  if (isLatest) state.latest.set(kind, updated)
  return state
}

function openRequest(state: RequestIndexState, { position, timestamp }: StoredFact, payload: Extract<ProviderRequestAuditFact, { type: "prompt.assembled" }>["payload"], body: (hash: string) => string): void {
  const { requestId, systemPromptHash, toolSurfaceHash, messageParts, treeLeafEntryId } = payload
  if (payload.systemPrompt !== undefined) state.bodies.set(body(systemPromptHash), [position])
  if (treeLeafEntryId !== undefined) state.newest = position
  const continued = (messageParts ?? []).flatMap((part) => part.type === "request_messages" ? state.requests.get(part.requestId)?.history ?? [] : [])
  const history = messageParts ? [...continued, position] : []
  state.requests.set(requestId, {
    requestId, position, history, model: "", sentAt: timestamp, tokens: Math.round(payload.estimatedContextTokens),
    kind: payload.requestPurpose ?? (treeLeafEntryId === undefined ? undefined : "conversation"),
    facts: [position, ...history, ...state.bodies.get(body(systemPromptHash)) ?? [], ...state.bodies.get(body(toolSurfaceHash)) ?? []],
  })
}

/** The requests of one session, by where their facts stand. One fold for the session, which each read of the view
 *  advances, so a chat's history is folded once and no other session is read. */
export async function readRequestIndex(reader: AsyncEventReadSurface, sessionId: string) {
  const aggregateId = `session:${sessionId}`
  const { reading, newest, latest, requests } = await heldProjection(reader, `context-requests:${aggregateId}`, () => createEventProjection<RequestIndexState>(reader, {
    name: "context-requests",
    aggregateId,
    factTypes: FACT_TYPES,
    initialState: () => ({ reading: 0, newest: 0, latest: new Map(), requests: new Map(), bodies: new Map() }),
    draft: (state) => ({ ...state, latest: new Map(state.latest), requests: new Map(state.requests), bodies: new Map(state.bodies) }),
    reduce,
  })).replay()
  return {
    reading, newest,
    conversation: latest.get("conversation"),
    own: REQUEST_PURPOSES.flatMap((purpose) => latest.get(purpose) ?? []).toSorted((left, right) => right.position - left.position),
    find: (requestId: string): IndexedRequest | undefined => requests.get(requestId),
  }
}
