import { Redacted } from "effect";
import { errorMessage } from "../../../infra/diagnostics/error-message.js";
import { asRecord, isRecord } from "../../../infra/guards/record.js";
import { readBoundedJson, type JsonValue } from "../../../infra/providers/auth/bounded-json.js";
import { providerRequestHeaders } from "../../../infra/providers/llm/provider-request-identity.js";
import type { FetchLike } from "../../../infra/providers/llm/usage/subscription-usage-reader.js";
import { FIREWORKS_ORIGIN, NEXUS_KEYS_URL } from "./wire.js";

const READ_TIMEOUT_MS = 10_000;
const RESPONSE_BYTES = 256 * 1024;
const USER_NAME = /^accounts\/[^/?#]+\/users\/[^/?#]+$/;
/** The states in which a plan serves: a plan that is being canceled serves until its period ends. */
const CURRENT_PLAN_STATES: ReadonlySet<unknown> = new Set(["ACTIVE", "CANCELING"]);

/** Fireworks answered a read with an HTTP error. */
export class FireworksReplyError extends Error {
  constructor(readonly status: number) {
    super(`Fireworks answered HTTP ${status}`);
    this.name = "FireworksReplyError";
  }
}

type FireworksGet = (path: string) => Promise<Response>;

/** Reads of one key from the Fireworks API, which share one deadline. A read rejects with `FireworksReplyError` for an
 *  HTTP error and with the cause for a failed request. */
export function fireworksReads(fetchImpl: FetchLike, key: Redacted.Redacted<string>, signal?: AbortSignal): FireworksGet {
  const deadline = AbortSignal.timeout(READ_TIMEOUT_MS);
  const bounded = signal === undefined ? deadline : AbortSignal.any([signal, deadline]);
  return async (path) => {
    const response = await fetchImpl(`${FIREWORKS_ORIGIN}${path}`, {
      headers: { ...await providerRequestHeaders(), accept: "application/json", authorization: `Bearer ${Redacted.value(key)}` },
      redirect: "error",
      signal: bounded,
    });
    if (response.ok) return response;
    await response.body?.cancel();
    throw new FireworksReplyError(response.status);
  };
}

export interface NexusHolder {
  readonly account: string;
  /** The resource name of the key's user. Absent when Fireworks does not name exactly one, because the plan usage of
   *  another person must never stand in for this key's. */
  readonly user?: string;
}

/** Finds the account and the user of a key. */
export async function findNexusHolder(get: FireworksGet): Promise<NexusHolder> {
  const verified = await get("/verifyApiKey");
  await verified.body?.cancel();
  const account = verified.headers.get("x-fireworks-account-id");
  const email = verified.headers.get("x-fireworks-developer-email");
  if (!account) throw new Error("Fireworks did not name the account of the key");
  if (!email) return { account };
  const query = new URLSearchParams({ filter: `email=${JSON.stringify(email)}`, pageSize: "2" });
  const body = asRecord(await readBoundedJson(await get(`/v1/accounts/${encodeURIComponent(account)}/users?${query}`), RESPONSE_BYTES));
  const users: readonly unknown[] = Array.isArray(body?.users) ? body.users : [];
  const name = users.length === 1 ? asRecord(users[0])?.name : undefined;
  return typeof name === "string" && USER_NAME.test(name) ? { account, user: name } : { account };
}

export async function readNexusPlanUsage(get: FireworksGet, user: string): Promise<JsonValue> {
  return readBoundedJson(await get(`/v1/${user}/nexusPlanUsage`), RESPONSE_BYTES);
}

/** The names of the account's current plans, each once. Empty when the account has none. */
export async function readCurrentNexusPlans(get: FireworksGet, account: string): Promise<readonly string[]> {
  const body = asRecord(await readBoundedJson(await get(`/v1/accounts/${encodeURIComponent(account)}/nexusPlans`), RESPONSE_BYTES));
  if (!Array.isArray(body?.nexusPlans)) throw new TypeError("Fireworks did not list the plans of the account");
  const names = body.nexusPlans.filter(isRecord).filter((plan) => CURRENT_PLAN_STATES.has(plan.state)).map((plan) => {
    const name = [plan.level, plan.tier].find((value) => typeof value === "string" && value.length > 0);
    return typeof name === "string" ? name.charAt(0).toUpperCase() + name.slice(1).toLowerCase() : "";
  });
  return [...new Set(names)];
}

/** Whether a failed usage read states that the user has no plan. */
export function deniesNexusPlan(error: unknown): boolean {
  return error instanceof FireworksReplyError && (error.status === 403 || error.status === 404);
}

/** Resolves when `key` belongs to a Nexus plan. Platform keys have the same prefix, and requests with one are billed
 *  outside any plan, so a login stores a key only after this check. Rejects with a sentence for the person, which says
 *  that the key has no plan only when Fireworks states it. */
export async function requireNexusPlan(key: Redacted.Redacted<string>): Promise<void> {
  const get = fireworksReads(fetch, key);
  const unchecked = (cause: unknown) => new Error(`Could not check the Nexus plan of this key: ${errorMessage(cause)}. Try again.`, { cause });
  const holder = await findNexusHolder(get).catch((error: unknown) => {
    throw error instanceof FireworksReplyError && error.status === 401
      ? new Error(`Fireworks rejected this API key. Make a Nexus key at ${NEXUS_KEYS_URL}`, { cause: error })
      : unchecked(error);
  });
  const [usage, plans] = await Promise.allSettled([
    holder.user === undefined ? undefined : readNexusPlanUsage(get, holder.user),
    readCurrentNexusPlans(get, holder.account),
  ]);
  if ((usage.status === "rejected" && deniesNexusPlan(usage.reason)) || (plans.status === "fulfilled" && plans.value.length === 0)) {
    throw new Error(`This Fireworks key has no Nexus plan. Make a key of a Nexus plan at ${NEXUS_KEYS_URL}`);
  }
  const usageRead = usage.status === "fulfilled" && usage.value !== undefined;
  if (!usageRead && plans.status === "rejected") throw unchecked(plans.reason);
}
