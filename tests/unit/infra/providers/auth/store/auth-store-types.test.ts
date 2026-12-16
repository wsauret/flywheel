import { parseSchema } from "../../../../../helpers/schema-assertions.js";
import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { type PersistedAuthStore, PersistedAuthStoreSchema, createAuthStoreSchema, CredentialSchema, MeteredCredentialRecordSchema } from "../../../../../../src/infra/providers/auth/store/auth-store-types.js";

describe("CredentialSchema", () => {
  test("rejects credential with unknown type", () => {
    const unknown = { type: "bearer", key: "x" };
    expect(() => parseSchema(CredentialSchema, unknown)).toThrow();
    expect(() => parseSchema(PersistedAuthStoreSchema, { openai_api: { ...unknown, lineageId: crypto.randomUUID() } })).toThrow();
  });

  test("rejects oauth credential missing access", () => {
    expect(() =>
      parseSchema(CredentialSchema, { type: "oauth", refresh: "r", expires: 1 }),
    ).toThrow();
  });

  test("rejects oversized and invalid persisted credential fields", () => {
    expect(() => parseSchema(CredentialSchema, { type: "api_key", key: "x".repeat(64 * 1024 + 1) })).toThrow();
    expect(() => parseSchema(CredentialSchema, { type: "oauth", access: "x".repeat(8 * 1024 + 1), expires: 1 })).toThrow();
    expect(() => parseSchema(CredentialSchema, { type: "oauth", access: "token", expires: Number.POSITIVE_INFINITY })).toThrow();
    expect(() => parseSchema(CredentialSchema, { type: "oauth", access: "token", expires: 32_503_680_000_001 })).toThrow();
  });
});

describe("MeteredCredentialRecordSchema", () => {
  test("requires an opaque UUID lineage on a metered credential", () => {
    const record = { type: "api_key" as const, key: "secret", lineageId: crypto.randomUUID() };
    expect(parseSchema(MeteredCredentialRecordSchema, record)).toEqual(record);
    expect(Schema.decodeUnknownSync(CredentialSchema)(record)).toEqual({ type: "api_key", key: "secret" });
    expect(() => parseSchema(MeteredCredentialRecordSchema, { type: "api_key", key: "secret" })).toThrow();
    expect(() => parseSchema(MeteredCredentialRecordSchema, { ...record, lineageId: "secret-derived-id" })).toThrow();
  });
});

describe("PersistedAuthStoreSchema", () => {
  test("parses valid store with mixed credential types", () => {
    const store = {
      anthropic_api: { type: "api_key", key: "sk-ant", lineageId: crypto.randomUUID() },
      chatgpt: [{ id: "account", identity: "person", credential: { type: "oauth", access: "a", expires: 1 } }],
      github_copilot: {
        type: "oauth",
        access: "cop-tok",
        refresh: "gh-tok",
        accountId: "acct-1",
        enterpriseDomain: "corp.github.com",
        expires: 1700000000000,
        lineageId: crypto.randomUUID(),
      },
    } satisfies PersistedAuthStore;
    expect(parseSchema(PersistedAuthStoreSchema, store)).toEqual(store);
  });

  test("catalog-derived schema rejects an unknown provider id", () => {
    const schema = createAuthStoreSchema(["chatgpt", "openai_api"]);
    expect(() => parseSchema(schema, { removed_provider: { type: "api_key", key: "secret", lineageId: crypto.randomUUID() } })).toThrow("removed_provider");
  });

  test("rejects duplicate stable instance IDs in one provider collection", () => {
    const duplicate = {
      chatgpt: [
        { id: "account-a", identity: "subject-a", credential: { type: "oauth", access: "one", expires: 1 } },
        { id: "account-a", identity: "subject-b", credential: { type: "oauth", access: "two", expires: 1 } },
      ],
    };
    expect(() => parseSchema(PersistedAuthStoreSchema, duplicate)).toThrow();
    expect(() => parseSchema(createAuthStoreSchema(["chatgpt"]), duplicate)).toThrow();
  });
});
