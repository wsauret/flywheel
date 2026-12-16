import { describe, it, expect, beforeEach } from "bun:test";
import { StructuredOutputBuilder } from "../../../../../../src/infra/substrate/output/projector/structured-output-builder";
import type { AnyBlock, AgentGroupBlock } from "../../../../../../src/infra/substrate/events/output-blocks";
import { OutputProjector } from "../../../../../../src/infra/substrate/output/projector/output-projector";
import { projectFrontendOutputBlock } from "../../../../../../src/orchestration/app-service/projections/output/frontend-output-blocks";

function agentGroup(block: AnyBlock | undefined): AgentGroupBlock {
  if (block === undefined) throw new Error("Expected agentGroup block, got none");
  if (block.kind !== "agentGroup") throw new Error(`Expected agentGroup block, got ${block.kind}`);
  return block;
}

describe("StructuredOutputBuilder — agent lifecycle", () => {
  let builder: StructuredOutputBuilder;

  beforeEach(() => {
    builder = new StructuredOutputBuilder();
  });

  describe("agent lifecycle", () => {
    it("completeAgent marks a budget-capped run partial", () => {
      builder.startAgent("agent-1", { containerKind: "subagent", label: "Explore", description: "Searching", agentType: "explorer" }, 1, "tu-agent-1");
      expect(builder.getBlocks()).toMatchObject([{
        kind: "agentGroup", id: "agent-1", label: "Explore", description: "Searching", agentType: "explorer", status: "pending", children: [],
      }]);
      builder.completeAgent("agent-1", 1500, { partial: true, totalTokens: 10 });
      const agent = agentGroup(builder.getBlocks()[0]);
      expect(agent.status).toBe("partial");
      expect(agent.totalTokens).toBe(10);
    });

    it("errorAgent sets status to error with message", () => {
      const now = Date.now();
      builder.startAgent("agent-1", { containerKind: "subagent", label: "Explore", description: "Searching" }, now, "tu-agent-1");
      builder.errorAgent("agent-1", "Timeout exceeded");

      const agent = agentGroup(builder.getBlocks()[0]);
      expect(agent.status).toBe("error");
      if (agent.status !== "error") return;
      expect(agent.failure.message).toBe("Timeout exceeded");
    });

  });

  describe("closePendingAgentBlocks", () => {
    it("completes only pending agents and keeps the original duration for settled ones", () => {
      const identity = { containerKind: "subagent", label: "Explore", description: "Searching" } as const;
      builder.startAgent("a1", identity, 100, "tu-a1");
      builder.startAgent("a2", identity, 100, "tu-a2");
      builder.completeAgent("unknown", 200);
      builder.completeAgent("a2", 1000);
      builder.closePendingAgentBlocks(5100);
      expect(builder.getBlocks()).toMatchObject([
        { status: "completed", duration: 5000 },
        { status: "completed", duration: 1000 },
      ]);
    });

  });

  describe("interruptOpenAgentBlocks (session teardown)", () => {
    it("keeps dispatched agents active across turn boundaries until teardown", () => {
      builder.startAgent("a1", { containerKind: "subagent", label: "Explore", description: "First" }, 100, "tu-a1");
      builder.dispatchAgent("a1");
      builder.closePendingAgentBlocks(1000);
      expect(agentGroup(builder.getBlocks()[0]).status).toBe("active");
      builder.interruptPendingAgentBlocks(2000);
      expect(agentGroup(builder.getBlocks()[0]).status).toBe("active");
      builder.interruptOpenAgentBlocks(5100);

      const agent = agentGroup(builder.getBlocks()[0]);
      expect(agent.status).toBe("interrupted");
      expect(agent.duration).toBe(5000);
    });

    it("interrupting drops the initializing placeholder instead of relabeling it", () => {
      const now = Date.now();
      builder.startAgent("a1", { containerKind: "subagent", label: "General", description: "Initializing…" }, now, "tu-a1");
      builder.dispatchAgent("a1");
      builder.interruptAgent("a1", 5000);

      const agent = agentGroup(builder.getBlocks()[0]);
      expect(agent.status).toBe("interrupted");
      expect(agent.description).toBe("");
    });
  });

  describe("agent reactivation", () => {
    it("a resumed paused agent is active again with its goal, claims no time it cannot know, and completes once", () => {
      const now = Date.now();
      builder.startAgent("a1", { containerKind: "subagent", label: "Explore", description: "Searching" }, now, "tu-a1");
      builder.dispatchAgent("a1");
      builder.pauseAgent("a1", "person");
      // The wall time since launch is not the child's active time: only the child's own clock states it.
      expect(builder.getBlocks()[0]).toMatchObject({ kind: "agentGroup", status: "paused", pausedBy: "person" });
      expect(builder.getBlocks()[0]).not.toHaveProperty("duration");

      builder.dispatchAgent("a1");
      expect(builder.getBlocks()[0]).toMatchObject({ kind: "agentGroup", status: "active", description: "Searching" });
      expect(builder.getBlocks()[0]).not.toHaveProperty("pausedBy");

      builder.completeAgent("a1", 3000);
      expect(builder.getBlocks()[0]).toMatchObject({ kind: "agentGroup", status: "completed", duration: 3000 });
    });

    it("a pause over an interrupted block moves it to paused: the pause fact is the authority", () => {
      const now = Date.now();
      builder.startAgent("a1", { containerKind: "subagent", label: "Explore", description: "Searching" }, now, "tu-a1");
      builder.dispatchAgent("a1");
      builder.interruptAgent("a1", 1000);
      builder.pauseAgent("a1", "person");
      expect(builder.getBlocks()[0]).toMatchObject({ kind: "agentGroup", status: "paused", pausedBy: "person", description: "Searching" });
      expect(builder.getBlocks()[0]).not.toHaveProperty("duration");
    });

    it("a resumed crash-interrupted agent is active again and completes once", () => {
      const now = Date.now();
      builder.startAgent("a1", { containerKind: "subagent", label: "Explore", description: "Searching" }, now, "tu-a1");
      builder.dispatchAgent("a1");
      builder.interruptAgent("a1", 1000);
      expect(builder.getBlocks()[0]).toMatchObject({ kind: "agentGroup", status: "interrupted", duration: 1000, description: "Searching" });

      builder.dispatchAgent("a1");
      expect(builder.getBlocks()[0]).toMatchObject({ kind: "agentGroup", status: "active", description: "Searching" });
      expect(builder.getBlocks()[0]).not.toHaveProperty("duration");

      builder.completeAgent("a1", 3000);
      expect(builder.getBlocks()[0]).toMatchObject({ kind: "agentGroup", status: "completed", duration: 3000 });
    });
  });

  describe("subagent and code-nested calls in the parent projector", () => {
    it("A subagent tool call in the parent produces one agent card whose activity comes from its own activity field", () => {
      const projector = new OutputProjector({ executionCwd: "/workspace" });
      projector.apply({ type: "tool-use", toolUseId: "dispatch", name: "subagent", input: { kind: "dispatch", description: "Explore" }, timestamp: 1 });
      // The subagent's own calls belong to its session; a nested event that
      // reaches the parent adds no row to the card.
      projector.apply({ type: "tool-use", toolUseId: "inner", parentToolUseId: "dispatch", name: "read", input: { path: "a.ts" }, timestamp: 2 });
      projector.apply({ type: "tool-result", toolUseId: "inner", parentToolUseId: "dispatch", outcome: "ok", content: [{ type: "text", text: "x" }], timestamp: 3 });

      const blocks = projector.getBlocks();
      expect(blocks).toHaveLength(1);
      const card = agentGroup(blocks[0]);
      expect(card.toolUseId).toBe("dispatch");
      expect(card.children).toEqual([]);

      // The wire card states the activity its transcript projection selected,
      // never one derived from the rows it carries.
      const activity = { name: "Read", detail: "b.ts" };
      const hydrated = { ...card, activity, children: [{ kind: "tool" as const, id: "c", name: "grep", presentation: { name: "Grep", detail: "x" }, sentence: { name: "Searched", detail: "x" }, timestamp: 2, status: "completed" as const }] };
      const wire = projectFrontendOutputBlock(hydrated);
      expect(wire).toMatchObject({ kind: "agentGroup", activity, children: [] });
    });

    it("A code-nested fact is placed standalone with nestedInCode", () => {
      const projector = new OutputProjector({ executionCwd: "/workspace" });
      projector.apply({ type: "tool-use", toolUseId: "nested", parentToolUseId: "script", nestedInCode: true, name: "read", input: { path: "a.ts" }, timestamp: 1 });
      projector.apply({ type: "tool-result", toolUseId: "nested", parentToolUseId: "script", outcome: "ok", content: [{ type: "text", text: "x" }], timestamp: 2 });

      const blocks = projector.getBlocks();
      expect(blocks).toHaveLength(1);
      expect(blocks[0]).toMatchObject({ kind: "tool", id: "nested", name: "read", presentation: { name: "Read", detail: "a.ts" }, runCategoryOverride: "execute", status: "completed" });
    });
  });
});
