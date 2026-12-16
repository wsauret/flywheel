import { describe, expect, test } from "bun:test"
import { applySessionNoticeOperation, type SessionNotice } from "../../../../../src/infra/substrate/events/session-notice.js"

function notice(id: string, scope: string): SessionNotice {
  return {
    id,
    scope,
    presentation: "provider.quota_rollover",
    severity: "warning",
    title: "Quota exhausted",
    message: "Sending this request elsewhere.",
    startedAt: 1_000,
    updatedAt: 1_000,
  }
}

describe("applySessionNoticeOperation", () => {
  test("resolving an id leaves its peers and repeating it preserves the array", () => {
    const peer = notice("a2", "scope-a")
    const resolved = applySessionNoticeOperation([notice("a", "scope-a"), peer], { type: "resolve", id: "a" })
    expect(resolved).toEqual([peer])
    expect(applySessionNoticeOperation(resolved, { type: "resolve", id: "a" })).toBe(resolved)
  })

  test("resolving a scope drops all its notices and repeating it preserves the array", () => {
    const other = notice("b", "scope-b")
    const current = [notice("a", "scope-a"), notice("a2", "scope-a"), other]
    const resolved = applySessionNoticeOperation(current, { type: "resolve-scope", scope: "scope-a" })
    expect(resolved).toEqual([other])
    expect(applySessionNoticeOperation(resolved, { type: "resolve-scope", scope: "scope-a" })).toBe(resolved)
  })

})
