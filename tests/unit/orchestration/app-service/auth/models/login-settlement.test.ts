import { describe, expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { Redacted } from "effect"
import { getAuthStatusWithDiagnostics, loginWithApiKey } from "../../../../../../src/orchestration/auth/auth-actions.js"
import { AuthProfileManager, type AuthProfileResolution } from "../../../../../../src/orchestration/auth/auth-profile-manager.js"
import { createLoginSettlement } from "../../../../../../src/orchestration/app-service/auth/models/login-settlement.js"
import { createProviderModelPreferenceService } from "../../../../../../src/orchestration/app-service/auth/models/provider-model-preference-service.js"
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js"
import { temporaryDirectories } from "../../../../../helpers/directories.js"
import { unusedProviderModelWrites } from "../../../../../helpers/provider-model-writes.js"

const temporaryDirectory = temporaryDirectories()
const resolveKey = async (value: string) => Redacted.make(value)

/** A runtime settlement over one real profile whose eligibility lists no account, which is what a fresh listing
 *  returns for a credential that no model inventory names. */
async function settlementFixture() {
  const home = temporaryDirectory("flywheel-test-login-settlement-")
  const profile = await new AuthProfileManager({ userDataRoot: home, projectRoot: home, env: {} }).resolve()
  mkdirSync(profile.directory, { recursive: true, mode: 0o700 })
  const models = createProviderModelPreferenceService({ ...unusedProviderModelWrites(), displayName: (id) => id, allowTrainingRoutes: () => false, persist: async () => "next", persistAllDeselected: async () => "next" })
  const calls: unknown[] = []
  const admitted: AuthProfileResolution[] = []
  const settle = createLoginSettlement({
    resolveLoginProfile: (directory) => directory === profile.directory ? profile : undefined,
    prepareEligibility: async (prepared, options) => {
      calls.push({ mode: options.mode, freshAccount: options.freshAccount })
      return models.prepare({ profileId: prepared.id, inputRevision: { auth: "a", preferences: "p" }, catalogs: new Map(), accountCatalogs: new Map(), inventoryCandidates: new Map(), releaseDates: new Map() })
    },
    moduleSelection: () => composeFirstPartyModules(),
    renewAccount: (profileId, { instanceId }) => { calls.push(`renew:${profileId}:${instanceId}`) },
    refreshUsage: async () => { calls.push("usage") },
    admitCredentials: async (settled) => { admitted.push(settled) },
  })
  return { profile, settle, calls, admitted }
}

describe("runtime login settlement", () => {
  test("keeps a web-search key and admits it without preparing a model catalog", async () => {
    const { profile, settle, calls, admitted } = await settlementFixture()

    await loginWithApiKey("exa", "exa-key", profile.directory, resolveKey, undefined, settle)

    expect(getAuthStatusWithDiagnostics(profile.directory).providers.find((status) => status.providerId === "exa")?.source).toBe("stored_key")
    expect(calls).toEqual([])
    expect(admitted).toEqual([profile])
  })

  test("rolls back a model provider key whose account has no usable catalog", async () => {
    const { profile, settle, calls, admitted } = await settlementFixture()

    await expect(loginWithApiKey("anthropic_api", "sk-ant-key", profile.directory, resolveKey, undefined, settle)).rejects.toThrow("No usable model catalog is available")

    expect(getAuthStatusWithDiagnostics(profile.directory).providers.find((status) => status.providerId === "anthropic_api")?.source).toBe("unconfigured")
    expect(calls).toEqual([{ mode: "fresh", freshAccount: { kind: "singleton", providerId: "anthropic_api" } }])
    expect(admitted).toEqual([])
  })

  // The token stays stored when the settlement fails, and the same token is refused as a duplicate, so no later login could lift the mark.
  test("renews an account whose token was replaced even when its catalog cannot be read, and no other account that logs in again", async () => {
    const { profile, settle, calls } = await settlementFixture()
    const account = { kind: "subscription", providerId: "claude_agent_sdk", instanceId: "login-a" } as const
    const prepared = { mode: "fresh", freshAccount: account }

    await expect(settle(account, profile.directory)).rejects.toThrow("No usable model catalog is available")
    expect(calls).toMatchObject([prepared])

    await expect(settle({ ...account, renewedToken: true }, profile.directory)).rejects.toThrow("No usable model catalog is available")
    expect(calls).toMatchObject([prepared, `renew:${profile.id}:login-a`, prepared])
  })
})
