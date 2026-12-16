import { describe, it, expect, beforeEach } from "bun:test";
import { RuntimeEventProjector } from "../../../../../src/infra/substrate/output/projector/runtime-event-projector";
import { OutputProjector } from "../../../../../src/infra/substrate/output/projector/output-projector";
import type { RuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-types";
import { makeToolResultEvent } from "./_parser-fixtures";

// Nested (subagent) deltas carry parent_tool_use_id; the projector filters them
// from the parent chat log. Subagent output stays visible only through the
// intentional child-status/subagent-block path, never as parent text/phase.
describe("nested subagent deltas are filtered from the parent chat log", () => {
  let projector: OutputProjector;
  let parser: RuntimeEventProjector;

  beforeEach(() => {
    projector = new OutputProjector({ executionCwd: "/workspace" });
    parser = new RuntimeEventProjector(projector);
  });

  function toolInputCompleted(id: string, name: string, input: { [key: string]: unknown }, parentToolUseId?: string): RuntimeEvent {
    return {
      type: "tool.input.completed",
      data: {
        type: "tool.input.completed",
        tool_use: { id, name, input },
        ...(parentToolUseId ? { parent_tool_use_id: parentToolUseId } : {}),
      },
    };
  }

  it("keeps a nested provider response and its text out of the parent phase and transcript", () => {
    parser.dispatch({ type: "agent.provider_response.started", data: { parent_tool_use_id: "parent-tool-1" } }, 1000);
    expect(projector.streamPhase).toBeNull();
    parser.dispatch({
      type: "model.content.delta",
      data: { type: "model.content.delta", delta: { type: "text_delta", text: "subagent answer" }, block_key: "sub:0", parent_tool_use_id: "parent-tool-1" },
    }, 1001);
    expect(projector.getBlocks()).toEqual([]);
  });

  it("adds no row or output for a nested dispatch and its interior", () => {
    parser.dispatch(toolInputCompleted("parent-tool-1", "subagent", { persona: "explorer", description: "Scout the repo", prompt: "look around" }), 1000);
    const card = structuredClone(projector.getBlocks());
    expect(card).toHaveLength(1);
    expect(card[0]).toMatchObject({ kind: "agentGroup", children: [] });

    projector.apply({ type: "tool-use", toolUseId: "nested-1", name: "subagent", input: {}, timestamp: 2000, parentToolUseId: "parent-tool-1" });
    parser.dispatch(toolInputCompleted("nested-1", "subagent", { persona: "explorer", description: "Nested scout", prompt: "go" }, "parent-tool-1"), 2100);
    parser.dispatch(toolInputCompleted("gc-tool-1", "read", { path: "src/index.ts" }, "nested-1"), 3000);
    projector.apply({ type: "tool-execution-output", toolUseId: "nested-1", output: "child output", parentToolUseId: "parent-tool-1" });
    parser.dispatch(makeToolResultEvent("nested-1"), 4000);
    expect(projector.getBlocks()).toEqual(card);
    expect(projector.snapshot().streamingToolText).toEqual({});
  });
});
