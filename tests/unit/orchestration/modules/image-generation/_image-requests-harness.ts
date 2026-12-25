import { Redacted } from "effect";
import { captureProviderConnection } from "../../../../../src/infra/providers/auth/auth-context.js";
import type { UsageEntry } from "../../../../../src/infra/providers/llm/usage/usage-entry.js";
import { createAccessProviderSelection } from "../../../../../src/infra/providers/llm/access/access-provider.js";
import { LlmStreamError } from "../../../../../src/orchestration/agent-runtime/llm/errors.js";
import { createProviderRequestAuditWriter } from "../../../../../src/orchestration/agent-runtime/llm/provider-request-audit.js";
import { createAccountRequests } from "../../../../../src/orchestration/agent-runtime/llm/routing/account-requests.js";
import { createRoutingDecisions } from "../../../../../src/orchestration/agent-runtime/llm/routing/routing-decisions.js";
import type { UsageSettlementContext } from "../../../../../src/orchestration/agent-runtime/request/usage/attempt-settlement.js";
import type { ProviderRequestAuditFact } from "../../../../../src/orchestration/session/runtime-facts/provider-request-audit-facts.js";
import type { GeneratedImage, ImageRequest, ImageRoute } from "../../../../../src/orchestration/agent-runtime/llm/routing/image-route.js";
import { createImageGeneration } from "../../../../../src/orchestration/modules/image-generation/image-requests.js";
import { requestAdmissionFromCaptures } from "../../../../../src/orchestration/agent-runtime/llm/routing/request-admission.js";
import { createProcessUsageSettlement, type UsageSettlementDraft } from "../../../../../src/orchestration/session/history/usage-settlement.js";
import { authProviders } from "../../../../helpers/auth-context.js";
import { twoColorPng } from "../../../../helpers/image.js";
import { testProviderRegistry } from "../../../../helpers/provider-authority.js";
import { fakeAvailability, type AvailabilityScript } from "../../agent-runtime/llm/_provider-chain-harness.js";

const LINEAGE = "3f2a9c1b-7d4e-4c55-9a01-0123456789ab";
export const PICTURE: GeneratedImage = {
  png: Buffer.from(twoColorPng(4, 2), "base64"),
  usage: { inputTokens: 12, outputTokens: 300, price: { kind: "unavailable", reason: "missing-rate-card" } },
};
export const httpError = (status: number, message: string, code?: string) => Object.assign(new Error(message), { status, ...(code === undefined ? {} : { code }) });
/** A connection failure as a provider's image client reports it: the code is only in the cause. */
export const lostConnection = (code: string) => new LlmStreamError("Connection error.", "transient", undefined, { cause: Object.assign(new TypeError("Unable to connect"), { code }) });

type Answer = (request: ImageRequest, signal: AbortSignal) => Promise<GeneratedImage>;

/** The image requests of a profile with the accounts that `answers` names: a ChatGPT sign-in, an OpenAI key, or both.
 *  Everything between the request and the wire is the production walk; `sent` lists the wire attempts. */
export function imageRequests(answers: { readonly chatgpt?: Answer; readonly openai_api?: Answer }, script: AvailabilityScript = {}, hooks: {
  readonly onBegin?: (attemptId: string) => void;
  readonly onCheckpoint?: () => void;
  readonly audit?: Parameters<typeof createImageGeneration>[0]["audit"];
  readonly usage?: UsageSettlementContext;
  readonly onServed?: NonNullable<UsageSettlementContext["onServed"]>;
  /** ChatGPT keeps one account, as a provider whose accounts never rotate does. */
  readonly chatGptNeverRotates?: true;
} = {}) {
  const sent: string[] = [];
  const prompts: string[] = [];
  const audited: ProviderRequestAuditFact[] = [];
  const settled: UsageEntry[] = [];
  const route = (provider: "chatgpt" | "openai_api"): ImageRoute => ({
    model: "gpt-image-2", family: "openai", limits: { edgeMultiple: 16 },
    connect: async () => ({ generate: async (request, signal) => {
      sent.push(provider);
      prompts.push(request.prompt);
      return (answers[provider] ?? (async () => PICTURE))(request, signal);
    } }),
  });
  const connection = captureProviderConnection({
    profileId: "default", authDir: "/scratch/auth",
    auth: {
      providers: authProviders({ apiKeys: answers.openai_api ? { openai_api: "test-openai-key" } : {} }),
      credentialLineages: answers.openai_api ? { openai_api: LINEAGE } : {}, droppedCredentials: [],
    },
    subscriptionCredentials: answers.chatgpt
      ? new Map([["chatgpt", [{ instanceId: "9b1f7a52-6f0e-4d3b-8c11-abcdefabcdef", identity: "person", credential: { type: "oauth" as const, access: Redacted.make("a"), refresh: Redacted.make("r"), expires: Date.now() + 3_600_000 } }]]])
      : new Map(),
  });
  const { availability, ...observed } = fakeAvailability(script);
  const settlement = createProcessUsageSettlement({
    acquireAuthority: async (profileId) => ({ profileId, authorityIncarnation: "i", append: async () => ({ kind: "appended" as const }), release: async () => {} }),
    onCommitted: (entry) => { settled.push(entry); },
  });
  const usage = {
    profileId: "default", budgetStreamId: "stream", identity: { providerSessionKey: "session" }, onServed: hooks.onServed,
    settlement: {
      ...settlement,
      begin: async (draft: UsageSettlementDraft) => { await settlement.begin(draft); hooks.onBegin?.(draft.entry.attemptId); },
      checkpoint: async (draft: UsageSettlementDraft) => { hooks.onCheckpoint?.(); await settlement.checkpoint(draft); },
    },
  };
  const registry = testProviderRegistry();
  const selection = hooks.chatGptNeverRotates
    ? createAccessProviderSelection(registry.selection.definitions.map((definition) => definition.id === "chatgpt" ? { ...definition, accountRotation: "never" as const, preferredAccount: () => undefined } : definition))
    : registry.selection;
  const images = createImageGeneration({
    accounts: createAccountRequests({
      providers: { ...registry, selection, imageRoutes: new Map([["chatgpt", route("chatgpt")], ["openai_api", route("openai_api")]]) },
      connection: () => connection,
      // No consent capture: the person allowed no paid mode.
      requestAdmission: () => () => requestAdmissionFromCaptures(undefined, connection),
      availability: { forCandidates: () => availability },
      routing: createRoutingDecisions(),
    }),
    audit: hooks.audit ?? createProviderRequestAuditWriter({ identity: usage.identity, promptKind: "chat", observe: (fact) => { audited.push(fact); } }),
    usage: hooks.usage ?? usage,
  });
  const generate = (signal = new AbortController().signal, request: Partial<ImageRequest> = {}) => images.generate({ prompt: "a harbor", references: [], ...request }, signal);
  return { images, availability, observed, sent, prompts, settled, audited, generate };
}
