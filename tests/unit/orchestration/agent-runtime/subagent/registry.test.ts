import { describe, expect, it } from "bun:test";

import { renderSubagentRoster } from "../../../../../src/orchestration/modules/subagents/execution/prompts.js";
import { buildRegistry } from "./_fixtures.js";

describe("subagent tool — registry", () => {
  describe("renderSubagentRoster", () => {
    it("tells an agent with no dispatchable type to do the work directly", () => {
      expect(renderSubagentRoster(new Map(), () => true, false)).toBe("# Subagents\n\nNo agent type is available for you to dispatch here, so do the work directly.");
    });

    it("adds Advisor routing policy only when Advisor is scoped", () => {
      const advisor = {
        kind: "persona" as const,
        name: "advisor",
        description: "Independent senior engineering advice.",
        role: "advisor",
        tools: ["read", "search", "list"],
        maxTurns: 20,
        systemPrompt: "Give private read-only advice.",
      };
      const withAdvisor = renderSubagentRoster(new Map([["advisor", advisor]]), () => true, false);
      const withoutAdvisor = renderSubagentRoster(buildRegistry(), () => true, false);

      for (const text of [
        "two materially different approaches",
        "consequential decision depends on an uncertain assumption",
        "focused attempt failed",
        "expensive, risky, or difficult-to-reverse action",
        "factual lookup, keyword search, or repository discovery",
        "obvious or reversible local choice",
        "implementation",
        "review of a finished diff or plan",
        "user-selected pre-approval design review",
        "exact decision",
        "relevant context and project authority",
        "plausible alternatives",
        "evidence for and against each",
        "prior attempts and what they ruled out",
        "uncertainty",
        "fork: true only when accumulated conversation context",
        "Its guidance is private",
        "you own the decision",
        "If it fails or is unavailable",
      ]) expect(withAdvisor).toContain(text);
      expect(withoutAdvisor).not.toContain("two materially different approaches");
    });
  });

});
