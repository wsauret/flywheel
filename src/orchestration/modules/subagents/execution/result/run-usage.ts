import { errorMessage } from "../../../../../infra/diagnostics/error-message.js";
import { Log } from "../../../../../infra/diagnostics/log.js";
import { readCapturedFacts } from "../../../../../infra/substrate/store/event-store-types.js";
import type { ChildExecutionResources } from "../../../../chat/children/child-execution-resources.js";
import { usageEntriesFromFacts } from "../../../../session/runtime-facts/durable-usage.js";
import { countSettledUsage, type SubagentStats } from "./stream-filter.js";

const log = Log.create({ service: "subagent" });

/** Counts in `stats` the usage that a run settled in the child's session from `fromSeq` on, once, after its last script
 *  ended. A failed read costs the completion only the usage of its scripts, never the finished work. */
export async function countRunUsage(stats: SubagentStats, published: Pick<ChildExecutionResources, "sessionId" | "projectionReader" | "awaitDurableFacts">, childRunId: string, fromSeq: number): Promise<void> {
  try {
    await published.awaitDurableFacts();
    const facts = await readCapturedFacts(published.projectionReader, { aggregateId: `session:${published.sessionId}`, types: ["model.usage.measured"], fromSeq });
    countSettledUsage(stats, usageEntriesFromFacts(facts));
  } catch (error) {
    log.warn("subagent usage was not read; its completion counts only its own requests", { childSessionId: published.sessionId, childRunId, error: errorMessage(error) });
  }
}