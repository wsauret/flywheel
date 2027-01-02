import type { AgentLoopPersistence, AgentLoopSeed } from "../agent-loop-types.js";
import { promptKindForPurpose } from "./prompt/agent-purpose.js";
import { createProviderRequestAuditWriter } from "../llm/provider-request-audit.js";
import type { AgentConversation, AgentOptions } from "../types.js";
import { projectToolHistoryAsContext } from "../llm/history/tool-history-projection.js";
import { conversationHistorySource, type RequestHistorySource } from "../../session/diagnostics/request-history.js";

/** The keys that scope a conversation's provider session, artifacts, and retrieval. */
export interface RuntimeConversationScopes {
  readonly providerSessionKey: string;
  readonly artifactScopeId: string;
  readonly retrievalSessionId: string;
}

export interface RuntimeConversation extends RuntimeConversationScopes {
  readonly sessionId?: string;
  readonly aggregateId?: string;
  readonly requestAccounting?: Extract<AgentConversation, { kind: "replay" }>["requestAccounting"];
  readonly resolveLeafId?: () => Promise<string | null>;
  /** The conversation that a replay continues from. */
  readonly historySource?: RequestHistorySource | undefined;
  readonly flush?: (protectedToolUseIds?: ReadonlySet<string>) => Promise<void>;
  readonly awaitDurableFacts?: () => Promise<void>;
  readonly persistence: AgentLoopPersistence;
  readonly seed: () => AgentLoopSeed | Promise<AgentLoopSeed>;
}

const EMPTY_PERSISTENCE: AgentLoopPersistence = { history: { append: () => {} } };
function sessionScopes(sessionId: string | undefined, fallbacks: RuntimeConversationScopes) {
  return {
    artifactScopeId: sessionId ?? fallbacks.artifactScopeId,
    retrievalSessionId: sessionId ?? fallbacks.retrievalSessionId,
  };
}

export function resolveRuntimeConversation(conversation: AgentConversation, fallbacks: RuntimeConversationScopes): RuntimeConversation {
  switch (conversation.kind) {
    case "durable-tree":
      return {
        ...sessionScopes(conversation.sessionId, fallbacks),
        providerSessionKey: conversation.providerSessionKey ?? fallbacks.providerSessionKey,
        sessionId: conversation.sessionId,
        aggregateId: conversation.conversationId,
        resolveLeafId: conversation.resolveLeafId,
        flush: conversation.flush,
        awaitDurableFacts: conversation.awaitDurableFacts,
        persistence: {
          history: {
            append: conversation.append,
            reserveId: conversation.reserveMessageId,
            releaseId: conversation.releaseMessageId,
          },
          captureCommittedForkMessages: conversation.captureCommittedForkMessages,
          committedTree: conversation.committedTree,
          ...(conversation.recordInterruption ? { recordInterruption: conversation.recordInterruption } : {}),
          ...(conversation.carryTurnEnd ? { carryTurnEnd: conversation.carryTurnEnd } : {}),
          ...(conversation.recordCompaction ? { recordCompaction: conversation.recordCompaction } : {}),
        },
        seed: () => ({ kind: "resume", priorMessages: [...conversation.priorMessages] }),
      };
    case "replay": {
      const contextOnly = conversation.historyProjection === "context-only";
      const priorMessages = contextOnly ? projectToolHistoryAsContext(conversation.priorMessages) : [...conversation.priorMessages];
      return {
        ...sessionScopes(conversation.sessionId, fallbacks),
        providerSessionKey: conversation.providerSessionKey ?? fallbacks.providerSessionKey,
        sessionId: conversation.sessionId,
        persistence: EMPTY_PERSISTENCE,
        ...(conversation.requestAccounting ? { requestAccounting: conversation.requestAccounting } : {}),
        historySource: conversation.continues && conversationHistorySource(conversation.continues, conversation.priorMessages, priorMessages, contextOnly),
        seed: () => ({ kind: "resume", priorMessages }),
      };
    }
    case "stateless":
      return {
        ...sessionScopes(undefined, fallbacks),
        providerSessionKey: fallbacks.providerSessionKey,
        persistence: EMPTY_PERSISTENCE,
        seed: () => ({ kind: "fresh" }),
      };
  }
}

export function createRuntimeRequestAudit(
  options: AgentOptions,
  conversation: RuntimeConversation,
): ReturnType<typeof createProviderRequestAuditWriter> {
  const writer = conversation.requestAccounting?.writer ?? options.sessionEventWriter;
  const parentToolUseId = options.purpose.kind === "subagent" ? options.purpose.parentToolUseId : conversation.requestAccounting?.parentToolUseId;
  return createProviderRequestAuditWriter({
    ...(conversation.sessionId ? { sessionId: conversation.sessionId } : {}),
    ...(conversation.requestAccounting ? { owner: conversation.requestAccounting.owner } : conversation.sessionId ? { owner: { kind: "session" as const, sessionId: conversation.sessionId } } : {}),
    ...(writer ? { writer } : {}),
    ...(conversation.requestAccounting?.dedup ? { dedup: conversation.requestAccounting.dedup } : {}),
    identity: {
      providerSessionKey: conversation.providerSessionKey,
      ...(conversation.aggregateId ? { conversationId: conversation.aggregateId } : {}),
    },
    promptKind: promptKindForPurpose(options.purpose),
    ...(conversation.resolveLeafId ? { resolveTreeLeafEntryId: conversation.resolveLeafId } : {}),
    ...(conversation.historySource ? { historySource: conversation.historySource } : {}),
    ...(parentToolUseId ? { parentToolUseId } : {}),
    ...(options.auditObserver ? { observe: options.auditObserver } : {}),
  });
}
