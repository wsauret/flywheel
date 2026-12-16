import { describe, expect, it } from "bun:test";
import type { TestOutcome } from "../../../src/orchestration/modules/development/benchmark/implement-task/junit-report.js";
import { baselineInSlotA, DEFAULT_RULE, decide, pairOutcome, sideOf } from "../../../bench/chat-ab/verdict.js";

function acceptance(fix: TestOutcome, guard: TestOutcome = "pass") {
  return { failToPass: { fix }, passToPass: { guard } };
}

const preserved = [{ caseId: "task/r0", baseline: acceptance("pass"), candidate: acceptance("pass") }];

describe("chat A/B verdict", () => {
  it("swaps the slots and requires both orders to prefer the same side", () => {
    const first = baselineInSlotA("task", 0, 0);
    const second = baselineInSlotA("task", 0, 1);
    expect(first).not.toBe(second);
    expect(baselineInSlotA("task", 1, 0)).toBe(second);
    expect(baselineInSlotA("other", 0, 0)).toBe(second);
    expect(pairOutcome([sideOf("A", first), sideOf("B", second)])).toBe("baseline");
    expect(pairOutcome([sideOf("B", first), sideOf("A", second)])).toBe("candidate");
    expect(pairOutcome([sideOf("A", first), sideOf("A", second)])).toBe("tie");
    const tied = sideOf("tie", second);
    expect(tied).toBe("tie");
    expect(pairOutcome(["baseline", tied])).toBe("tie");
  });

  it("adopts only at the win ratio and under the cost limit", () => {
    expect(decide({ candidate: 8, baseline: 4 }, 0.3, DEFAULT_RULE, preserved).adopt).toBe(true);
    expect(decide({ candidate: 7, baseline: 4 }, 0.1, DEFAULT_RULE, preserved).adopt).toBe(false);
    expect(decide({ candidate: 8, baseline: 4 }, 0.31, DEFAULT_RULE, preserved).reasons).toEqual(["mean cost per cell rose 31%, above the 30% limit"]);
    // The 2026-10-05 second-review-seat run: 5 wins against 9 at 20% more cost.
    expect(decide({ candidate: 5, baseline: 9 }, 0.2, DEFAULT_RULE, preserved)).toEqual({ adopt: false, reasons: ["the candidate won 5 pairs and needed 18 (2x the baseline's 9)"] });
  });

  it("refuses a rule that cannot be compared", () => {
    expect(() => decide({ candidate: 1, baseline: 0 }, 0, { minWinRatio: Number("2x"), maxCostIncrease: 0.3 }, preserved)).toThrow("Invalid decision rule");
  });

  it("never adopts a candidate that won no pair", () => {
    expect(decide({ candidate: 0, baseline: 0 }, 0, DEFAULT_RULE, preserved).adopt).toBe(false);
  });

  it("rejects a judge-preferred candidate that breaks a frozen guard", () => {
    const comparisons = [{ caseId: "task/r0", baseline: acceptance("pass"), candidate: acceptance("pass", "fail") }];
    expect(decide({ candidate: 8, baseline: 0 }, 0, DEFAULT_RULE, comparisons)).toEqual({
      adopt: false,
      reasons: ["task/r0: candidate broke frozen guards: guard"],
    });
  });

  it("rejects a lost fix even when another case improves", () => {
    const comparisons = [
      { caseId: "task/r0", baseline: acceptance("pass"), candidate: acceptance("fail") },
      { caseId: "task/r1", baseline: acceptance("fail"), candidate: acceptance("pass") },
    ];
    expect(decide({ candidate: 8, baseline: 0 }, 0, DEFAULT_RULE, comparisons)).toEqual({
      adopt: false,
      reasons: ["task/r0: candidate regressed passing fixes: fix"],
    });
  });

  it("allows improved or unchanged incomplete fixes when no guard breaks", () => {
    const comparisons = [
      { caseId: "task/r0", baseline: acceptance("fail"), candidate: acceptance("pass") },
      { caseId: "task/r1", baseline: acceptance("fail"), candidate: acceptance("fail") },
    ];
    expect(decide({ candidate: 1, baseline: 0 }, 0, DEFAULT_RULE, comparisons).adopt).toBe(true);
  });
});
