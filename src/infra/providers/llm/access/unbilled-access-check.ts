import { Redacted } from "effect";
import { Log } from "../../../diagnostics/log.js";
import { isRecord, type UnknownRecord } from "../../../guards/record.js";
import { readBoundedJson } from "../../auth/bounded-json.js";
import { providerRequestHeaders } from "../provider-request-identity.js";

const log = Log.create({ service: "unbilled-access-check" });

const CHECK_TIMEOUT_MS = 10_000;
const CHECK_RESPONSE_BYTES = 64 * 1024;

/** How one Chat Completions service states that it does not serve a model to the account. */
export interface UnbilledAccessCheck {
  /** The provider id that the log record names. */
  readonly provider: string;
  /** The root of the service's Chat Completions wire. */
  readonly baseUrl: string;
  /** The service's exact refusal of a model: the HTTP status, and whether the reply's `error` object states it. */
  readonly refusal: { readonly status: number; readonly stated: (error: UnknownRecord) => boolean };
}

/** Whether the service refuses `wireModelId`. The service decides that before it reads the rest of a request, so a
 *  body without messages states it and can never be served or billed. Only the refusal itself is an answer: any other
 *  response, or none, is no refusal. */
async function refusesModel({ baseUrl, refusal }: UnbilledAccessCheck, key: Redacted.Redacted<string>, wireModelId: string, signal: AbortSignal): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: { ...await providerRequestHeaders(), "content-type": "application/json", Authorization: `Bearer ${Redacted.value(key)}` },
      body: JSON.stringify({ model: wireModelId }),
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]),
    });
    if (response.status !== refusal.status) {
      await response.body?.cancel();
      return false;
    }
    const body = await readBoundedJson(response, CHECK_RESPONSE_BYTES);
    return isRecord(body) && isRecord(body.error) && refusal.stated(body.error);
  } catch {
    if (signal.aborted) throw signal.reason;
    return false;
  }
}

/** The listed `rows` without the models that the service refuses to the account. Every discovery checks each model
 *  again, so a model that the account gains is listed by the next one (PI-MODEL-109). A row whose `wireModelId` is
 *  undefined stays unchecked. Rejects only when `signal` aborts. */
export async function withoutRefusedModels<Row>(check: UnbilledAccessCheck, key: Redacted.Redacted<string>, rows: readonly Row[], wireModelId: (row: Row) => string | undefined, signal: AbortSignal): Promise<readonly Row[]> {
  const refused = await Promise.all(rows.map(async (row) => {
    const wire = wireModelId(row);
    return wire !== undefined && await refusesModel(check, key, wire, signal);
  }));
  const served = rows.filter((_, index) => refused[index] !== true);
  log.debug("listed models checked", { provider: check.provider, listed: rows.length, refused: rows.length - served.length });
  return served;
}
