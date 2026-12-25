/**
 * Image requests over the person's accounts (ARCH-PROVIDERS-023, ARCH-PROVIDERS-032).
 *
 * A picture spends an account as a chat request does (PI-MODEL-105), through the kernel's account requests. What is
 * its own is here: which accounts have an image route, how one attempt is recorded, and when another account may try.
 * A picture is paid for when the service makes it, not when the reply arrives, so a request whose outcome is unknown
 * ends the walk.
 */

import { createHash } from "node:crypto";
import { errorDetail, errorMessage } from "../../../infra/diagnostics/error-message.js";
import { Log } from "../../../infra/diagnostics/log.js";
import { durationMs } from "../../../infra/diagnostics/operation-log.js";
import { extractProviderErrorDetail } from "../../../infra/providers/llm/errors/provider-error-copy.js";
import { redactSecrets } from "../../../infra/redact-secrets.js";
import type { ModuleRequestAuditWriter } from "../../agent-runtime/llm/provider-request-audit.js";
import type { AccountRequests } from "../../agent-runtime/llm/routing/account-requests.js";
import type { GeneratedImage, ImageClient, ImageRequest, ImageRoute, ImageUsage } from "../../agent-runtime/llm/routing/image-route.js";
import { httpStatusOf, isFailoverFailure, normalizeProviderAttemptFailure, type ProviderAttemptFailure } from "../../agent-runtime/llm/stream/provider-failure.js";
import type { AdmittedModelRequestExecution, ServingAttribution } from "../../agent-runtime/llm/types.js";
import { settlementDraft, usageAttempt, type UsageSettlementContext } from "../../agent-runtime/request/usage/attempt-settlement.js";

const log = Log.create({ service: "image-generation" });

/** The service refused the request or the account's login, and made nothing. The message states its reason. */
export class ImageRequestRefusedError extends Error {}

/** The request may have reached the service, and no reply says whether it made the picture. */
export class ImageOutcomeUnknownError extends Error {}

type ImageRouteStanding =
  | { readonly kind: "connected"; readonly limits: ImageRoute["limits"] }
  | { readonly kind: "unavailable"; readonly reason: string };

/** The image requests of one runtime generation, over the routes of one module composition. */
export interface ImageGeneration {
  /** Whether a connected account declares an image route now. It reads the captured accounts and never the network. */
  standing(): ImageRouteStanding;
  /** Makes one picture. Rejects with `ImageRequestRefusedError`, `ImageOutcomeUnknownError`, which also covers an
   *  abort after the request left, or the chain's own error when no account can serve now. */
  generate(request: ImageRequest, signal: AbortSignal): Promise<GeneratedImage>;
}

interface ImageGenerationDeps {
  readonly accounts: AccountRequests;
  readonly audit: Pick<ModuleRequestAuditWriter, "recordImageRequest" | "recordDispatch" | "recordResponse">;
  /** Where the attempts settle. Absent for a run that spends no profile. */
  readonly usage: UsageSettlementContext | undefined;
}

/** A picture is one request of its own, not a turn of the conversation, so its records number it 1. */
const IMAGE_TURN = 1;

/** The candidates that have an image route, in their order. The first one's model is the request's model: another
 *  model never stands in for it (PI-MODEL-105). */
function connectedRoutes({ providers, capture }: AccountRequests) {
  const accounts = capture();
  const routes = accounts.candidates.flatMap((candidate) => {
    const route = providers.imageRoutes.get(candidate.providerId);
    return route === undefined ? [] : [{ candidate, route }];
  });
  const first = routes[0]?.route;
  if (first === undefined) return undefined;
  return { accounts, model: first.model, family: first.family, limits: first.limits, routes: routes.filter(({ route }) => route.model === first.model) };
}

/** The first answer that `read` gives over an error and its causes: an adapter wraps the wire error that it classified. */
function fromCauses<T>(error: unknown, read: (cause: Error) => T | undefined): T | undefined {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const answer = read(cause);
    if (answer !== undefined) return answer;
  }
  return undefined;
}

