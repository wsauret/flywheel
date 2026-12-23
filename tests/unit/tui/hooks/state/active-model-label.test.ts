import { describe, expect, it } from "bun:test"
import { sessionModelLabel } from "../../../../../src/tui/hooks/state/active-model-label.js"
import type { RoleAssignmentView, RuntimeRoleAssignmentEntry } from "../../../../../src/protocol/auth/role-protocol-types.js"

function reading(model: string, effort: string, speed: Pick<RuntimeRoleAssignmentEntry, "speed" | "runsFast"> = {}): RoleAssignmentView {
  return { assignments: { chat: { model: "not-serving", effort: "low" } }, serving: { slot: { kind: "role", roleId: "chat" }, selection: { model, effort, ...speed } } }
}

describe("sessionModelLabel", () => {
  it("shows the resolved default for absent and tier-only roles", () => {
    expect(sessionModelLabel(undefined, { kind: "model", model: "gpt-5.5", effort: "high" })).toBe("gpt-5.5 high")
    expect(sessionModelLabel(reading("powerful", "medium"), { kind: "model", model: "qwen3.8-max", effort: "medium" })).toBe("qwen3.8-max medium")
  })

  it("omits unresolved assignments while the default is pending", () => {
    expect(sessionModelLabel(undefined, { kind: "pending" })).toBeUndefined()
    expect(sessionModelLabel(reading("powerful", "medium"), { kind: "pending" })).toBeUndefined()
  })

  it("marks concrete assignments that diverge from the default", () => {
    const globalDefault = { kind: "model", model: "gpt-5.5", effort: "medium" } as const
    expect(sessionModelLabel(reading("gpt-5-mini", "medium"), globalDefault)).toBe("gpt-5-mini medium*")
    expect(sessionModelLabel(reading("gpt-5.5", "high"), globalDefault)).toBe("gpt-5.5 high*")
  })

  it("says fast only while the serving route runs fast, and marks a speed that differs from the default", () => {
    const standard = { kind: "model", model: "gpt-5.5", effort: "medium" } as const
    const fast = { ...standard, speed: "fast", runsFast: true } as const
    expect(sessionModelLabel(undefined, fast)).toBe("gpt-5.5 medium fast")
    expect(sessionModelLabel(reading("gpt-5.5", "medium", { speed: "fast", runsFast: true }), fast)).toBe("gpt-5.5 medium fast")
    expect(sessionModelLabel(reading("gpt-5.5", "medium", { speed: "fast", runsFast: true }), standard)).toBe("gpt-5.5 medium fast*")
    expect(sessionModelLabel(reading("gpt-5.5", "medium"), fast)).toBe("gpt-5.5 medium*")
    // The choice is saved, but the serving route answers at standard speed.
    expect(sessionModelLabel(reading("gpt-5.5", "medium", { speed: "fast" }), standard)).toBe("gpt-5.5 medium*")
  })

  it("shows absent configuration without discarding a concrete session assignment", () => {
    expect(sessionModelLabel(undefined, { kind: "none" })).toBe("not configured")
    expect(sessionModelLabel(reading("claude-sonnet-4-5", "high"), { kind: "none" })).toBe("claude-sonnet-4-5 high")
  })

})
