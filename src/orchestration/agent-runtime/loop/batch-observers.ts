import type { CapabilityCheck } from "../../../infra/definitions/capability-text.js";
import { errorMessage } from "../../../infra/diagnostics/error-message.js";
import { Log } from "../../../infra/diagnostics/log.js";
import { formatRuntimeNotification } from "../../session/control/background-work/runtime-notifications.js";
import type { ContextUtilization } from "../../session/runtime-facts/budget-store-types.js";

const log = Log.create({ service: "batch-observers" });

/** An observer that an agent of a workflow asks after each settled tool
 *  batch. Its notice, when it has one, reaches the agent as a private runtime
 *  notice with that batch's results (ARCH-TOOLS-007). */
export interface BatchObserver {
  onBatchSettled(): string | null | Promise<string | null>;
  /** Starts the observer over, for a new run of the agent. */
  reset(): void;
}

export function createObserverChain(observers: BatchObserver[]) {
  return {
    async onBatchSettled(): Promise<string[]> {
      const notices: string[] = [];
      for (const [index, observer] of observers.entries()) {
        try {
          const notice = await observer.onBatchSettled();
          if (notice !== null) notices.push(notice);
        } catch (error) {
          log.error("capability observer failed", { observerId: `batch-observer-${index}:onBatchSettled`, error: errorMessage(error) });
        }
      }
      return notices;
    },
    reset(): void {
      for (const [index, observer] of observers.entries()) {
        try {
          observer.reset();
        } catch (error) {
          log.error("capability observer failed", { observerId: `batch-observer-${index}:reset`, error: errorMessage(error) });
        }
      }
    },
  };
}

interface BudgetInfo {
  remainingCalls: number;
  remainingTokens: number;
}

/** Tells the agent once which workflow budget limits run low, and again only
 *  when another limit joins them: a notice at every batch would only repeat
 *  itself. */
export function createBudgetAwarenessObserver(
  getBudgetInfo: () => BudgetInfo | null | Promise<BudgetInfo | null>,
): BatchObserver {
  let reportedLimits = "";
  return {
    async onBatchSettled(): Promise<string | null> {
      const info = await getBudgetInfo();
      if (!info) return null;
      const low = [
        ...(info.remainingCalls < 5 ? [{ limit: "attempts", text: `${info.remainingCalls} attempts` }] : []),
        ...(info.remainingTokens < 10_000 ? [{ limit: "tokens", text: `${info.remainingTokens} tokens` }] : []),
      ];
      const limits = low.map(({ limit }) => limit).join(",");
      if (low.length === 0 || limits === reportedLimits) return null;
      reportedLimits = limits;
      return formatRuntimeNotification({
        tag: "workflow_budget_notice",
        handling: `Workflow budget running low: ${low.map(({ text }) => text).join(" and ")} remain. This agent can finish, but no attempt starts after the budget runs out. Prioritize completing your brief efficiently.`,
      });
    },
    reset(): void {
      reportedLimits = "";
    },
  };
}

/** The context of one agent as its latest request measured it. */
export interface ContextUse extends Omit<ContextUtilization, "percent"> {
  /** How many times the agent's context was reset, which tells one context from the next. */
  readonly resets: number;
}

/** The one agent that the batch notices of a chain reach. */
export interface ObservedAgent {
  readonly getContextUse: () => Promise<ContextUse>;
  /** The tools that the agent may call, which a notice may name (ARCH-CONTEXT-033). */
  readonly capabilities: CapabilityCheck;
}

/** The share of the reset size above which an agent is warned. */
const CONTEXT_PRESSURE_SHARE = 0.6;

/** Tells the agent once in each context that a reset comes nearer, while it can
 *  still save what it read (PI-AGENT-176). The reset size is the size of the
 *  next automatic reset, or the window when none can run, because the context
 *  then resets only when it overflows. At or above the reset size the save
 *  round comes next, so the notice would be too late. */
export function createContextPressureObserver({ getContextUse, capabilities }: ObservedAgent): BatchObserver {
  let warnedAtResets: number | undefined;

  return {
    async onBatchSettled(): Promise<string | null> {
      const { promptTokens, contextWindow, compactionTriggerTokens, resets } = await getContextUse();
      const resetTokens = compactionTriggerTokens || contextWindow;
      if (warnedAtResets === resets || promptTokens <= resetTokens * CONTEXT_PRESSURE_SHARE || promptTokens >= resetTokens) return null;
      warnedAtResets = resets;
      const about = (tokens: number): string => (Math.round(tokens / 1_000) * 1_000).toLocaleString("en-US");
      const loss = capabilities("bash") || capabilities("write")
        ? "A reset keeps your checkpoint and your files, and drops everything that you have read. From now on, write what your task needs from each part that you read to a file in your scratchpad directory before you read more."
        : "A reset keeps your checkpoint, and drops everything that you have read.";
      return formatRuntimeNotification({
        tag: "context_pressure_notice",
        handling: `Your context holds about ${about(promptTokens)} tokens and resets at about ${about(resetTokens)}. ${loss} Do not shorten the task.`,
      });
    },
    reset(): void {
      warnedAtResets = undefined;
    },
  };
}
