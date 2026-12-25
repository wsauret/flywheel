import type { RequestPurpose } from "../../../../infra/providers/llm/usage/request-purpose.js";
import type { UsageEntry } from "../../../../infra/providers/llm/usage/usage-entry.js";
import type { RuntimeConversation } from "../runtime-conversation.js";
import { createTurnUsageTracker, type TurnUsageTracker } from "./turn-usage-tracker.js";
import type { AgentDurableFacts, AgentOptions } from "../../types.js";
import { createProcessUsageSettlement, createSessionUsageSettlement, recoverSessionUsageSettlements } from "../../../session/history/usage-settlement.js";
import type { UsageSettlementContext } from "./attempt-settlement.js";
import type { DurableOwner } from "../../../../infra/substrate/facts/durable-owner.js";
import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js";
import type { SessionFactWriter } from "../../../session/persistence/session-fact-writer.js";

type RuntimeUsageOptions = Pick<AgentOptions, "onEvent" | "purpose" | "usageObserver" | "usageProfile"> & AgentDurableFacts;
type RuntimeUsageConversation = Pick<RuntimeConversation, "requestAccounting" | "sessionId" | "aggregateId" | "artifactScopeId" | "providerSessionKey">;

/** The usage stream that a conversation's requests charge: its request accounting's, else its session's, else its
 *  own artifact scope's. */
export function budgetStreamIdOf(conversation: Pick<RuntimeConversation, "requestAccounting" | "sessionId" | "artifactScopeId">): string {
  return conversation.requestAccounting?.streamId ?? conversation.sessionId ?? conversation.artifactScopeId;
}

/** Prepares turn accounting from its owning stream, and the settlement context that every request of the turn, the
 * loop's and a module's alike, charges. Recovers checkpoints only for a durable conversation owner.
 * Recovery failures propagate before the turn can send a provider request. */
export async function prepareRuntimeUsage(
  options: RuntimeUsageOptions,
  conversation: RuntimeUsageConversation,
  parentToolUseId?: string,
): Promise<{ usageTracker: TurnUsageTracker; usageSettlement: UsageSettlementContext | undefined; budgetStreamId: string }> {
  const { requestAccounting, sessionId, aggregateId } = conversation;
  const budgetStreamId = budgetStreamIdOf(conversation);
  const usageTracker = createTurnUsageTracker({ emit: options.onEvent, budgetStreamId, ...(parentToolUseId ? { parentToolUseId } : {}) });
  const observeCommitted = (entry: UsageEntry, committed: boolean): boolean => {
    if (committed) options.usageObserver?.(entry);
    return committed;
  };
  const commitPublishedUsage = (entry: UsageEntry): boolean => observeCommitted(entry, usageTracker.commitPublishedEntry(entry));
  const commitProcessUsage = (entry: UsageEntry, requestPurpose: RequestPurpose | undefined): boolean => observeCommitted(entry, usageTracker.commitEntry(entry, requestPurpose));
  const usageProfile = options.usageProfile;
  const durable: { owner: DurableOwner; reader: AsyncEventStateReadSurface; writer: SessionFactWriter } | undefined = requestAccounting
    ?? (options.sessionEventWriter && sessionId && aggregateId
      ? { owner: { kind: "session", sessionId }, reader: options.sessionEventReader, writer: options.sessionEventWriter }
      : undefined);
  const settlement = usageProfile
    ? durable
      ? createSessionUsageSettlement({ ...durable, acquireAuthority: usageProfile.acquireAuthority, onCommitted: commitPublishedUsage })
      : createProcessUsageSettlement({ acquireAuthority: usageProfile.acquireAuthority, onCommitted: commitProcessUsage })
    : undefined;
  if (!settlement || !usageProfile) return { usageTracker, usageSettlement: undefined, budgetStreamId };
  if (aggregateId && durable) {
    await recoverSessionUsageSettlements({ ...durable, acquireAuthority: usageProfile.acquireAuthority, onCommitted: commitPublishedUsage }, settlement);
  }
  // A child with its own conversation charges it under that conversation's identity, not under the parent's call.
  const durableParentToolUseId = aggregateId ? undefined : requestAccounting?.parentToolUseId ?? parentToolUseId;
  const observeServed = usageProfile.observeServed;
  const usageSettlement: UsageSettlementContext = {
    settlement,
    profileId: usageProfile.profileId,
    budgetStreamId,
    identity: {
      providerSessionKey: conversation.providerSessionKey,
      ...(!requestAccounting ? { conversationId: aggregateId ?? conversation.artifactScopeId } : {}),
    },
    ...(options.purpose.kind === "workflow-agent" ? { workflowAttemptId: options.purpose.workflowAttemptId } : {}),
    ...(durableParentToolUseId ? { parentToolUseId: durableParentToolUseId } : {}),
    ...(durable && observeServed ? { onServed: (served) => { observeServed(durable.owner, served); } } : {}),
  };
  return { usageTracker, usageSettlement, budgetStreamId };
}
