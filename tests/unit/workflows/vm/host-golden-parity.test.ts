import { describe, expect, it } from "bun:test"
import { canonicalScenarios } from "./golden/_canonical-scenarios.js"
import { runCanonicalScenario } from "./golden/_golden-harness.js"

describe("workflow VM host canonical golden", () => {
  for (const scenario of canonicalScenarios) {
    it(`${scenario.area}: ${scenario.id}`, async () => {
      const observation = await runCanonicalScenario(scenario)
      const resumeRevertCounts: readonly number[] = observation.attemptDetails.map(({ resumeRevertCount }) => resumeRevertCount)
      expect({
        invocations: observation.invocations,
        status: observation.status,
        attempts: observation.attempts,
        completed: observation.completed,
        failed: observation.failed,
        ...(scenario.expected.resumeRevertCounts ? { resumeRevertCounts } : {}),
      }).toEqual(scenario.expected)
      expect(observation.committedEvents[0]).toBe(scenario.action === "poison" ? "RECOVER" : "START")
      if (!scenario.expected.resumeRevertCounts) {
        expect(resumeRevertCounts.every((count) => count === 0)).toBe(true)
      }
      if (scenario.id === "each-three-items" || scenario.id === "reassess-respecification") {
        // Both agents of a round receive the same item, including a replacement.
        const second = scenario.id === "each-three-items" ? "b" : "b-revised"
        expect(observation.invocationItems).toEqual([
          null,
          { id: "a" }, { id: "a" },
          { id: second }, { id: second },
          { id: "c" }, { id: "c" },
        ])
      }
    })
  }
})