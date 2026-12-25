import type { Redacted } from "effect";

/** How the terminal names a credential provider: the `flywheel auth login
 *  --<flag>` spelling and the provider's plain name, which the command line
 *  joins with the sign-in method that the provider's login flow declares. A
 *  provider without a flag is reached by `--provider <id>`. */
export interface CredentialProviderCli {
  readonly name: string;
  readonly flag?: string;
}

/** One account of a login that another program owns. Flywheel holds none of
 *  the login's secrets, except a token that the person pasted for it: it knows
 *  only which account it is and where the program keeps it. */
export interface ExternalAccount {
  /** The program's stable id for the account. */
  readonly accountId: string;
  /** The account as a person reads it, such as an email address. */
  readonly identity: string;
  /** The directory in which the program keeps this login. */
  readonly configDir: string;
  /** The token that the person pasted for this login, which only the program receives (ARCH-BOUNDARIES-012). Absent
   *  for a login that the program keeps itself. */
  readonly token?: Redacted.Redacted<string>;
  /** The account's plan as the program names it, such as "Claude Max", when the program states it. */
  readonly plan?: string;
  /** The program explicitly classifies this account as usage-only, with no included allowance or paid rollover. */
  readonly billing?: "metered";
}

/** One provider account: a subscription instance, or the provider's single stored credential. */
export type AccessProviderAccountIdentity =
  | { readonly kind: "subscription"; readonly providerId: string; readonly instanceId: string }
  | { readonly kind: "singleton"; readonly providerId: string };

/** The stable key of an account. A record that extends an account, such as a spend-mode candidate, keys as its
 *  account: no other field is part of the key. */
export function accessProviderAccountKey<Account extends AccessProviderAccountIdentity>(account: Account): string {
  return account.kind === "subscription"
    ? JSON.stringify([account.kind, account.providerId, account.instanceId])
    : JSON.stringify([account.kind, account.providerId]);
}

/** One exact account lineage: a provider account and the lineage of the credential that it holds. */
export interface AccountLineage {
  readonly account: AccessProviderAccountIdentity;
  readonly lineage: string;
}

/** Where a provider's credentials live: a stored key, a stored OAuth credential under `credentialId`, the
 *  accounts that another program holds inside the auth profile directory `authDir`, or nowhere, for a self-hosted
 *  endpoint that takes no credential (ARCH-PROVIDERS-004). */
export type CredentialStrategy =
  | { readonly kind: "api_key" }
  | {
    readonly kind: "none";
    /** The endpoint's identity, which stands in for a credential lineage: saved model evidence is kept for it and
     *  ends when the endpoint changes. */
    readonly lineage: string;
  }
  | { readonly kind: "oauth"; readonly credentialId: string }
  | {
    readonly kind: "external";
    /** The accounts of the program's logins inside the auth profile directory
     *  `authDir`, each once. A read of the program's files with no launch, so
     *  it is safe at startup. */
    readonly accounts: (authDir: string) => readonly ExternalAccount[];
  };

/** What the credential store reads of a provider: its id, its billing, and where its credentials live. */
export interface CredentialProvider {
  readonly id: string;
  readonly billing: "subscription" | "metered";
  readonly auth: CredentialStrategy;
}

/** A rejected credential identifies its provider for the old profile switch, but never authorizes an account. */
export type ModelPreferenceSource = AccessProviderAccountIdentity | { readonly kind: "provider"; readonly providerId: string };

/** Whether another program owns the provider's login. */
export function isExternalLoginDefinition<Definition extends CredentialProvider>(definition: Definition): definition is Definition & { readonly auth: { readonly kind: "external" } } {
  return definition.auth.kind === "external";
}

/** The auth store key this provider's credentials live under. An external
 *  login stores nothing, and its accounts are known under the provider id. */
export function credentialIdOf(definition: Pick<CredentialProvider, "id" | "auth">): string {
  return definition.auth.kind === "oauth" ? definition.auth.credentialId : definition.id;
}
