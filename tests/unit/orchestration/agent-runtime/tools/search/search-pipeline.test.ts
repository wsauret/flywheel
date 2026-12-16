import { describe, expect, it } from "bun:test";

import {
  distributeRoundRobin,
  trimToBudget,
} from "../../../../../../src/orchestration/agent-runtime/tools/search/search-pipeline.js";
import type { RankedMatch, RankTier } from "../../../../../../src/orchestration/agent-runtime/tools/search/search-ranking.js";

function ranked(path: string, line: string, tier: RankTier): RankedMatch {
  return { match: { path, lineNumber: 1, line }, isDefinition: tier === 0, tier };
}

describe("distributeRoundRobin", () => {
  it("is tier-aware: definitions globally precede usages with per-file fairness", () => {
    // File A is definition-heavy; files B and C also hold definitions plus a usage.
    const input: RankedMatch[] = [
      ranked("A.ts", "defA1", 0),
      ranked("A.ts", "defA2", 0),
      ranked("A.ts", "defA3", 0),
      ranked("B.ts", "defB1", 0),
      ranked("C.ts", "defC1", 0),
      ranked("B.ts", "useB", 1),
      ranked("C.ts", "useC", 1),
    ];
    expect(distributeRoundRobin(input, 6).map((r) => r.match.line)).toEqual([
      "defA1", "defB1", "defC1", "defA2", "defA3", "useB",
    ]);
  });
});

describe("trimToBudget", () => {
  it("always returns at least one group when the first exceeds the budget", () => {
    const first = ranked("a.ts", "y".repeat(101), 1);
    expect(trimToBudget([first, ranked("b.ts", "short", 1)], 100)).toEqual([first]);
  });
});
