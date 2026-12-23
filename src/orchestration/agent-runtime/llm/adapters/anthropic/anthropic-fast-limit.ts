import Anthropic from "@anthropic-ai/sdk";
import { Log } from "../../../../../infra/diagnostics/log.js";
import { coalesceRepeats } from "../../../../../infra/diagnostics/repeat-coalescer.js";
import type { AccessProviderId } from "../../../../../infra/providers/llm/access/access-provider.js";
import { getRetryAfterMs } from "../../stream/provider-failure.js";

const log = Log.create({ service: "llm-anthropic" });

interface FastRoute {
  readonly accessProvider: AccessProviderId;
  readonly model: string;
}

/** Each request that Anthropic's fast limit refused and that went out again at standard speed. Fast stays on for the
 *  next request, so a spent limit refuses every request until it resets. */
const fastLimitRefusals = coalesceRepeats<FastRoute & { readonly retryAfterMs: number | undefined }>({
  windowMs: 60_000,
  first: (_route, refusal) => log.info("fast limit reached, request sent at standard speed", { ...refusal }),
  repeated: (route, { count, windowMs }) => log.info("fast limit still reached, requests sent at standard speed", { route, count, windowMs }),
});

/** Sends one fast request, and sends it once more through `sendStandard` when the fast limit refuses it. Anthropic
 *  meters fast requests on a limit of their own, so the refusal says nothing about the account's standard limit: the
 *  standard request goes out before any wait, retry, or failover, and only its outcome counts (PI-MODEL-107). */
export async function withinFastLimit<Stream>(route: FastRoute, sendFast: () => Promise<Stream>, sendStandard: () => Promise<Stream>): Promise<Stream> {
  try {
    return await sendFast();
  } catch (error) {
    if (!(error instanceof Anthropic.APIError) || error.status !== 429) throw error;
    fastLimitRefusals.observe(`${route.accessProvider}/${route.model}`, { ...route, retryAfterMs: getRetryAfterMs(error) });
    return await sendStandard();
  }
}
