import { describe, expect, it, spyOn } from "bun:test"

import type { StoredFact } from "../../../../../src/infra/substrate/store/event-store-types"
import { applyProjectNotificationFact, emptyProjectNotificationFold, projectProjectNotifications } from "../../../../../src/orchestration/modules/project-notifications/projection"

function fact(type: "project.notification.raised" | "project.notification.resolved" | "project.notification.dismissed", seq: number, sourceId: string, overrides: { [key: string]: unknown } = {}): StoredFact {
  const payload = type === "project.notification.raised"
    ? { sourceId, title: sourceId, message: `message ${sourceId}`, severity: "warning", action: { kind: "open-settings" }, createdAt: seq * 1_000, expiresAt: seq * 1_000 + 48 * 60 * 60 * 1_000, ...overrides }
    : { sourceId, episodeId: overrides.episodeId ?? "fact-0", ...overrides }
  return { id: `fact-${seq}`, position: seq + 1, seq, aggregateId: "project:notifications", type, version: 1, timestamp: seq * 1_000, actor: "system", sessionId: "session-1", payload }
}

const project = (facts: readonly StoredFact[], now: number) => projectProjectNotifications(facts, now, "project:notifications")

describe("project notification projection", () => {
  it("decodes recorded episodes with an action unchanged and permits actionless notices", () => {
    for (const action of [{ kind: "open-settings" } as const, undefined]) {
      const recorded = fact("project.notification.raised", 0, "episode")
      const payload = { sourceId: "episode", title: "episode", message: "message episode", severity: "warning", ...(action ? { action } : {}), createdAt: 0, expiresAt: 48 * 60 * 60 * 1_000 } as const
      expect(project([{ ...recorded, payload }], 0).visible).toEqual([{ id: "fact-0", ...payload }])
    }
  })

  it("expires active and resolved episodes at exactly 48 hours without losing their history", () => {
    const facts = [
      fact("project.notification.raised", 0, "resolved"),
      fact("project.notification.resolved", 1, "resolved"),
      fact("project.notification.raised", 2, "active"),
    ]
    const expiry = 48 * 60 * 60 * 1_000
    expect(project(facts, expiry - 1).visible).toMatchObject([{ id: "fact-2" }, { id: "fact-0", resolvedAt: 1_000 }])
    expect(project(facts, expiry).visible.map((episode) => episode.id)).toEqual(["fact-2"])
    expect(project(facts, expiry + 1_999).visible).toHaveLength(1)
    const expired = project(facts, expiry + 2_000)
    expect(expired.visible).toEqual([])
    expect(expired.episodes.map((episode) => episode.id)).toEqual(["fact-2", "fact-0"])
  })

  it("dismisses the new occurrence without hiding the earlier resolved episode", () => {
    const projected = project([
      fact("project.notification.raised", 0, "provider-auth:openai"),
      fact("project.notification.resolved", 1, "provider-auth:openai", { episodeId: "fact-0" }),
      fact("project.notification.raised", 2, "provider-auth:openai"),
      fact("project.notification.dismissed", 3, "provider-auth:openai", { episodeId: "fact-2" }),
    ], 3_000)

    expect(projected.episodes.map((episode) => episode.id)).toEqual(["fact-2", "fact-0"])
    expect(projected.episodes[0]).toMatchObject({ sourceId: "provider-auth:openai", dismissedAt: 3_000 })
    expect(projected.episodes[1]).toMatchObject({ sourceId: "provider-auth:openai", resolvedAt: 1_000 })
    expect(projected.visible.map((episode) => episode.id)).toEqual(["fact-0"])
  })

  it("strictly rejects malformed, excess, unknown, duplicate, wrong-aggregate, and wrong-target facts", () => {
    expect(() => project([fact("project.notification.raised", 0, "episode", { expiresAt: 1 })], 0)).toThrow("48 hours")
    expect(() => project([{ ...fact("project.notification.raised", 0, "episode"), aggregateId: "wrong" }], 0)).toThrow("project:notifications")
    expect(() => project([fact("project.notification.resolved", 0, "missing")], 0)).toThrow("unknown project notification")
    expect(() => project([fact("project.notification.raised", 0, "episode"), fact("project.notification.raised", 1, "episode")], 0)).toThrow("Duplicate project notification source")
    expect(() => project([fact("project.notification.raised", 0, "episode", { command: "rm -rf /" })], 0)).toThrow()
    expect(() => project([fact("project.notification.raised", 0, "episode", { severity: "info" })], 0)).toThrow()
    expect(() => project([{ ...fact("project.notification.raised", 0, "episode"), type: "project.notification.executed" }], 0)).toThrow()
    expect(() => project([
      fact("project.notification.raised", 0, "episode"),
      fact("project.notification.resolved", 1, "episode", { episodeId: "fact-other" }),
    ], 0)).toThrow("wrong episode")
  })

  // A profile's journal folds the facts of every project of the profile, so
  // one fact touches only its own entries, however long the history is.
  it("folds one fact with the same work after a short or a long history", () => {
    const writesForNextFact = (history: number): number => {
      const fold = emptyProjectNotificationFold("project:notifications")
      for (let index = 0; index < history; index += 1) {
        applyProjectNotificationFact(fold, fact("project.notification.raised", index * 2, `source-${index}`))
        applyProjectNotificationFact(fold, fact("project.notification.resolved", index * 2 + 1, `source-${index}`, { episodeId: `fact-${index * 2}` }))
      }
      const set = spyOn(Map.prototype, "set")
      try {
        applyProjectNotificationFact(fold, fact("project.notification.raised", history * 2, "next"))
        return set.mock.calls.length
      } finally {
        set.mockRestore()
      }
    }
    expect(writesForNextFact(200)).toBe(writesForNextFact(2))
  })
})
