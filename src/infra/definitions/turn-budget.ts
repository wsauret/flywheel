import { Schema } from "effect";

/** The turn budget of one agent run: the most LLM calls it may make, at
 *  least one, or "none" for a run with no cap (PI-AGENT-139). A persona's
 *  `maxTurns` is the default; a dispatch, a workflow file, or a Resume can
 *  set another value through its `max_llm_calls` field. */
export type TurnBudget = number | "none";

/** The durable and authored form of a turn budget. */
export const TurnBudgetSchema = Schema.Union([Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), Schema.Literal("none")]);

/** The loop's `maxLLMCalls` for a budget. Undefined runs with no cap: no
 *  wrap-up nudge and no exhaustion turn. */
export function maxLLMCallsOf(budget: TurnBudget): number | undefined {
  return budget === "none" ? undefined : budget;
}

/** The `max_llm_calls` property of a tool input schema. A union inside a
 *  property is allowed; only the schema root must be one object
 *  (ARCH-TOOLS-003). */
export function turnBudgetInputSchema(description: string) {
  return {
    anyOf: [{ type: "integer", minimum: 1 }, { type: "string", enum: ["none"] }],
    description,
  } as const;
}

/** Reads the `max_llm_calls` value of a tool call. The central validator
 *  checks only its type, so this also refuses an integer below one.
 *  Absent gives `undefined`: the caller's default applies. */
export function parseTurnBudgetInput(value: unknown): { readonly ok: true; readonly budget: TurnBudget | undefined } | { readonly ok: false; readonly error: string } {
  if (value === undefined) return { ok: true, budget: undefined };
  if (value === "none" || (typeof value === "number" && Number.isInteger(value) && value >= 1)) return { ok: true, budget: value };
  return { ok: false, error: `max_llm_calls must be an integer of at least 1 or "none", not ${JSON.stringify(value)}.` };
}
