import { describe, expect, it } from "bun:test";
import { resolveSubagentRole } from "../../../../src/orchestration/config/models/role-selection.js";
import { validateRoleIds } from "../../../../src/orchestration/config/roles.js"

it("reports only unknown roles among persona roles and brief seats", () => {
  expect(validateRoleIds(["reviewer", "implementer", "brief.implement.persona.reviewer", "bogus-nonexistent-role"]))
    .toEqual(["bogus-nonexistent-role"]);
});

describe("resolveSubagentRole", () => {
  it("ignores runtime and binding aliases", () => {
    const roles = new Map([
      ["reviewer", { roleId: "reviewer", model: "claude-haiku-4-5", effort: "low" }],
      ["brief.plan-review.persona.reviewer", { roleId: "brief.plan-review.persona.reviewer", model: "claude-sonnet-4-6", effort: "medium" }],
      ["brief.rt-plan-review.persona.reviewer", { roleId: "brief.rt-plan-review.persona.reviewer", model: "claude-opus-4-6", effort: "high" }],
    ]);
    const result = resolveSubagentRole("reviewer", { briefId: "fly.plan-review" }, roles);
    expect(result?.model).toBe("claude-haiku-4-5");
  });

  it("returns undefined when no role exists at any level", () => {
    const roles = new Map();
    const result = resolveSubagentRole("reviewer", { briefId: "fly.plan-review" }, roles);
    expect(result).toBeUndefined();
  });

});

