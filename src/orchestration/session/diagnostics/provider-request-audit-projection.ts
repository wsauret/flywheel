import { parseProjectionFact, reduceEvents } from "../../../infra/substrate/projection/event-projection.js"
import type { StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { InvariantViolation } from "../../../infra/guards/invariant.js"
import { parseProviderRequestAuditFact } from "../runtime-facts/provider-request-audit-facts.js"
import { hashSystemPrompt, hashToolSurface } from "./provider-request-audit-hash.js"
import { providerRequestBodyScope } from "../runtime-facts/provider-request-audit-types.js"
import type {
  ProviderRequestAuditEntry,
  ProviderRequestIdentity,
  ProviderRequestAuditOmittedTool,
  ProviderRequestAuditTool,
} from "../runtime-facts/provider-request-audit-types.js"

interface ResolvedToolSurface {
  tools: readonly ProviderRequestAuditTool[]
  omittedTools: readonly ProviderRequestAuditOmittedTool[]
}

// `type` (not `interface`) so the shape carries the implicit index signature
// `reduceEvents` requires of a projection state.
type ProviderRequestAuditState = {
  // O(1) upsert by requestId; `order` preserves first-seen ordering for stable
  // output. The fold never scans the array (no findIndex).
  byRequestId: Map<string, ProviderRequestAuditEntry>
  order: string[]
  // The full tool surface by its scope and hash (`bodyKey`), so a request that
  // names only the hash resolves to the body that an earlier request of the
  // same scope stored, and never to a body of another one.
  toolSurfaceByKey: Map<string, ResolvedToolSurface>
  promptEvents: Map<string, StoredFact>
  toolSurfaceEvents: Map<string, StoredFact>
  requestEvents: Map<string, StoredFact>
  dispatchEvents: Map<string, StoredFact>
  terminalEvents: Map<string, StoredFact>
  usageEvents: Map<string, StoredFact>
  /** The system prompts that a fact stored, by `bodyKey`. */
  systemPromptBodies: Set<string>
}

function bodyKey(event: StoredFact, identity: ProviderRequestIdentity, hash: string): string {
  return `${providerRequestBodyScope(identity, event.aggregateId)}\0${hash}`
}

export const PROVIDER_REQUEST_AUDIT_FACT_TYPES = [
  "prompt.assembled",
  "tool_surface.selected",
  "model.requested",
  "model.image.requested",
  "model.request.dispatched",
  "model.response_received",
  "model.usage.recorded",
  "model.stream.summary.recorded",
] as const

export function loadProviderRequestAuditFromEvents(
  events: readonly StoredFact[],
): ProviderRequestAuditEntry[] {
  const state = reduceEvents(events, {
    initialState,
    reduce: reduceProviderRequestAuditEvent,
    factTypes: PROVIDER_REQUEST_AUDIT_FACT_TYPES,
  })
  validateRequestEvidence(state)
  return state.order.map((requestId) => requireEntry(state, requestId))
}

function initialState(): ProviderRequestAuditState {
  return {
    byRequestId: new Map(),
    order: [],
    toolSurfaceByKey: new Map(),
    promptEvents: new Map(),
    toolSurfaceEvents: new Map(),
    requestEvents: new Map(),
    dispatchEvents: new Map(),
    terminalEvents: new Map(),
    usageEvents: new Map(),
    systemPromptBodies: new Set(),
  }
}

function reduceProviderRequestAuditEvent(
  state: ProviderRequestAuditState,
  event: StoredFact,
): ProviderRequestAuditState {
  const fact = parseProjectionFact(event, parseProviderRequestAuditFact)
  const { identity } = fact.payload

  switch (fact.type) {
    case "prompt.assembled": {
      rejectDuplicate(state.promptEvents, fact.payload.requestId, event)
      validateIdentity(state, event, fact.payload.requestId, identity, fact.payload.turn)
      if (fact.payload.systemPrompt !== undefined && hashSystemPrompt(fact.payload.systemPrompt) !== fact.payload.systemPromptHash) {
        throw auditViolation("schema-mismatch", event, `system prompt body does not match hash ${fact.payload.systemPromptHash}`)
      }
      if (fact.payload.treeLeafEntryId !== undefined && !identity.conversationId) {
        throw auditViolation("schema-mismatch", event, `tree leaf has no durable conversation owner for requestId ${fact.payload.requestId}`)
      }
      state.promptEvents.set(fact.payload.requestId, event)
      if (fact.payload.systemPrompt !== undefined) state.systemPromptBodies.add(bodyKey(event, identity, fact.payload.systemPromptHash))
      const conversationId = identity.conversationId
      const treePointer = conversationId && fact.payload.treeLeafEntryId !== undefined
        ? { conversationId, leafEntryId: fact.payload.treeLeafEntryId }
        : undefined
      return upsertRequest(state, fact.payload.requestId, identity, fact.payload.turn, (entry) => {
        entry.prompt = {
          promptKind: fact.payload.promptKind,
          ...(fact.payload.requestPurpose ? { requestPurpose: fact.payload.requestPurpose } : {}),
          messageCount: fact.payload.messageCount,
          estimatedContextTokens: fact.payload.estimatedContextTokens,
          attemptStaticTokens: fact.payload.attemptStaticTokens,
          ...(fact.payload.tokenizer === undefined ? {} : { tokenizer: fact.payload.tokenizer }),
          contextWindow: fact.payload.contextWindow,
          promptSha256: fact.payload.promptSha256,
          systemPromptHash: fact.payload.systemPromptHash,
          toolSurfaceHash: fact.payload.toolSurfaceHash,
          ...(treePointer ? { treePointer } : {}),
          ...(fact.payload.messageParts ? { messageParts: fact.payload.messageParts } : {}),
          ...(fact.payload.parentToolUseId ? { parentToolUseId: fact.payload.parentToolUseId } : {}),
          ...(fact.payload.staleMasking ? { staleMasking: fact.payload.staleMasking } : {}),
          ...(fact.payload.toolHistoryProjection ? { toolHistoryProjection: fact.payload.toolHistoryProjection } : {}),
          ...(fact.payload.historyLowering ? { historyLowering: fact.payload.historyLowering } : {}),
        }
        applyToolSurface(state, entry, bodyKey(event, identity, fact.payload.toolSurfaceHash))
      })
    }
    case "tool_surface.selected": {
      requireProducer(state, event, fact.payload.requestId, identity, fact.payload.turn, "prompt.assembled")
      rejectDuplicate(state.toolSurfaceEvents, fact.payload.requestId, event)
      if (hashToolSurface(fact.payload.tools, fact.payload.omittedTools) !== fact.payload.toolSurfaceHash) {
        throw auditViolation("schema-mismatch", event, `tool surface body does not match hash ${fact.payload.toolSurfaceHash}`)
      }
      state.toolSurfaceEvents.set(fact.payload.requestId, event)
      state.toolSurfaceByKey.set(bodyKey(event, identity, fact.payload.toolSurfaceHash), {
        tools: Object.freeze(fact.payload.tools.map((tool) => Object.freeze({ ...tool }))),
        omittedTools: Object.freeze(fact.payload.omittedTools.map((tool) => Object.freeze({ ...tool }))),
      })
      const prompt = requireEntry(state, fact.payload.requestId).prompt
      if (prompt?.toolSurfaceHash !== fact.payload.toolSurfaceHash) {
        throw auditViolation("schema-mismatch", event, `tool surface hash does not match prompt for requestId ${fact.payload.requestId}`)
      }
      return upsertRequest(state, fact.payload.requestId, identity, fact.payload.turn, (entry) => {
        applyToolSurface(state, entry, bodyKey(event, identity, fact.payload.toolSurfaceHash))
      })
    }
    case "model.requested":
      requireProducer(state, event, fact.payload.requestId, identity, fact.payload.turn, "prompt.assembled")
      rejectDuplicate(state.requestEvents, fact.payload.requestId, event)
      state.requestEvents.set(fact.payload.requestId, event)
      return upsertRequest(state, fact.payload.requestId, identity, fact.payload.turn, (entry) => {
        entry.preparedAt = event.timestamp
        entry.dispatchState = "prepared"
        entry.request = {
          model: fact.payload.model,
          ...(fact.payload.wireModelId === undefined ? {} : { wireModelId: fact.payload.wireModelId }),
          accessProvider: fact.payload.accessProvider,
          modelFamily: fact.payload.modelFamily,
          interactionProfileId: fact.payload.interactionProfileId,
          accessProviderCandidate: fact.payload.accessProviderCandidate,
          ...(fact.payload.catalogProvenance !== undefined ? { catalogProvenance: fact.payload.catalogProvenance } : {}),
          reasoningEffort: fact.payload.reasoningEffort,
          cacheRetention: fact.payload.cacheRetention,
          cacheKey: fact.payload.cacheKey,
          providerOptions: fact.payload.providerOptions,
          ...(fact.payload.speed === undefined ? {} : { speed: fact.payload.speed }),
        }
      })
    case "model.image.requested":
      rejectDuplicate(state.requestEvents, fact.payload.requestId, event)
      validateIdentity(state, event, fact.payload.requestId, identity, fact.payload.turn)
      state.requestEvents.set(fact.payload.requestId, event)
      return upsertRequest(state, fact.payload.requestId, identity, fact.payload.turn, (entry) => {
        const { size, references, model, modelFamily, accessProvider, accessProviderCandidate } = fact.payload
        entry.preparedAt = event.timestamp
        entry.dispatchState = "prepared"
        entry.request = { model, modelFamily, accessProvider, accessProviderCandidate }
        entry.image = { ...(size === undefined ? {} : { size }), references }
      })
    case "model.request.dispatched":
      requireProducer(state, event, fact.payload.requestId, identity, fact.payload.turn, "model.requested")
      rejectDuplicate(state.dispatchEvents, fact.payload.requestId, event)
      if (state.terminalEvents.has(fact.payload.requestId)) {
        throw auditViolation("orphan-event", event, `dispatch follows terminal evidence for requestId ${fact.payload.requestId}`)
      }
      state.dispatchEvents.set(fact.payload.requestId, event)
      return upsertRequest(state, fact.payload.requestId, identity, fact.payload.turn, (entry) => {
        entry.dispatchedAt = event.timestamp
        entry.requestedAt = event.timestamp
        entry.dispatchState = "dispatched"
        entry.completionState = "unknown"
      })
    case "model.response_received":
      requireProducer(state, event, fact.payload.requestId, identity, fact.payload.turn, "model.requested")
      rejectDuplicate(state.terminalEvents, fact.payload.requestId, event)
      state.terminalEvents.set(fact.payload.requestId, event)
      return upsertRequest(state, fact.payload.requestId, identity, fact.payload.turn, (entry) => {
        entry.respondedAt = event.timestamp
        entry.completionState = "terminal"
        entry.response = {
          outcome: fact.payload.outcome,
          durationMs: fact.payload.durationMs,
          stopReason: fact.payload.stopReason,
          responseId: fact.payload.responseId,
          error: fact.payload.error ? { ...fact.payload.error } : undefined,
          ...(fact.payload.transportContext ? { transportContext: fact.payload.transportContext } : {}),
          ...(fact.payload.servedSpeed === undefined ? {} : { servedSpeed: fact.payload.servedSpeed }),
        }
      })
    case "model.usage.recorded": {
      validateIdentity(state, event, fact.payload.requestId, identity, fact.payload.turn)
      const usageEvent = state.usageEvents.get(fact.payload.requestId)
      if (usageEvent?.id === event.id) return state
      if (usageEvent) throw auditViolation("duplicate-event", event, `conflicting model.usage.recorded for requestId ${fact.payload.requestId}`)
      state.usageEvents.set(fact.payload.requestId, event)
      return upsertRequest(state, fact.payload.requestId, identity, fact.payload.turn, (entry) => {
        entry.usage = {
          recordedAt: event.timestamp,
          attemptId: fact.payload.attemptId,
          ...(fact.payload.workflowAttemptId ? { workflowAttemptId: fact.payload.workflowAttemptId } : {}),
          ...(fact.payload.parentToolUseId ? { parentToolUseId: fact.payload.parentToolUseId } : {}),
          coverage: fact.payload.coverage,
          inputTokens: fact.payload.inputTokens,
          outputTokens: fact.payload.outputTokens,
          cacheReadInputTokens: fact.payload.cacheReadInputTokens,
          cacheCreationInputTokens: fact.payload.cacheCreationInputTokens,
          reasoningTokens: fact.payload.reasoningTokens,
          promptTokens: fact.payload.promptTokens,
        }
      })
    }
    case "model.stream.summary.recorded":
      requireProducer(state, event, fact.payload.requestId, identity, fact.payload.turn, "prompt.assembled")
      return upsertRequest(state, fact.payload.requestId, identity, fact.payload.turn, (entry) => {
        entry.stream = fact.payload
      })
  }
}

function applyToolSurface(
  state: ProviderRequestAuditState,
  entry: ProviderRequestAuditEntry,
  key: string,
): void {
  const resolved = state.toolSurfaceByKey.get(key)
  if (!resolved) return
  entry.toolSurface = resolved
}

function upsertRequest(
  state: ProviderRequestAuditState,
  requestId: string,
  identity: ProviderRequestIdentity,
  turn: number,
  mutate: (entry: ProviderRequestAuditEntry) => void,
): ProviderRequestAuditState {
  const entry = ensureEntry(state, requestId, identity, turn)
  mutate(entry)
  return state
}

function ensureEntry(
  state: ProviderRequestAuditState,
  requestId: string,
  identity: ProviderRequestIdentity,
  turn: number,
): ProviderRequestAuditEntry {
  const existing = state.byRequestId.get(requestId)
  if (existing) return existing
  const created: ProviderRequestAuditEntry = { requestId, identity, turn }
  state.byRequestId.set(requestId, created)
  state.order.push(requestId)
  return created
}

function requireEntry(state: ProviderRequestAuditState, requestId: string): ProviderRequestAuditEntry {
  const entry = state.byRequestId.get(requestId)
  if (!entry) throw new Error(`provider-request-audit projection lost requestId ${requestId}`)
  return entry
}

/** Every text request resolves to a stored system prompt and tool surface. An image request has neither. */
function validateRequestEvidence(state: ProviderRequestAuditState): void {
  for (const [requestId, requestEvent] of state.requestEvents) {
    const entry = requireEntry(state, requestId)
    if (entry.image) continue
    const prompt = entry.prompt
    const promptEvent = state.promptEvents.get(requestId)
    if (!prompt || !promptEvent) throw new Error(`provider request ${requestId} lost preparation evidence`)
    if (!state.systemPromptBodies.has(bodyKey(promptEvent, entry.identity, prompt.systemPromptHash))) {
      throw auditViolation("missing-producer-event", requestEvent, `no stored system prompt body for requestId ${requestId}`)
    }
    if (!entry.toolSurface) {
      throw auditViolation("missing-producer-event", requestEvent, `no stored tool surface body for requestId ${requestId}`)
    }
  }
}

function requireProducer(
  state: ProviderRequestAuditState,
  event: StoredFact,
  requestId: string,
  identity: ProviderRequestIdentity,
  turn: number,
  producer: "prompt.assembled" | "model.requested",
): void {
  const entry = state.byRequestId.get(requestId)
  const present = producer === "prompt.assembled" ? state.promptEvents.has(requestId) : state.requestEvents.has(requestId)
  if (!entry || !present) throw auditViolation("missing-producer-event", event, `${producer} has not been observed for requestId ${requestId}`)
  validateIdentity(state, event, requestId, identity, turn)
}

function validateIdentity(state: ProviderRequestAuditState, event: StoredFact, requestId: string, identity: ProviderRequestIdentity, turn: number): void {
  const entry = state.byRequestId.get(requestId)
  if (entry && (entry.identity.providerSessionKey !== identity.providerSessionKey
    || entry.identity.conversationId !== identity.conversationId
    || entry.turn !== turn)) {
    throw auditViolation("schema-mismatch", event, `request identity or turn does not match requestId ${requestId}`)
  }
}

function rejectDuplicate(events: Map<string, StoredFact>, requestId: string, event: StoredFact): void {
  if (events.has(requestId)) throw auditViolation("duplicate-event", event, `duplicate ${event.type} for requestId ${requestId}`)
}

function auditViolation(
  kind: "duplicate-event" | "missing-producer-event" | "orphan-event" | "schema-mismatch",
  event: StoredFact,
  detail: string,
): InvariantViolation {
  return new InvariantViolation({ kind, eventType: event.type, eventPosition: event.position, aggregateId: event.aggregateId, detail })
}
