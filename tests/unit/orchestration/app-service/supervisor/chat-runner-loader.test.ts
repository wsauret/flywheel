import { describe, expect, it } from "bun:test"
import { createChatRunnerLoader } from "../../../../../src/orchestration/app-service/supervisor/chat-runner-loader.js"
import { createSessionAuthAdmission } from "../../../../../src/orchestration/auth/session-auth-profile.js"
import { testSessionAuthAdmission } from "../../../../fixtures/runtime-supervisor-fixtures.js"

async function profileAdmission(failFirst = false) {
  const { workflowDeps } = await testSessionAuthAdmission().admitDefaults()
  const prepared: string[] = []
  const admission = createSessionAuthAdmission({
    materialize: async () => { throw new Error("unexpected retirement") },
    manager: { read: async () => ({ kind: "chat" as const, authProfileId: "personal" }), captureAuthProfileIfAbsent: async () => false },
    authProfiles: { inspect: () => ({
      id: "personal", persistedId: "personal", displayName: "Personal", source: "sticky", directory: "/scratch/unused-personal-profile",
      availableProfiles: [{ id: "personal", displayName: "Personal" }], projectBinding: undefined, retirements: {},
    }) },
    prepare: async (profileId) => {
      prepared.push(profileId)
      if (failFirst && prepared.length === 1) throw new Error("profile preparation failed")
      return workflowDeps
    },
  })
  return { admission, prepared, workflowDeps }
}

describe("createChatRunnerLoader", () => {
  it("warms the effective profile through admission and reuses its preparation on first send", async () => {
    const { admission, prepared, workflowDeps } = await profileAdmission()
    const loader = createChatRunnerLoader({ authAdmission: admission })
    try {
      await loader.warm()
      expect(prepared).toEqual(["personal"])
      expect((await admission.admit("session-1")).workflowDeps).toBe(workflowDeps)
      expect(prepared).toEqual(["personal"])
    } finally { await admission.dispose() }
  })

  it("contains warm preparation failure and lets first-send admission retry", async () => {
    const { admission, prepared } = await profileAdmission(true)
    const loader = createChatRunnerLoader({ authAdmission: admission })
    try {
      await expect(loader.warm()).resolves.toBeUndefined()
      expect(prepared).toEqual(["personal"])
      expect((await admission.admit("session-1")).profile.effectiveId).toBe("personal")
      expect(prepared).toEqual(["personal", "personal"])
    } finally { await admission.dispose() }
  })

  it("warm skips the injected seam and never creates a runner", async () => {
    let createCalls = 0
    let preparations = 0
    const loader = createChatRunnerLoader({
      authAdmission: { admitDefaults: async () => { preparations += 1; throw new Error("Unexpected profile preparation") } },
      createRunner: async () => {
        createCalls += 1
        throw new Error("Unexpected runner creation")
      },
    })

    await expect(loader.warm()).resolves.toBeUndefined()
    expect(preparations).toBe(0)
    expect(createCalls).toBe(0)
  })
})
