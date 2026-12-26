import { buildSubagentCompleted } from "../history/subagent-run-fact-writers.js";
import { PublicationReceipts } from "../facts.js";
import { Schema } from "effect";
import type { EndedWorkResult } from "../../../session/control/background-work/background-work-types.js";
import type { InFlightWrite } from "../../../../infra/substrate/store/event-store-types.js";
import type { SessionFactWriter } from "../../../session/persistence/session-fact-writer.js";

/** Records the run's completion. `inFlight` retires state the completion
 *  settles, such as returned messages, in the same append. */
export async function recordSubagentCompletion(
  writer: Pick<SessionFactWriter, "record"> | null | undefined,
  input: {
    childRunId: string;
    result: EndedWorkResult;
    publications?: unknown;
  },
  inFlight?: readonly InFlightWrite[],
): Promise<void> {
  if (!writer) return;
  const usage = input.result.usage;
  await writer.record(buildSubagentCompleted({
    childRunId: input.childRunId,
    status: input.result.status,
    // A person's Stop fails the parent's call, as a failure does.
    isError: input.result.status === "failed" || input.result.status === "stopped",
    ...(input.result.status === "failed" && input.result.modelFailure ? { modelFailure: true } : {}),
    ...(input.result.unlanded ? { unlanded: input.result.unlanded } : {}),
    content: input.result.content,
    ...(input.publications ? { publications: Schema.decodeUnknownSync(PublicationReceipts)(input.publications) } : {}),
    durationMs: usage?.durationMs ?? 0,
    ...(usage ? {
      totalTokens: usage.totalTokens,
      ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
      ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
      ...(usage.cacheReadTokens !== undefined ? { cacheReadInputTokens: usage.cacheReadTokens } : {}),
      ...(usage.cacheCreateTokens !== undefined ? { cacheCreationInputTokens: usage.cacheCreateTokens } : {}),
      ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
      ...(usage.totalCostUsd !== undefined ? { totalCostUsd: usage.totalCostUsd } : {}),
      toolUses: usage.toolUses,
    } : {}),
  }), undefined, inFlight);
}
