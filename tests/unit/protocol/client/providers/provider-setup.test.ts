import { describe, expect, it, jest } from "bun:test"
import type { AuthProviderStatus } from "../../../../../src/protocol/auth/auth-status-protocol-types.js"
import { providerSetup, settledProviderSetup, type ProviderSetup } from "../../../../../src/protocol/client/providers/provider-setup.js"
import { runtimeCallPolicies } from "../../../../../src/protocol/rpc/runtime-client-deadlines.js"

function view(...providers: ReadonlyArray<Pick<AuthProviderStatus, "group" | "source"> & { readonly expired?: boolean }>) {
  return { providers: providers.map((provider) => ({ expired: false, ...provider })) }
}

describe("providerSetup", () => {
  it("counts a model provider whose credential can serve as usable", () => {
    expect(providerSetup(view({ group: "model", source: "unconfigured" }, { group: "model", source: "oauth" }))).toBe("usable")
    expect(providerSetup(view({ group: "model", source: "stored_key" }))).toBe("usable")
    // A local provider takes no credential, so it alone makes a send possible (PI-MODEL-097).
    expect(providerSetup(view({ group: "model", source: "keyless" }))).toBe("usable")
  })

  it("counts an expired or rejected credential as none, since both need the person in /auth", () => {
    expect(providerSetup(view({ group: "model", source: "oauth", expired: true }))).toBe("none")
    expect(providerSetup(view({ group: "model", source: "invalid" }))).toBe("none")
    const catalog = { kind: "unavailable", reason: "authentication-invalid" } as const
    const key = { group: "model", source: "stored_key", expired: false, catalog } as const
    expect(providerSetup({ providers: [key] })).toBe("none")
    const account = { source: "oauth", expired: false } as const
    const renewable = { ...account, expired: true, renewable: true } as const
    const lapsed = { group: "model", ...account, expired: true } as const
    expect(providerSetup({ providers: [{ ...lapsed, accounts: [{ ...renewable, catalog }] }] })).toBe("none")
    expect(providerSetup({ providers: [{ ...lapsed, accounts: [{ ...renewable, catalog }, renewable] }] })).toBe("usable")
    const subscription = { group: "model", ...account, accounts: [{ ...account, catalog }] } as const
    expect(providerSetup({ providers: [subscription] })).toBe("none")
    expect(providerSetup({ providers: [{ ...subscription, accounts: [...subscription.accounts, account] }] })).toBe("usable")
  })

  it("ignores web providers and providers with no usable configuration", () => {
    expect(providerSetup(view({ group: "web", source: "stored_key" }, { group: "model", source: "misconfigured" }, { group: "model", source: "unconfigured" }))).toBe("none")
  })
})

describe("settledProviderSetup", () => {
  it("aborts the wait at the auth snapshot deadline and still reports loading", async () => {
    jest.useFakeTimers()
    try {
      let stopped = false
      const waiting = settledProviderSetup(() => providerSetup(undefined), (signal) => {
        signal.addEventListener("abort", () => { stopped = true })
        return new Promise(() => {})
      })
      jest.advanceTimersByTime(runtimeCallPolicies.authStatusSnapshot.deadlineMs - 1)
      expect(jest.getTimerCount()).toBe(1)
      expect(stopped).toBe(false)
      jest.advanceTimersByTime(1)
      expect(await waiting).toBe("loading")
      expect(stopped).toBe(true)
    } finally {
      jest.useRealTimers()
    }
  })

  it("answers a known setup without waiting", async () => {
    let asked = false
    const settled = await settledProviderSetup(() => "none", () => { asked = true; return new Promise(() => {}) })
    expect(settled).toBe("none")
    expect(asked).toBe(false)
  })

  it("answers the setup the auth view brings once it arrives", async () => {
    let setup: ProviderSetup = "loading"
    const arrival = Promise.withResolvers<void>()
    const settling = settledProviderSetup(() => setup, () => arrival.promise)
    setup = "usable"
    arrival.resolve()
    expect(await settling).toBe("usable")
  })
})