const CONNECTION_NEVER_OPENED: ReadonlySet<unknown> = new Set(["ECONNREFUSED", "ENOTFOUND"]);

/** What a failed attempt proves. `unknown`: the service can have made the picture, so nothing repeats the request.
 *  `advance`: this account did not serve it, and another one may. `refused`: the service answered with a refusal.
 *
 *  The HTTP status of the reply decides before the failure class, because a gateway can put any error body on a lost
 *  answer: a timeout, a conflict, and every server error say nothing about the work before them. */
function verdictOf({ failure, cause }: ProviderAttemptFailure): "unknown" | "advance" | "refused" {
  const status = fromCauses(cause, httpStatusOf);
  if (status !== undefined && (status === 408 || status === 409 || status >= 500)) return "unknown";
  switch (failure._tag) {
    case "QuotaExhaustedFailure":
    case "RateLimitFailure":
    case "ModelAccessFailure":
      return "advance";
    case "TransientNetworkFailure":
    case "OverloadedFailure":
    case "UnknownProviderFailure":
      if (status !== undefined && status >= 400) return "refused";
      return fromCauses(cause, (error) => "code" in error && CONNECTION_NEVER_OPENED.has(error.code) || undefined) ? "advance" : "unknown";
    default:
      return "refused";
  }
}

/** The classified failure, or undefined for one that the classifier hands to no walk, such as an abort that no caller
 *  asked for. That request left and got no reply. */
function classified(error: unknown): ProviderAttemptFailure | undefined {
  try {
    return normalizeProviderAttemptFailure(error);
  } catch {
    return undefined;
  }
}

