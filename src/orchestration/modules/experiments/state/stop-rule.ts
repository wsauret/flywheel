import type { ExperimentInitializedFact } from "./facts.js";
import { isMeasured } from "./result-analysis.js";
import type { ExperimentRun } from "./types.js";

const UNKEPT_RUN_LIMIT = 20;

/** Why the loop of the configured segment is over, or null while it may
 *  continue: the charter's iteration cap, or a stall of more than
 *  UNKEPT_RUN_LIMIT runs since the last keep (PI-AGENT-182). */
export function experimentStopReason(
  { segment, maxIterations }: Pick<ExperimentInitializedFact["payload"], "segment" | "maxIterations">,
  runs: readonly ExperimentRun[],
): string | null {
  const segmentRuns = runs.filter((run) => run.segment === segment);
  if (maxIterations !== null && segmentRuns.length >= maxIterations) {
    return `Maximum experiments reached (${maxIterations}). The experiment loop is done.`;
  }
  const unkept = segmentRuns.slice(segmentRuns.findLastIndex((run) => run.status === "keep") + 1);
  if (unkept.length <= UNKEPT_RUN_LIMIT) return null;
  const measured = unkept.filter(isMeasured).length;
  return `Experiment loop stopped: ${unkept.length} runs in a row without a kept change (${measured} measured, ${unkept.length - measured} with no result).`;
}
