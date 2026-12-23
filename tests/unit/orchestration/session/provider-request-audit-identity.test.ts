import { describe, expect, test } from "bun:test"
import type { StoredFact } from "../../../../src/infra/substrate/store/event-store-types"
import { InvariantViolation } from "../../../../src/infra/guards/invariant"
import type { ProviderRequestAuditFact } from "../../../../src/orchestration/session/runtime-facts/provider-request-audit-facts"
import { loadProviderRequestAuditFromEvents } from "../../../../src/orchestration/session/diagnostics/provider-request-audit-projection"

function storedFact(fact: ProviderRequestAuditFact, position = 1): StoredFact {
  return {
    id: `event-${position}`,
    aggregateId: "session:test",
    sessionId: "test",
    seq: position,
    type: fact.type,
    version: fact.version,
    actor: fact.actor,
    timestamp: position,
    payload: fact.payload,
    position,
  }
}

describe("provider request audit identity", () => {
  test("rejects current facts that disagree on provider session identity", () => {
    const facts: ProviderRequestAuditFact[] = [
      {
        type: "prompt.assembled",
        version: 5,
        actor: "flywheel",
        payload: {
          requestId: "req-mismatch",
          identity: { providerSessionKey: "provider-a", conversationId: "conv-1" },
          turn: 1,
          promptKind: "chat",
          systemPromptHash: "a".repeat(64),
          toolSurfaceHash: "b".repeat(64),
          promptSha256: "c".repeat(64),
          messageCount: 1,
          estimatedContextTokens: 10,
          attemptStaticTokens: 1,
          contextWindow: 200_000,
          treeLeafEntryId: "leaf-1",
        },
      },
      {
        type: "model.requested",
        version: 6,
        actor: "flywheel",
        payload: {
          requestId: "req-mismatch",
          identity: { providerSessionKey: "provider-b", conversationId: "conv-1" },
          turn: 1,
          model: "test-model",
          accessProvider: "test-provider",
          modelFamily: "test-family",
          interactionProfileId: "default",
        },
      },
    ]

    expect(() => loadProviderRequestAuditFromEvents(facts.map((fact, index) => storedFact(fact, index + 1))))
      .toThrow(/request identity or turn does not match/)
  })

  test("rejects a current tree leaf without a durable conversation owner", () => {
    const fact: ProviderRequestAuditFact = {
      type: "prompt.assembled",
      version: 5,
      actor: "flywheel",
      payload: {
        requestId: "req-orphan-leaf",
        identity: { providerSessionKey: "provider-1" },
        turn: 1,
        promptKind: "chat",
        systemPromptHash: "a".repeat(64),
        toolSurfaceHash: "b".repeat(64),
        promptSha256: "c".repeat(64),
        messageCount: 1,
        estimatedContextTokens: 10,
        attemptStaticTokens: 1,
        contextWindow: 200_000,
        treeLeafEntryId: "leaf-1",
      },
    }

    expect(() => loadProviderRequestAuditFromEvents([storedFact(fact)]))
      .toThrow(InvariantViolation)
  })
})
