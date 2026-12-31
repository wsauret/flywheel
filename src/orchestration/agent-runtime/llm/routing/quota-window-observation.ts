/** What a provider's stated usage and reset times mean for the durable row of an account window. */
import type { AvailabilityObservation } from "../../../../infra/providers/llm/access/availability-store.js";

/** How long a suppression the provider stated no reset for holds. It is a
 *  safe recheck bound, not a capacity claim: after it, one request finds out
 *  what the account can actually do, which is the only authority there is. */
export const SAFE_RECHECK_MS = 5 * 60_000;

/** The durable half of an observation: the state it puts the row in and when
 *  that row stops holding the account back. */
export type DurableObservation = Pick<AvailabilityObservation, "state" | "resetsAtMs" | "nextProbeAtMs">;

function headerNumber(headers: Headers, name: string): number | undefined {
  const raw = headers.get(name);
  if (raw === null) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

/** The durable meaning of one response's headers for one window. A window
 *  with no used-percent header was not described, which states nothing. A
 *  window under its limit or reported inactive (zero minutes long) is a live
 *  observation - a new version of the row, never a deletion, so every other
 *  owner recovers from it. A window at its limit suppresses the account. */
export function chatGptWindowObservation(headers: Headers, prefix: string, observedAtMs: number): DurableObservation | undefined {
  const usedPercent = headerNumber(headers, `${prefix}-used-percent`);
  if (usedPercent === undefined) return undefined;
  if (headerNumber(headers, `${prefix}-window-minutes`) === 0 || usedPercent < 100) return { state: "live" };
  const resetsAtSeconds = headerNumber(headers, `${prefix}-reset-at`);
  return terminalSuppression(observedAtMs, resetsAtSeconds === undefined ? undefined : resetsAtSeconds * 1000);
}

/** The latest moment that a `Date` holds, which every reader of a suppression formats. It lies within the safe integer
 *  range that a row's decoder accepts. */
const LATEST_DATE_MS = 8_640_000_000_000_000;

/** A suppression that holds to the provider-reported reset, or to a bounded
 *  safe recheck moment when the provider reported none: a suppression always
 *  states when it ends. A reset computed from a stated wait is rounded up to a
 *  whole millisecond, and a reset that no row or date can hold is treated as none, so
 *  every process decodes the row. */
export function terminalSuppression(observedAtMs: number, resetsAtMs: number | undefined): DurableObservation {
  const reset = resetsAtMs === undefined ? undefined : Math.ceil(resetsAtMs);
  return reset === undefined || !(reset >= 1 && reset <= LATEST_DATE_MS)
    ? { state: "exhausted", nextProbeAtMs: observedAtMs + SAFE_RECHECK_MS }
    : { state: "exhausted", resetsAtMs: reset };
}
