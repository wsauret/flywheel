import assert from "node:assert/strict"
import { describe, test } from "node:test"

import type { ModelAssignmentRow } from "../../../../../src/protocol/auth/model-assignment-protocol-types.js"
import { roleGroups } from "./model-roles.js"

/** The role browser's rows, held to the runtime's order and to the one glyph
 *  rule the product states: the inheritance mark appears only when both the
 *  model and the effort match the inherited pair (PI-MODEL-008). */

const assignment = (roleId: string, model: string, matchesInheritedPair = false, speed: Pick<ModelAssignmentRow, "speed" | "runsFast"> = {}): ModelAssignmentRow =>
  ({ ...speed, slot: { kind: "role", roleId }, label: roleId, model, effort: "medium", modelSource: "explicit", matchesInheritedPair, configured: { kind: "absent" } })

describe("roleGroups", () => {
  test("groups roles in runtime order and distinguishes inherited, explicit and unassigned seats", () => {
    const roles = [
      { id: "chat", label: "Main agent", description: "Answers you", group: "core" },
      { id: "workflow-agent", label: "Workflow", description: "Runs workflows", group: "agents" },
      { id: "reviewer", label: "Reviewer", description: "Reviews work", group: "agents" },
      { id: "learner", label: "Learner", description: "Background", group: "background" },
      { id: "custom", label: "Custom", description: "Unknown group", group: "misc" },
    ]
    const groups = roleGroups(roles, [assignment("chat", "gpt-5", true), assignment("reviewer", "gpt-5")])
    assert.deepEqual(groups.map((group) => [group.title, group.rows.map((row) => row.value)]), [
      ["Core", ["gpt-5 · medium ↳"]],
      ["Agents", ["not assigned", "gpt-5 · medium"]],
      ["Background", ["not assigned"]],
      ["misc", ["not assigned"]],
    ])
    // Only a seat that runs fast now says so: a saved Fast that its route does not offer stays unsaid.
    const speeds = roleGroups(roles.slice(0, 2), [assignment("chat", "gpt-5", true, { speed: "fast", runsFast: true }), assignment("workflow-agent", "gpt-5", false, { speed: "fast" })])
    assert.deepEqual(speeds.flatMap((group) => group.rows.map((row) => row.value)), ["gpt-5 · medium fast ↳", "gpt-5 · medium"])
    const { effort: _none, ...effortless } = assignment("chat", "plain", true)
    assert.equal(roleGroups(roles, [effortless])[0]?.rows[0]?.value, "plain ↳")
    assert.equal(groups[0]?.rows[0]?.detail, "Answers you")
    assert.deepEqual(groups.filter(({ title }) => title === "Agents").map(({ rows }) => rows.map(({ label }) => label)), [
      ["Workflow", "Reviewer"],
    ])
  })
})

