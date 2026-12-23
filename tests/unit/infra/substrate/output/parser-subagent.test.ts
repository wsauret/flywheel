import { describe, it, expect, beforeEach } from "bun:test";
import { RuntimeEventProjector } from "../../../../../src/infra/substrate/output/projector/runtime-event-projector";
import { OutputProjector } from "../../../../../src/infra/substrate/output/projector/output-projector";
import { OutputToolProjector } from "../../../../../src/infra/substrate/output/projector/output-tool-projector";
import { StructuredOutputBuilder } from "../../../../../src/infra/substrate/output/projector/structured-output-builder";
import { blockIdentity } from "../../../../../src/protocol/transcript/block-identity";
import { applyOutputDelta, buildBlockIndex } from "../../../../../src/protocol/client/chat/transcript/transcript-delta";
import { createRuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-factory";
import type { RuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-types";
import type { AgentGroupBlock, AnyBlock, ToolEntry } from "../../../../../src/infra/substrate/events/output-blocks";
import {
  makeAssistantEvent,
  makeToolResultEvent,
} from "./_parser-fixtures";

function agentGroup(block: AnyBlock | undefined): AgentGroupBlock {
  if (block?.kind !== "agentGroup") throw new Error(`Expected agentGroup block, got ${block?.kind ?? "missing"}`);
  return block;
}

function toolRow(block: AnyBlock | undefined): ToolEntry {
  if (block?.kind !== "tool") throw new Error(`Expected tool row, got ${block?.kind ?? "missing"}`);
  return block;
}

describe("RuntimeEventProjector — subagent", () => {
  let projector: OutputProjector;
  let parser: RuntimeEventProjector;

  beforeEach(() => {
    projector = new OutputProjector({ executionCwd: "/workspace", onChange: () => {} });
    parser = new RuntimeEventProjector(projector);
  });

  describe("subagent spawn", () => {
    it("shows a neutral tool row when streamed input has not named an action", () => {
      const event = makeAssistantEvent([
        { type: "tool_use", id: "tool_3", name: "subagent", input: {} },
      ]);

      parser.dispatch(event, 1000);
      const initialBlocks = projector.getBlocks();
      expect(initialBlocks).toHaveLength(1);
      const initial = toolRow(initialBlocks[0]);
      expect(initial.presentation).toEqual({ name: "Subagent", detail: "" });
      expect(initial.status).toBe("streaming");

      const complete = createRuntimeEvent("tool.input.completed", {
        type: "tool.input.completed",
        tool_use: { id: "tool_3", name: "subagent", input: {} },
      });
      parser.dispatch(complete, 1000);
      const blocks = projector.getBlocks();
      expect(blocks).toHaveLength(1);
      expect(toolRow(blocks[0]).presentation).toEqual({ name: "Subagent", detail: "" });
    });

    it("names the child of a parent's process interrupt by its goal, never by its session id", () => {
      projector.apply({ type: "tool-use", toolUseId: "dispatch", name: "subagent", input: { description: "Review provider settings" }, timestamp: 900 });
      projector.apply({ type: "set-agent-link", toolUseId: "dispatch", linkUri: "flywheel://session/c0ffee000001" });
      parser.dispatch(makeAssistantEvent([{ type: "tool_use", id: "interrupt", name: "process", input: { action: "interrupt", process_id: "c0ffee000001" } }]), 1000);
      expect(toolRow(projector.getBlocks()[1]).presentation).toEqual({ name: "Interrupt", detail: "Review provider settings" });
    });

    it("names a workflow child of a process interrupt by its run title, live and from seeded history", () => {
      projector.apply({ type: "tool-use", toolUseId: "launch", name: "workflow", input: { source: { kind: "path", path: "scratch/workflows/unit-a-review.workflow.yaml" }, summary: "Unit G review" }, timestamp: 900 });
      projector.apply({ type: "set-agent-link", toolUseId: "launch", linkUri: "flywheel://session/c0ffee000002" });
      parser.dispatch(makeAssistantEvent([{ type: "tool_use", id: "interrupt", name: "process", input: { action: "interrupt", process_id: "c0ffee000002" } }]), 1000);
      expect(toolRow(projector.getBlocks()[1]).presentation).toEqual({ name: "Interrupt", detail: "Unit G review" });

      const builder = new StructuredOutputBuilder();
      const seeded = new OutputToolProjector(builder, { executionCwd: "/workspace" });
      seeded.seedAgentBlocks(projector.getBlocks().filter((block) => block.kind === "agentGroup"));
      seeded.handleToolUse({ type: "tool-use", toolUseId: "resume", name: "process", input: { action: "resume", process_id: "c0ffee000002" }, timestamp: 1100 });
      expect(toolRow(builder.getBlocks().at(-1)).presentation.detail).toBe("Unit G review");
    });

    it("refines a dispatch in place before its long prompt completes", () => {
      projector.apply({ type: "tool-use", toolUseId: "dispatch", name: "subagent", input: {}, timestamp: 1000 });
      projector.apply({ type: "push-system-message", message: "Intervening content", timestamp: 1001 });
      const view = { blocks: [...projector.getBlocks()], streamingToolText: {} };
      const blockIndex = buildBlockIndex(view.blocks);
      const identity = blockIdentity(toolRow(view.blocks[0]));
      projector.drainChanges();
      projector.apply({ type: "tool-input-delta", toolUseId: "dispatch", partialJson: '{"kind":"dispatch","description":"Inspect files","prompt":"unfinished' });
      expect(agentGroup(projector.getBlocks()[0])).toMatchObject({ id: "dispatch", description: "Inspect files" });
      expect(blockIdentity(agentGroup(projector.getBlocks()[0]))).toBe(identity);
      const delta = projector.drainChanges();
      expect(delta.fullResync).toBe(false);
      expect(applyOutputDelta(view, { blocks: delta.changes.map(change => {
        if (change.kind === "append-content") throw new Error("Unexpected text append");
        return { ...change, blockId: blockIdentity(change.block) };
      }) }, blockIndex)).toBe(true);
      expect(view.blocks.map(block => block.kind)).toEqual(["agentGroup", "system"]);
      projector.apply({ type: "tool-input-delta", toolUseId: "dispatch", partialJson: " and more of the prompt" });
      expect(projector.drainChanges().changes).toEqual([]);
      projector.apply({ type: "tool-input-complete", toolUseId: "dispatch", name: "subagent", input: { kind: "dispatch", description: "Inspect files", prompt: "finished" }, timestamp: 1002 });
      expect(projector.getBlocks().map(block => block.kind)).toEqual(["agentGroup", "system"]);
      expect(agentGroup(projector.getBlocks()[0]).id).toBe("dispatch");
    });

    it("preserves the streamed dispatch card until the actual child completes", () => {
      projector.apply({ type: "tool-use", toolUseId: "dispatch", name: "subagent", input: {}, timestamp: 1000 });
      const identity = blockIdentity(toolRow(projector.getBlocks()[0]));
      projector.apply({ type: "tool-input-delta", toolUseId: "dispatch", partialJson: '{"kind":"dispatch","description":"Inspect' });
      expect(agentGroup(projector.getBlocks()[0]).description).toBe("Inspect");
      projector.apply({ type: "tool-input-delta", toolUseId: "dispatch", partialJson: ' files","persona":"explorer","prompt":"Long prompt' });
      expect(agentGroup(projector.getBlocks()[0])).toMatchObject({ label: "Explorer", description: "Inspect files", agentType: "explorer", status: "pending" });
      expect(blockIdentity(agentGroup(projector.getBlocks()[0]))).toBe(identity);
      projector.apply({ type: "tool-input-complete", toolUseId: "dispatch", name: "subagent", input: { kind: "dispatch", description: "Inspect files", persona: "explorer", prompt: "Long prompt completed" }, timestamp: 1001 });
      projector.apply({ type: "set-agent-link", toolUseId: "dispatch", linkUri: "flywheel://session/child" });
      projector.apply({ type: "set-subagent-model", toolUseId: "dispatch", model: "recorded-model" });
      projector.apply({ type: "agent-dispatched", toolUseId: "dispatch", timestamp: 1002 });
      projector.apply({ type: "tool-result-ack", toolUseId: "dispatch" });
      projector.apply({ type: "end-turn", timestamp: 1010, finalStatus: "completed" });
      const active = agentGroup(projector.getBlocks()[0]);
      expect(active).toMatchObject({ id: "dispatch", status: "active", description: "Inspect files", linkUri: "flywheel://session/child", model: "recorded-model" });
      projector.apply({ type: "tool-result", toolUseId: "dispatch", outcome: "ok", details: { totalTokens: 1234 }, timestamp: 1020 });
      expect(agentGroup(projector.getBlocks()[0])).toMatchObject({ id: "dispatch", status: "completed", totalTokens: 1234, linkUri: "flywheel://session/child", description: "Inspect files" });
      expect(agentGroup(projector.getBlocks()[0]).duration).toBeDefined();
    });

    it("retains the child's goal after its card leaves the capped live viewport", () => {
      const builder = new StructuredOutputBuilder({ blocksCap: 2 });
      const tools = new OutputToolProjector(builder, { executionCwd: "/workspace" });
      tools.handleToolUse({ type: "tool-use", toolUseId: "dispatch", name: "subagent", input: { kind: "dispatch", description: "Inspect retained identity" }, timestamp: 0 });
      tools.setChildLink("dispatch", "flywheel://session/c0ffee000003");
      tools.resolveToolResult("dispatch", "ok", undefined, "render");
      for (let i = 0; i < 3; i++) builder.pushSystemMessage(`later ${i}`, i + 1);
      expect(builder.getBlocks().some(block => block.kind === "agentGroup")).toBe(false);
      tools.handleToolUse({ type: "tool-use", toolUseId: "interrupt", name: "process", input: { action: "interrupt", process_id: "c0ffee000003" }, timestamp: 6 });
      expect(toolRow(builder.getBlocks().at(-1)).presentation.detail).toBe("Inspect retained identity");
    });

  });

  // ── Subagent completion ──

  describe("parallel subagent spawns", () => {
    it("parallel agents each close only on their own tool_result", () => {
      // Spawn three agents
      parser.dispatch(makeAssistantEvent([
        { type: "tool_use", id: "tool_a", name: "subagent", input: { description: "A", persona: "Explore" } },
      ]), 1000);
      parser.dispatch(makeAssistantEvent([
        { type: "tool_use", id: "tool_b", name: "subagent", input: { description: "B" } },
      ]), 1000);
      parser.dispatch(makeAssistantEvent([
        { type: "tool_use", id: "tool_c", name: "subagent", input: { description: "C" } },
      ]), 1000);

      // Complete only Agent B
      parser.dispatch(makeToolResultEvent("tool_b"), 1000);

      const blocks = projector.getBlocks();
      expect(blocks).toHaveLength(3);
      expect(agentGroup(blocks[0])).toMatchObject({ label: "Explore", description: "A", status: "pending" });
      expect(agentGroup(blocks[1]).status).toBe("completed");
      expect(agentGroup(blocks[2])).toMatchObject({ label: "Subagent", description: "C", status: "pending" });
    });

  });

  describe("multi-turn subagent text duplication", () => {
    function makeTextDelta(text: string, blockKey = "main"): RuntimeEvent {
      return {
        type: "model.content.delta",
        data: { type: "model.content.delta", delta: { type: "text_delta", text }, block_key: blockKey },
      };
    }

    it("keeps one text row per turn across entry-less subagent previews", () => {
      function preview(id: string, timestamp: number) {
        parser.dispatch({
          type: "model.assistant_message.recorded",
          data: { type: "model.assistant_message.recorded", message: { content: [{ type: "tool_use", id, name: "subagent", input: {} }] } },
        }, timestamp);
      }

      parser.dispatch(makeTextDelta("Turn 1 text.", "run-1:0"), 1000);
      preview("sub_1", 1001);
      preview("sub_2", 1002);
      parser.dispatch(makeAssistantEvent([
        { type: "text", text: "Turn 1 text." },
        { type: "tool_use", id: "sub_1", name: "subagent", input: { description: "Explore" } },
        { type: "tool_use", id: "sub_2", name: "subagent", input: { description: "Review" } },
      ], undefined, "run-1"), 1003);
      parser.dispatch(makeToolResultEvent("sub_1"), 2000);
      parser.dispatch(makeToolResultEvent("sub_2"), 2001);

      parser.dispatch(makeTextDelta("Turn 2 text.", "run-2:0"), 3000);
      preview("sub_3", 3001);
      parser.dispatch(makeAssistantEvent([
        { type: "text", text: "Turn 2 text." },
        { type: "tool_use", id: "sub_3", name: "subagent", input: { description: "Check" } },
      ], undefined, "run-2"), 3002);

      expect(projector.getBlocks().filter(b => b.kind === "text").map(b => b.content)).toEqual(["Turn 1 text.", "Turn 2 text."]);
    });

    it("subagent text event between streaming and turn-end does not cause duplication", () => {
      // Streaming execution race: parent streams text, spawns a subagent,
      // subagent emits its own assistant text event (with parent_tool_use_id)
      // BEFORE the parent's onTurnAssistantMessage fires. The subagent's
      // text event must not complete the parent's assistant draft.
      parser.dispatch(makeTextDelta("Parent text.", "run-1:0"), 1000);
      parser.dispatch(makeAssistantEvent([
        { type: "tool_use", id: "sub_1", name: "subagent", input: { description: "explorer", persona: "explorer" } },
      ]), 1001);

      // Subagent text arrives mid-turn (streaming execution)
      parser.dispatch(makeAssistantEvent([
        { type: "text", text: "Subagent searching files." },
      ], "sub_1"), 1002);

      // Parent's onTurnAssistantMessage fires with the same text
      parser.dispatch(makeAssistantEvent([
        { type: "text", text: "Parent text." },
      ], undefined, "run-1"), 1003);

      const blocks = projector.getBlocks();
      const textBlocks = blocks.filter(b => b.kind === "text");
      expect(textBlocks).toHaveLength(1);
      if (textBlocks[0]!.kind === "text") {
        expect(textBlocks[0]!.content).toBe("Parent text.");
      }
    });
  });

});
