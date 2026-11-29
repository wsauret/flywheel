import { CorruptEventRowError, type AsyncEventStateReadSurface } from "../../infra/substrate/store/event-store-types.js";
import type { BudgetLimitKind } from "../control-facts/committed-control.js";
import { workflowAggregateId } from "./run-facts.js";

/** Workflow budget limits. Flywheel checks them before each attempt starts
 *  and never stops an attempt that is already running (PI-AGENT-041).
 *  `max_invocations` counts attempts, not model requests. */
export interface BudgetLimits {
  max_invocations: number;
  max_tokens: number | null;
  max_wall_clock_minutes: number | null;
  max_cost_usd?: number | null;
}

interface BudgetUsageSnapshot {
  invocationsUsed: number;
  /** Tokens the providers reported. A request served without a usage report adds none. */
  tokensUsed: number;
  /** Requests served without a usage report, which the token reason names. */
  unmeasuredRequests?: number;
  costUsed?: number;
  /** Wall-clock milliseconds since the durable workflow launch. Work without a
   * committed workflow launch has no elapsed time, so no wall-clock limit applies. */
  elapsedMs?: number;
}

export const DEFAULT_BUDGET = {
  max_invocations: 0,
  max_tokens: 0,
  max_wall_clock_minutes: 0,
} as const;

type BudgetConfig = {
  max_invocations: number;
  max_tokens: number;
  max_wall_clock_minutes: number;
};

export function toBudgetLimits(budget: BudgetConfig): BudgetLimits {
  return {
    max_invocations: budget.max_invocations,
    max_tokens: budget.max_tokens > 0 ? budget.max_tokens : null,
    max_wall_clock_minutes: budget.max_wall_clock_minutes > 0 ? budget.max_wall_clock_minutes : null,
  };
}

/** One spent limit and the words that name it. */
interface SpentBudgetLimit {
  readonly kind: BudgetLimitKind;
  readonly reason: string;
}

/** Every limit that `usage` has spent, in the order the pause reason names them. */
function spentBudgetLimits(limits: BudgetLimits, usage: BudgetUsageSnapshot): SpentBudgetLimit[] {
  const spent: SpentBudgetLimit[] = [];
  if (limits.max_invocations > 0 && usage.invocationsUsed >= limits.max_invocations) {
    spent.push({ kind: "invocations", reason: `Attempt limit reached (${usage.invocationsUsed}/${limits.max_invocations})` });
  }
  if (limits.max_tokens !== null && usage.tokensUsed >= limits.max_tokens) {
    const unmeasured = usage.unmeasuredRequests ?? 0;
    const unreported = unmeasured === 0 ? "" : `; ${unmeasured} unmeasured ${unmeasured === 1 ? "request" : "requests"} added no tokens`;
    spent.push({ kind: "tokens", reason: `Token limit reached (${usage.tokensUsed}/${limits.max_tokens} reported tokens${unreported})` });
  }
  if (limits.max_cost_usd != null && (usage.costUsed ?? 0) >= limits.max_cost_usd) {
    spent.push({ kind: "cost", reason: `Cost limit reached ($${(usage.costUsed ?? 0).toFixed(2)}/$${limits.max_cost_usd.toFixed(2)})` });
  }
  if (limits.max_wall_clock_minutes !== null && usage.elapsedMs !== undefined
    && usage.elapsedMs >= limits.max_wall_clock_minutes * 60_000) {
    spent.push({ kind: "wall_clock", reason: `Wall-clock limit reached (${Math.floor(usage.elapsedMs / 60_000)}/${limits.max_wall_clock_minutes} minutes)` });
  }
  return spent;
}

export function budgetExhaustionReason(limits: BudgetLimits, usage: BudgetUsageSnapshot): string | null {
  return spentBudgetLimits(limits, usage)[0]?.reason ?? null;
}

/** Usage counters the workflow budget gate reads before each attempt. */
interface WorkflowBudgetUsage {
  getInvocationsUsed(): Promise<number>;
  /** The tokens providers reported, and the requests served without a report. */
  getTokensUsed(): Promise<{ readonly reported: number; readonly unmeasuredRequests: number }>;
}

/** The pause reason when the workflow has spent a configured limit that
 * `lifted` does not hold, or null, with every limit that is spent now.
 * Elapsed wall-clock time counts from the committed launch, so the limit holds
 * across pauses, resumes, and process restarts. */
export async function workflowBudgetRefusal(input: {
  readonly budget: BudgetConfig;
  readonly usage: WorkflowBudgetUsage;
  readonly reader: AsyncEventStateReadSurface;
  readonly sessionId: string;
  readonly nowMs?: number;
  /** The limits that an explicit Resume lifted for this run (PI-AGENT-041). */
  readonly lifted?: ReadonlySet<BudgetLimitKind>;
}): Promise<{ readonly refusal: string | null; readonly spent: readonly BudgetLimitKind[] }> {
  const limits = toBudgetLimits(input.budget);
  const launchedAt = limits.max_wall_clock_minutes === null ? null : await readWorkflowLaunchedAt(input.reader, input.sessionId);
  // Workflow token usage sums every member, so the gate reads it only when a limit can use it.
  const tokens = limits.max_tokens === null ? undefined : await input.usage.getTokensUsed();
  const spent = spentBudgetLimits(limits, {
    invocationsUsed: await input.usage.getInvocationsUsed(),
    tokensUsed: tokens?.reported ?? 0,
    ...(tokens === undefined ? {} : { unmeasuredRequests: tokens.unmeasuredRequests }),
    ...(launchedAt === null ? {} : { elapsedMs: (input.nowMs ?? Date.now()) - launchedAt }),
  });
  const pausing = spent.find(({ kind }) => !input.lifted?.has(kind));
  return {
    refusal: pausing ? `Budget exhausted: ${pausing.reason}. The workflow paused before its next attempt.` : null,
    spent: spent.map(({ kind }) => kind),
  };
}

/** The commit time of the session's first workflow root, which is the launch,
 * or null before the launch commits. A recovery root keeps this launch: it
 * restarts a task inside the same workflow. The envelope timestamp needs no
 * payload decode, so a tolerant read keeps a launch row that no longer parses. */
async function readWorkflowLaunchedAt(reader: AsyncEventStateReadSurface, sessionId: string): Promise<number | null> {
  const { facts } = await reader.readSlice(
    { aggregateId: workflowAggregateId(sessionId), types: ["workflow.control.initialized"], order: "asc", limit: 1 },
    true,
  );
  const launch = facts[0];
  if (!launch) return null;
  return launch instanceof CorruptEventRowError ? launch.row.timestamp : launch.timestamp;
}
