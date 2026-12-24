/**
 * Soft budget steering for a capped handoff run (subagent or workflow
 * worker), ahead of the exhaustion turn at the cap in budget-exhaust.ts.
 * The budget asks the agent to wrap up and never refuses its work
 * (PI-AGENT-138).
 *
 * From 80% of the cap used until the cap, the turn's last tool result gets a trailing
 * budget line so the model consolidates remaining work and heads for
 * handoff. In-band tool-result text on purpose: an injected user message
 * reads as a fresh instruction and draws a reply of its own, which would
 * itself burn turns.
 *
 * A run without a cap, or without a handoff (chat), gets no trailer.
 */

import type { ToolResultEntry } from "../turn/agent-state.js";

const NUDGE_RATIO = 0.8;

export interface BudgetNudge {
  /** The results with the budget trailer appended to the last entry once the
   *  nudge stage is reached; the input unchanged before it. `turnsUsed`
   *  counts the turn whose results these are, and the model requests that its
   *  scripts made. */
  applyTrailer(results: ReadonlyArray<ToolResultEntry>, turnsUsed: number): ReadonlyArray<ToolResultEntry>;
  /** The most UTF-8 bytes that `applyTrailer` can add to the text of a result of the turn that starts at `turnsUsed`,
   *  the "\n" that joins it to the text before it included. A turn below the nudge stage counts too, because the
   *  model requests of its scripts can reach the stage before its results are committed. A route that bounds each
   *  delivered result reserves them, because the trailer can go to any call of the turn. */
  trailerBytes(turnsUsed: number): number;
}

const INACTIVE: BudgetNudge = {
  applyTrailer: (results) => results,
  trailerBytes: () => 0,
};

/** `firstCall` is the call count at which the budget started: a budget that
 *  a Resume gave a parked run counts from the calls that the run had used. */
export function createBudgetNudge(maxLLMCalls: number | undefined, handoffConfigured: boolean, firstCall = 0): BudgetNudge {
  if (maxLLMCalls === undefined || !handoffConfigured) return INACTIVE;
  const max = maxLLMCalls;
  const budget = max - firstCall;
  const nudgeAt = firstCall + Math.ceil(budget * NUDGE_RATIO);
  // At the cap the exhaustion turn's notice follows at once and names the one call that still runs.
  const trailer = (turnsUsed: number) => turnsUsed < nudgeAt || turnsUsed >= max
    ? undefined
    : `[budget: ${max - turnsUsed} of ${budget} turns remain. Consolidate: batch every remaining independent tool call into your next turns and call handoff before the cap.]`;
  return {
    applyTrailer(results, turnsUsed) {
      const last = results[results.length - 1];
      const text = trailer(turnsUsed);
      if (!last || text === undefined) return results;
      return [...results.slice(0, -1), { ...last, content: [...last.content, { type: "text", text }] }];
    },
    trailerBytes(turnsUsed) {
      // The count of remaining turns, and with it the text, only gets shorter after the stage is reached.
      const text = trailer(Math.max(turnsUsed, nudgeAt));
      return text === undefined ? 0 : Buffer.byteLength(`\n${text}`, "utf8");
    },
  };
}