export function createImageGeneration({ accounts, audit, usage: context }: ImageGenerationDeps): ImageGeneration {
  const { providers } = accounts;

  /** One wire attempt under its durable records. The audit record is durable before the usage record opens, and both
   *  before the request leaves (ARCH-CONTEXT-006). Every exit closes both once. A record that cannot close never costs
   *  the caller a picture that is already paid for: the open usage record stays, and the session's next run settles it
   *  (`recoverSessionUsageSettlements`). A refused login is a value, because only the walk knows whether another
   *  provider may answer. */
  async function attempt(serving: ServingAttribution, client: ImageClient, request: ImageRequest, signal: AbortSignal): Promise<AdmittedModelRequestExecution<GeneratedImage | ImageRequestRefusedError>> {
    const { accessProvider, accessProviderCandidate, model, modelFamily } = serving;
    if (accessProviderCandidate === undefined) throw new Error("An image request needs the account that serves it");
    const attemptId = crypto.randomUUID();
    const handle = await audit.recordImageRequest({
      requestId: attemptId, turn: IMAGE_TURN, model, modelFamily, accessProvider, accessProviderCandidate,
      ...(request.size === undefined ? {} : { size: request.size }),
      references: request.references.map(({ data }) => {
        const bytes = Buffer.from(data, "base64");
        return { bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
      }),
    });
    const entry = context && { ...usageAttempt(attemptId, new Date().toISOString(), context.profileId, serving), coverage: "unmeasured" as const };
    const start = performance.now();
    const fields = () => ({ attemptId, model, provider: accessProvider, references: request.references.length, durationMs: durationMs(start) });
    // The attempt counts as served from the moment that it leaves until a reply proves otherwise.
    let served = false;
    let measured: ImageUsage | undefined;
    let response: Parameters<typeof audit.recordResponse>[1] | undefined;
    try {
      if (context && entry) await context.settlement.begin(settlementDraft(context, attemptId, IMAGE_TURN, entry));
      signal.throwIfAborted();
      await audit.recordDispatch(handle);
      signal.throwIfAborted();
      served = true;
      const image = await client.generate(request, signal);
      log.info("picture generated", { ...fields(), bytes: image.png.byteLength });
      measured = image.usage;
      response = { outcome: "ok" };
      return { kind: "success", value: image };
    } catch (error) {
      // Nothing left, so the caller gets its own stop or the local failure.
      if (!served) throw error;
      if (signal.aborted) {
        log.info("picture request cut off", fields());
        throw new ImageOutcomeUnknownError(errorMessage(signal.reason), { cause: error });
      }
      const normalized = classified(error);
      const verdict = normalized === undefined ? "unknown" : verdictOf(normalized);
      const tag = normalized?.failure._tag ?? "RequestAbortedFailure";
      log.warn("picture request failed", { ...fields(), failure: tag, verdict });
      served = verdict === "unknown";
      // The service's own words can repeat the prompt, so the audit holds only what the reply proves.
      response = { outcome: "fatal_error", error: { tag, message: served ? "No reply states whether the picture was made." : "The service did not make the picture." } };
      const reason = extractProviderErrorDetail(errorMessage(normalized?.cause ?? error));
      if (normalized === undefined || verdict === "unknown") throw new ImageOutcomeUnknownError(reason, { cause: error });
      const { failure } = normalized;
      if (verdict === "advance" && isFailoverFailure(failure)) return { kind: "provider_failure", failure };
      if (failure._tag !== "AuthFailure") throw new ImageRequestRefusedError(reason, { cause: error });
      const refusal = `${providers.selection.shortName(accessProvider)} did not accept this account. Check it in /auth. ${reason}`;
      return { kind: "login_refused", failure, value: new ImageRequestRefusedError(refusal, { cause: error }) };
    } finally {
      const close = async (record: string, write: () => void | Promise<void>): Promise<void> => {
        try {
          await write();
        } catch (error) {
          log.error("picture record not closed", { attemptId, record, error: errorMessage(error), errorDetail: errorDetail(error) });
        }
      };
      if (context && entry) {
        const { settlement } = context;
        const spent = measured;
        if (spent) {
          await close("usage", () => settlement.checkpoint(settlementDraft(context, attemptId, IMAGE_TURN, {
            ...entry, coverage: "complete", currency: "USD", price: spent.price,
            tokens: { input: spent.inputTokens, output: spent.outputTokens, cacheRead: null, cacheWrite: 0, reasoning: 0 },
          })));
        }
        await close("settlement", () => settlement.settle(attemptId, { served }));
      }
      const unsent = { outcome: "fatal_error", error: { tag: "RequestNotSent", message: "The request failed before it left." } } as const;
      await close("response", () => audit.recordResponse(handle, response ?? (signal.aborted ? { outcome: "aborted" } : unsent)));
    }
  }

  return {
    standing() {
      const connected = connectedRoutes(accounts);
      if (connected) return { kind: "connected", limits: connected.limits };
      const names = [...providers.imageRoutes.keys()].map(providers.selection.displayName);
      return { kind: "unavailable", reason: names.length === 0
        ? "no enabled model provider can make pictures; turn one on in Settings"
        : `no connected account can make pictures; connect ${names.join(" or ")} in /auth` };
    },
    async generate(request, signal) {
      const connected = connectedRoutes(accounts);
      if (!connected) throw new Error("No connected account can make pictures");
      const outbound = { ...request, prompt: redactSecrets(request.prompt) };
      let arrived = false;
      let result: GeneratedImage | ImageRequestRefusedError;
      try {
        result = await connected.accounts.run({
          model: connected.model, family: connected.family, signal, onServed: context?.onServed,
          routes: connected.routes.map(({ candidate, route }) => ({ candidate, connect: (connection) => route.connect({ candidate, connection }) })),
          execute: async (serving, client: ImageClient) => {
            const execution = await attempt(serving, client, outbound, signal);
            arrived = execution.kind === "success";
            return execution;
          },
        });
      } catch (error) {
        // The walk discards a result that a stop overtakes, but this one is paid for.
        if (arrived) throw new ImageOutcomeUnknownError(errorMessage(error), { cause: error });
        throw error;
      }
      if (result instanceof ImageRequestRefusedError) throw result;
      return result;
    },
  };
}
