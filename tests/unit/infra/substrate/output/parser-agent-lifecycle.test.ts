import { describe, it, expect, beforeEach } from "bun:test";
import { RuntimeEventProjector } from "../../../../../src/infra/substrate/output/projector/runtime-event-projector";
import { OutputProjector } from "../../../../../src/infra/substrate/output/projector/output-projector";
import type { AgentGroupBlock, AnyBlock } from "../../../../../src/infra/substrate/events/output-blocks";
import {
  makeAgentDispatchedEvent,
  makeAssistantEvent,
  makeToolResultEvent,
  makeToolResultAckEvent,
  makeUserToolResultEvent,
} from "./_parser-fixtures";

function agentGroup(block: AnyBlock | undefined): AgentGroupBlock {
  if (block?.kind !== "agentGroup") throw new Error(`Expected agentGroup block, got ${block?.kind ?? "missing"}`);
  return block;
}

describe("RuntimeEventProjector — agent lifecycle", () => {
  let projector: OutputProjector;
  let parser: RuntimeEventProjector;

  beforeEach(() => {
    projector = new OutputProjector({ executionCwd: "/workspace" });
    parser = new RuntimeEventProjector(projector);
  });

  describe("agent lifecycle", () => {
    it("unrelated assistant tools leave a pending agent alone", () => {
      const spawnEvent = makeAssistantEvent([
        { type: "tool_use", id: "tool_1", name: "subagent", input: { description: "exploring" } },
      ]);
      parser.dispatch(spawnEvent, 1000);

      const toolEvent = makeAssistantEvent([
        { type: "tool_use", id: "tool_2", name: "Bash", input: { command: "ls" } },
      ]);
      parser.dispatch(toolEvent, 1000);

      parser.dispatch(makeUserToolResultEvent([{ tool_use_id: "tool_2" }]), 2000);

      const blocks = projector.getBlocks();
      expect(blocks).toHaveLength(2);
      expect(blocks[0]?.kind).toBe("agentGroup");
      expect((agentGroup(blocks[0])).status).toBe("pending");
      expect((agentGroup(blocks[0])).children).toHaveLength(0);
      expect(blocks[1]).toMatchObject({ kind: "tool", name: "bash", status: "completed" });
    });

    it("deferred subagent ignores internal user ack result until final render result", () => {
      parser.dispatch(makeAssistantEvent([
        { type: "tool_use", id: "agent_1", name: "subagent", input: { persona: "explorer", description: "map files" } },
      ]), 1000);

      parser.dispatch(makeToolResultAckEvent("agent_1"), 1010);
      parser.dispatch(makeAgentDispatchedEvent("agent_1"), 1015);
      parser.dispatch(makeUserToolResultEvent([
        { tool_use_id: "agent_1", content: "Subagent dispatched (running in background)." },
      ]), 1020);

      let blocks = projector.getBlocks();
      let agent = agentGroup(blocks[0]);
      expect(agent.status).toBe("active");
      expect(agent.children).toHaveLength(0);

      parser.dispatch(makeAssistantEvent([
        { type: "tool_use", id: "child_1", name: "bash", input: { command: "rg models src/tui" } },
      ], "agent_1"), 1030);
      parser.dispatch(makeToolResultEvent("child_1"), 1040);

      // The subagent's own calls render in its session, never in the card.
      blocks = projector.getBlocks();
      expect(blocks).toHaveLength(1);
      agent = agentGroup(blocks[0]);
      expect(agent.status).toBe("active");
      expect(agent.children).toHaveLength(0);

      parser.dispatch(makeToolResultEvent("agent_1", { content: "done" }), 1050);

      blocks = projector.getBlocks();
      agent = agentGroup(blocks[0]);
      expect(agent.status).toBe("completed");
    });

  });

  describe("reset", () => {
    it("ignores late agent and tool results after reset", () => {
      parser.dispatch(makeAssistantEvent([
        { type: "tool_use", id: "agent", name: "subagent", input: { description: "test" } },
        { type: "tool_use", id: "tool", name: "Bash", input: { command: "ls" } },
      ]), 1000);
      const before = structuredClone(projector.getBlocks());
      expect(before).toMatchObject([
        { kind: "agentGroup", status: "pending" },
        { kind: "tool", name: "bash", status: "pending" },
      ]);
      parser.reset();
      parser.dispatch(makeToolResultEvent("agent"), 2000);
      parser.dispatch(makeUserToolResultEvent([{ tool_use_id: "tool" }]), 2001);
      expect(projector.getBlocks()).toEqual(before);
    });
  });

});
