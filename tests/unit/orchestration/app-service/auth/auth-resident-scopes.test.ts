import { expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { authDir } from "../../../../../src/infra/platform/files/paths.js"
import { accessProviderRegistry } from "../../../../../src/orchestration/config/models/access-provider-registry.js"
import { createResidentAuthScopes } from "../../../../../src/orchestration/app-service/auth/auth-resident-scopes.js"
import type { AuthProfileResolution } from "../../../../../src/orchestration/auth/auth-profile-manager.js"
import { createSubscriptionUsageService } from "../../../../../src/orchestration/auth/provider-observations/subscription-usage-service.js"
import { createSubscriptionUsageServicePool } from "../../../../../src/orchestration/auth/provider-observations/subscription-usage-service-pool.js"
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const temporaryDirectory = temporaryDirectories()

function residentScopes(currentProfile: (userDataRoot: string) => AuthProfileResolution) {
  const userDataRoot = temporaryDirectory("flywheel-resident-scopes-")
  const registry = accessProviderRegistry(composeFirstPartyModules([]))
  const pool = createSubscriptionUsageServicePool({
    create: (profile, thresholds) => createSubscriptionUsageService({ profile: () => profile, thresholds: () => thresholds, registry: () => registry }),
  })
  const resident = createResidentAuthScopes({
    manager: { read: async () => null },
    runs: { read: async () => ({ authProfileId: "shared" }) },
    workflows: { list: async () => [], resident: async () => undefined },
    userDataRoot,
    currentProfile: () => currentProfile(userDataRoot),
    resolveProfile: async () => currentProfile(userDataRoot),
    disposed: () => false,
    pool,
  })
  return { pool, resident }
}

const profiles = (userDataRoot: string, ids: readonly string[]): AuthProfileResolution => ({
  id: "personal", persistedId: "personal", displayName: "personal", source: "sticky", directory: authDir(userDataRoot, "personal"),
  availableProfiles: ids.map((id) => ({ id, displayName: id })), retirements: {}, projectBinding: undefined,
})

test("an active workflow member whose run names a profile this account lacks holds no resident scope", async () => {
  let available = ["personal", "shared"]
  const { pool, resident } = residentScopes((userDataRoot) => profiles(userDataRoot, available))
  const member = { kind: "workflow-agent", workflowMembership: { workflowId: "wf-shared" }, lifecycleState: "active" } as const
  const leasedProfiles = () => [...resident.leases].map(([key, { lease }]) => ({ key, profileId: lease.profile.id }))
  try {
    await resident.reconcile({ kind: "session", sessionId: "member" }, member)
    expect(leasedProfiles()).toEqual([{ key: "session:member", profileId: "shared" }])

    available = ["personal"]
    await resident.reconcile({ kind: "session", sessionId: "member" }, member)
    expect(leasedProfiles()).toEqual([])
  } finally {
    pool.closeAdmission()
    await pool.settled()
  }
})

test("closing a profile waits for a scoped operation, whose usage authority stays open until it ends", async () => {
  const { pool, resident } = residentScopes((userDataRoot) => profiles(userDataRoot, ["personal"]))
  await resident.reconcile({ kind: "defaults" })
  const operation = await resident.subscriptionUsage.acquireScope({ kind: "defaults" })
  try {
    mkdirSync(operation.profile.directory, { recursive: true })
    const { authority } = operation.service
    await authority.call("metadata")

    let removed = false
    const removal = pool.closeProfile("personal").then((finish) => { removed = true; return finish })
    await Bun.sleep(0)
    expect(removed).toBe(false)
    expect(await authority.call("metadata")).toMatchObject({ profileId: "personal" })

    await operation.release()
    const finish = await removal
    finish()
    expect(await authority.call("metadata").then(() => "no refusal", (error: Error) => error.message)).toContain("closed")
  } finally {
    await operation.release()
    pool.closeAdmission()
    await pool.settled()
  }
})
