import { describe, expect, test } from "bun:test"
import type { AuthProviderAccountStatus, AuthProviderStatus } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { subscriptionSpendAccountCorrelationId } from "../../../../../src/protocol/auth/subscription-spend-consent-protocol-types.js"
import { buildAuthRows, buildProviderOptions, type AuthRow } from "../../../../../src/tui/modals/auth/auth-modal-options.js"

/** The heading label, provider id, or account instance id a row shows. */
function rowKey(row: AuthRow): string {
  switch (row.kind) {
    case "heading": return row.label
    case "provider-group":
    case "provider": return row.option.id
    case "account": return row.account.instanceId
    default: return row.kind
  }
}

function status(providerId: AuthProviderStatus["providerId"], overrides: Partial<AuthProviderStatus> = {}): AuthProviderStatus {
  return {
    providerId,
    kind: "singleton",
    source: "unconfigured",
    expired: false,
    modelCapable: true,
    loginMethod: "api-key",
    statusRank: 10,
    group: "model",
    displayName: providerId,
    accounts: [],
    ...overrides,
  }
}

describe("auth modal options", () => {
  test("orders providers by group, rank, and name and nests accounts under their provider", () => {
    const accounts: readonly AuthProviderAccountStatus[] = [
      { instanceId: "one", accountCorrelationId: "opaque-one", identity: "one@example.com", displayLabel: "one@example.com", expired: false, source: "oauth" },
      { instanceId: "two", accountCorrelationId: "opaque-two", identity: "two@example.com", displayLabel: "two@example.com", expired: false, source: "oauth" },
    ]
    const options = buildProviderOptions([
      status("google_api", { statusRank: 50, displayName: "Google" }),
      status("openai_api", { statusRank: 20, displayName: "OpenAI" }),
      status("anthropic_api", { statusRank: 20, displayName: "Anthropic" }),
      status("chatgpt", { kind: "subscription", source: "oauth", loginMethod: "browser-auth", statusRank: 60, displayName: "ChatGPT", accounts }),
      status("exa", { group: "web", modelCapable: false, displayName: "Exa", statusRank: 0 }),
    ])

    expect(options.map((option) => option.id)).toEqual(["anthropic_api", "openai_api", "google_api", "chatgpt", "exa"])
    const pinned = new Map<string, number>()
    const render = (items: typeof options) => buildAuthRows(items, undefined, "New sessions", false, undefined, undefined, pinned)
    const rows = render(options)
    expect(rows.map(rowKey)).toEqual([
      "Your providers", "chatgpt", "one", "two", "Add a provider", "chatgpt", "anthropic_api", "openai_api", "google_api", "exa", "add-server",
    ])
    const disconnected = options.map(option => option.id === "chatgpt" ? { ...option, source: "unconfigured" as const, accounts: [] } : option)
    expect(render(disconnected).map(rowKey)).toEqual(rows.slice(4).map(rowKey))
    expect(rows[1]).toMatchObject({ kind: "provider-group", option: { id: "chatgpt" } })
    const order = new Map<string, number>()
    const problem = { ...options[3]!, accounts: accounts.map(account => ({ ...account, expired: account.instanceId === "two" })) }
    const list = (provider: typeof problem) => buildAuthRows([provider], undefined, "New sessions", false, undefined, undefined, order).map(rowKey)
    expect(list(problem).slice(2, 4)).toEqual(["two", "one"])
    expect(list({ ...problem, accounts: [...accounts] }).slice(2, 4)).toEqual(["two", "one"])
  })

  test("offers Add server last also when no model provider is listed", () => {
    expect(buildAuthRows([]).map(rowKey)).toEqual(["Add a provider", "add-server"])
  })

  test("joins subscription capability by provider and opaque account correlation", () => {
    const accounts: readonly AuthProviderAccountStatus[] = [
      { instanceId: "one", accountCorrelationId: subscriptionSpendAccountCorrelationId("default", "chatgpt", "one"), identity: "one@example.com", displayLabel: "one@example.com", expired: false, source: "oauth" },
    ]
    const consent = {
      kind: "available" as const,
      profileId: "default",
      usageGeneration: 4,
      authorityIncarnation: "authority",
      authorityRevision: 2,
      accounts: [{
        accountCorrelationId: subscriptionSpendAccountCorrelationId("default", "chatgpt", "one"),
        providerId: "chatgpt",
        providerDisplayName: "ChatGPT",
        providerStatus: "ok" as const,
        modes: [],
      }],
    }

    const [option] = buildProviderOptions([status("chatgpt", { kind: "subscription", accounts })], consent)
    expect(option?.capabilityAccounts).toHaveLength(1)
    expect(buildAuthRows([option!], undefined, "New sessions", false, consent)[1]).toMatchObject({ kind: "provider", capabilityAccount: consent.accounts[0] })
  })
})
