/** The settlement record of one wire attempt, whatever kind of request made it: whom it charges, and the serving
 *  attribution that it holds whether or not the provider reports usage. */

import type { ServedRequest } from "../../../../infra/providers/llm/access/access-provider.js";
import type { RequestPurpose } from "../../../../infra/providers/llm/usage/request-purpose.js";
import type { UsageEntry } from "../../../../infra/providers/llm/usage/usage-entry.js";
import type { UsageSettlement } from "../../../session/history/usage-settlement.js";
import type { ProviderRequestIdentity } from "../../../session/runtime-facts/provider-request-audit-types.js";
import type { ServingAttribution } from "../../llm/types.js";

/** Where a run's requests settle: its settlement under its profile, keyed by the conversation that it bills. */
export interface UsageSettlementContext {
  readonly settlement: UsageSettlement;
  readonly profileId: string;
  readonly budgetStreamId: string;
  readonly identity: ProviderRequestIdentity;
  readonly workflowAttemptId?: string;
  readonly parentToolUseId?: string;
  /** Learns which route served each request of the run (`AdmittedModelRequestRun.onServed`). */
  readonly onServed?: (served: ServedRequest) => void;
}

export function settlementDraft(context: UsageSettlementContext, attemptId: string, turn: number, entry: UsageEntry, requestPurpose?: RequestPurpose) {
  return {
    entry,
    budgetStreamId: context.budgetStreamId,
    requestId: attemptId,
    identity: context.identity,
    turn,
    ...(context.workflowAttemptId ? { workflowAttemptId: context.workflowAttemptId } : {}),
    ...(context.parentToolUseId ? { parentToolUseId: context.parentToolUseId } : {}),
    ...(requestPurpose ? { requestPurpose } : {}),
  };
}

/** The serving attribution of one attempt, which its record holds whether or not the provider reports usage. */
export function usageAttempt(attemptId: string, occurredAt: string, profileId: string, serving: ServingAttribution): Omit<Extract<UsageEntry, { coverage: "unmeasured" }>, "coverage"> {
  const candidate = serving.accessProviderCandidate;
  if (!candidate || !serving.credentialLineage) throw new Error("Usage settlement requires complete serving attribution");
  return {
    attemptId,
    occurredAt,
    profileId,
    attribution: { kind: "candidate", providerId: candidate.providerId, ...(candidate.kind === "subscription" ? { instanceId: candidate.instanceId } : {}) },
    spendMode: candidate.spendMode,
    credentialLineage: serving.credentialLineage,
    model: serving.model,
    classification: candidate.spendMode === "included" ? "subscription_equivalent" : "real_spend",
  };
}
