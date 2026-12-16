import { describe, expect, test } from "bun:test"

import { createProjectNotificationSink } from "../../../../../src/orchestration/modules/project-notifications/sink.js"

const occurrence = (sourceId: string) => ({ sourceId, title: sourceId, message: sourceId, severity: "warning" as const, action: { kind: "open-settings" as const } })

const refuseProfile = (): never => { throw new Error("this input names no profile") }

describe("project notification sink", () => {
  test("drains admitted inputs in order after a failed raise and rejects later inputs", async () => {
    const operations: string[] = []
    const activeSources = new Set(["profile-source", "later"])
    const raiseBlocked = Promise.withResolvers<void>()
    const sink = createProjectNotificationSink({
      profileJournal: refuseProfile,
      retireProjectCopies: async () => {},
      journal: {
        raise: async (input) => {
          operations.push(`raise:${input.sourceId}`)
          await raiseBlocked.promise
          throw new Error("contained raise failure")
        },
        resolve: async (sourceId) => { operations.push(`resolve:${sourceId}`) },
        activeSourceIds: async () => new Set(activeSources),
      },
    })

    const first = sink.apply({ type: "raise", occurrence: occurrence("first") })
    const resolved = sink.apply({ type: "resolve", sourceId: "profile-source" })
    const later = sink.apply({ type: "resolve", sourceId: "later" })
    await Promise.resolve()
    expect(operations).toEqual(["raise:first"])

    sink.closeAdmission()
    await expect(sink.apply({ type: "resolve", sourceId: "late" })).rejects.toThrow("notification admission is closed")
    raiseBlocked.resolve()
    await Promise.all([expect(first).rejects.toThrow("contained raise failure"), resolved, later, sink.settled()])
    expect(operations).toEqual(["raise:first", "resolve:profile-source", "resolve:later"])
  })

  test("reconciliation preserves excluded sources, raises desired ones and makes repeat resolution a no-op", async () => {
    const operations: string[] = []
    const activeSources = new Set([
      "runtime:auth-attention:profile-b:provider",
      "runtime:auth-attention:profile-b:file",
      "runtime:auth-attention:profile-b-extra:provider",
      "runtime:auth-status-warning:profile-b",
    ])
    const sink = createProjectNotificationSink({
      profileJournal: refuseProfile,
      retireProjectCopies: async () => {},
      journal: {
        raise: async (input) => {
          operations.push(`raise:${input.sourceId}`)
          activeSources.add(input.sourceId)
          return { id: "raised", ...input, createdAt: 1, expiresAt: 2 }
        },
        resolve: async (sourceId) => {
          operations.push(`resolve:${sourceId}`)
          activeSources.delete(sourceId)
        },
        activeSourceIds: async () => new Set(activeSources),
      },
    })

    await sink.apply({ type: "reconcile", prefix: "runtime:auth-attention:profile-b:", desired: [occurrence("runtime:auth-attention:profile-b:provider"), occurrence("runtime:auth-attention:profile-b:new")] })
    expect(operations).toEqual(["resolve:runtime:auth-attention:profile-b:file", "raise:runtime:auth-attention:profile-b:provider", "raise:runtime:auth-attention:profile-b:new"])

    operations.length = 0
    await sink.apply({ type: "reconcile", prefix: "runtime:auth-attention:", desired: [], keep: ["runtime:auth-attention:profile-b-extra:"] })
    expect(operations).toEqual(["resolve:runtime:auth-attention:profile-b:provider", "resolve:runtime:auth-attention:profile-b:new"])
    await sink.apply({ type: "resolve", sourceId: "runtime:auth-attention:profile-b:new" })
    expect(operations).toHaveLength(2)
    expect(activeSources).toEqual(new Set(["runtime:auth-attention:profile-b-extra:provider", "runtime:auth-status-warning:profile-b"]))
  })
})
