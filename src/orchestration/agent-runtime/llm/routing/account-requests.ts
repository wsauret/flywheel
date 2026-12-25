/**
 * The kernel's one way for a module to send its own requests through the person's accounts (ARCH-PROVIDERS-023). A
 * module names its model, the accounts that can serve it, and how one attempt connects and runs. The account order,
 * consent, allowance, availability marks, login rules, and the refusal copy are those of a chat request, because both
 * walk the same chain client on the same binding (`bindAccounts`).
 */

import type { AccessProviderCandidate, ServedRequest } from "../../../../infra/providers/llm/access/access-provider.js";
import type { ModelFamily } from "../../../../infra/providers/llm/models/model-family.js";
import type { AdmittedModelRequestExecution, RequestKind, ServingAttribution } from "../types.js";
import { bindAccounts, candidateCredentialLineage, connectionForCandidate, keepOneAccountOfFixedProviders, type AccountBinding, type EffectiveProviderConnection } from "./client-factory.js";
import { createFailoverClient } from "./failover-client.js";
import type { RoutingDecisions } from "./routing-decisions.js";
import type { RequestAdmission } from "./provider-availability-types.js";

/** One account that can serve a request, and how to connect it on the credentials that the capture holds. */
interface AccountRoute<Client> {
  readonly candidate: AccessProviderCandidate;
  readonly connect: (connection: EffectiveProviderConnection) => Promise<Client>;
}

interface AccountRequest<Client, T> {
  /** The one model of the request. Every route serves it, so its accounts can stand in for each other. */
  readonly model: string;
  readonly family: ModelFamily;
  /** The accounts to try, in the order of the capture's candidates. */
  readonly routes: readonly AccountRoute<Client>[];
  readonly signal: AbortSignal;
  /** Makes one wire attempt on one connected account and states how it settled. An error that it throws ends the
   *  request under its own name. */
  readonly execute: (serving: ServingAttribution, client: Client) => Promise<AdmittedModelRequestExecution<T>>;
  /** Learns once, after the answer, which account served the request (`AdmittedModelRequestRun.onServed`). */
  readonly onServed?: ((served: ServedRequest) => void) | undefined;
}

/** The accounts at one moment. The request that it runs spends exactly these credentials. */
interface AccountCapture {
  /** Every connected account, in automatic order. */
  readonly candidates: readonly AccessProviderCandidate[];
  /** Runs one request, which settles at once: it waits for no account and retries none in place. Rejects with the
   *  chain's error, which states any reset time, when no account can serve now. */
  run<Client, T>(request: AccountRequest<Client, T>): Promise<T>;
}

export interface AccountRequests extends Pick<AccountBinding, "providers"> {
  /** Captures the accounts and their credentials now, without the network. */
  capture(): AccountCapture;
}

interface AccountRequestsDeps extends Omit<AccountBinding, "connection"> {
  readonly connection: () => EffectiveProviderConnection;
  /** Captures consent and allowance together for the candidates of one request. */
  readonly requestAdmission: (connection: EffectiveProviderConnection) => (candidates: readonly AccessProviderCandidate[]) => Promise<RequestAdmission>;
  readonly routing: RoutingDecisions;
}

interface AccountRequestKind<Client> extends RequestKind {
  readonly attempt: ServingAttribution;
  readonly client: Client;
  readonly prepared: undefined;
}

export function createAccountRequests({ connection: captureConnection, requestAdmission, routing, ...binding }: AccountRequestsDeps): AccountRequests {
  const { providers } = binding;
  return {
    providers,
    capture() {
      const connection = captureConnection();
      return {
        candidates: providers.selection.candidates(connection),
        async run<Client, T>({ model, family, routes, signal, execute, onServed }: AccountRequest<Client, T>): Promise<T> {
          const connects = new Map(routes.map(({ candidate, connect }) => [candidate, connect]));
          const candidateAttributions = keepOneAccountOfFixedProviders(
            routes.map(({ candidate }) => Object.freeze({ candidate, wireModelId: model, dataUse: "standard" as const })),
            providers.selection.definitions, connection.authDir, undefined,
          );
          const candidates = candidateAttributions.map(({ candidate }) => candidate);
          const admission = await requestAdmission(connection)(candidates);
          const client = createFailoverClient<AccountRequestKind<Client>>({
            ...bindAccounts({ ...binding, connection }, model, candidates, admission),
            model, family, candidateAttributions, routing, settlesAtOnce: true,
            build: async ({ candidate }) => ({
              attempt: { accessProvider: candidate.providerId, accessProviderCandidate: candidate, credentialLineage: candidateCredentialLineage(connection, candidate), modelFamily: family, model },
              connect: async () => connects.get(candidate)!(await connectionForCandidate(connection, candidate)), // SAFETY: every attribution's candidate is a key of `connects`, which holds the same routes.
            }),
          });
          return (await client.admitRequest()).run<T>({
            signal,
            ...(onServed === undefined ? {} : { onServed }),
            // One revision serves every account, so nothing is prepared for a candidate.
            prepare: () => undefined,
            execute: ({ attempt, client: connected }) => execute(attempt, connected),
          });
        },
      };
    },
  };
}
