import { describe, it, expect, beforeEach } from "bun:test";
import { RuntimeEventProjector } from "../../../../../src/infra/substrate/output/projector/runtime-event-projector";
import { OutputProjector } from "../../../../../src/infra/substrate/output/projector/output-projector";
import type { RuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-types";
import { makeAssistantEvent } from "./_parser-fixtures";

describe("RuntimeEventProjector — streaming text deltas", () => {
  let projector: OutputProjector;
  let parser: RuntimeEventProjector;

  beforeEach(() => {
    projector = new OutputProjector({ executionCwd: "/workspace" });
    parser = new RuntimeEventProjector(projector);
  });

  describe("streaming text deltas", () => {
    function makeTextDelta(text: string, blockKey: string): RuntimeEvent {
      return {
        type: "model.content.delta",
        data: { type: "model.content.delta", delta: { type: "text_delta", text }, block_key: blockKey },
      };
    }

    function makeUserEvent(): RuntimeEvent {
      return {
        type: "model.user_message.recorded",
        data: { type: "model.user_message.recorded", message: { content: "continue" } },
      };
    }

    function makeTextComplete(blockKey: string): RuntimeEvent {
      return {
        type: "model.text.completed",
        data: { type: "model.text.completed", block_key: blockKey },
      };
    }

    it("appends across empty deltas and another key's completion, then starts a separate message", () => {
      parser.dispatch(makeTextDelta("", "main"), 1000);
      expect(projector.getBlocks()).toEqual([]);
      parser.dispatch(makeTextDelta("All required reviewers were", "main"), 1001);
      expect(projector.streamPhase).toBe("generating");
      parser.dispatch(makeTextComplete("sub"), 1002);
      expect(projector.streamPhase).toBeNull();
      parser.dispatch(makeTextDelta("", "main"), 1003);
      parser.dispatch(makeTextDelta(" dispatched already", "main"), 1004);
      parser.dispatch(makeTextComplete("main"), 1005);
      parser.dispatch(makeTextDelta("I completed the plan.", "run-2:0"), 1006);
      expect(projector.getBlocks()).toMatchObject([
        { kind: "text", id: "main", content: "All required reviewers were dispatched already" },
        { kind: "text", id: "run-2:0", content: "I completed the plan." },
      ]);
    });

    it("keeps separate assistant messages as separate text blocks", () => {
      parser.dispatch(makeAssistantEvent([
        { type: "text", text: "First assistant turn." },
      ]), 1000);
      parser.dispatch(makeAssistantEvent([
        { type: "text", text: "Second assistant turn." },
      ]), 1001);

      expect(projector.getBlocks()).toMatchObject([
        { kind: "text", content: "First assistant turn." },
        { kind: "text", content: "Second assistant turn." },
      ]);
    });

    it("keeps streamed text after a user event separate from prior assistant text", () => {
      parser.dispatch(makeTextDelta("First streamed ", "run-1:0"), 999);
      parser.dispatch(makeTextDelta("response.", "run-1:0"), 1000);
      parser.dispatch(makeAssistantEvent([
        { type: "text", text: "First streamed response." },
      ], undefined, "run-1"), 1001);
      parser.dispatch(makeUserEvent(), 1002);
      parser.dispatch(makeTextDelta("Second streamed response.", "run-2:0"), 1003);
      parser.dispatch(makeAssistantEvent([
        { type: "text", text: "Second streamed response." },
      ], undefined, "run-2"), 1004);

      expect(projector.getBlocks()).toMatchObject([
        { kind: "text", content: "First streamed response." },
        { kind: "text", content: "Second streamed response." },
      ]);
    });

    it("keeps non-streamed text after streamed tool-use text in a separate block", () => {
      parser.dispatch(makeTextDelta("Turn 1", "run-1:0"), 1000);
      parser.dispatch(makeAssistantEvent([
        { type: "text", text: "Turn 1" },
        { type: "tool_use", id: "tool_1", name: "Bash", input: { command: "ls" } },
      ], undefined, "run-1"), 1001);

      parser.dispatch(makeAssistantEvent([
        { type: "text", text: "Turn 2 without deltas" },
      ]), 1002);

      expect(projector.getBlocks()).toMatchObject([
        { kind: "text", content: "Turn 1" },
        { kind: "tool", name: "bash" },
        { kind: "text", content: "Turn 2 without deltas" },
      ]);
    });

    it("thinking in assistant messages preserves provider order before tool calls", () => {
      parser.dispatch(makeAssistantEvent([
        { type: "thinking", thinking: "Full thinking" },
        { type: "tool_use", id: "t1", name: "search", input: { pattern: "test" } },
      ]), 1000);

      const blocks = projector.getBlocks();
      expect(blocks.map((block) => block.kind)).toEqual(["thinking", "tool"]);
      expect(blocks[0]).toMatchObject({ kind: "thinking", content: "Full thinking" });
      expect(blocks[1]).toMatchObject({ kind: "tool", name: "search" });
    });

  });

  describe("streaming-token accounting during thinking", () => {
    function makeEstimatedTokensDelta(estimatedTokens: number, blockKey = "thinking"): RuntimeEvent {
      return {
        type: "model.content.delta",
        data: { type: "model.content.delta", delta: { type: "thinking_delta", thinking: "", estimated_tokens: estimatedTokens }, block_key: blockKey },
      };
    }

    function makeThinkingDelta(thinking: string, blockKey = "thinking", parentToolUseId?: string): RuntimeEvent {
      return {
        type: "model.content.delta",
        data: {
          type: "model.content.delta",
          delta: { type: "thinking_delta", thinking },
          block_key: blockKey,
          ...(parentToolUseId ? { parent_tool_use_id: parentToolUseId } : {}),
        },
      };
    }

    it("counts foreground mid-turn thinking without attaching it to tool output", () => {
      parser.dispatch(makeAssistantEvent([
        { type: "tool_use", id: "t1", name: "Read", input: { path: "test.ts" } },
      ]), 1000);

      parser.dispatch(makeThinkingDelta("reasoning between tools"), 1001);

      const blocks = projector.getBlocks();
      expect(blocks.map((block) => block.kind)).toEqual(["tool", "thinking"]);
      expect(blocks[1]).toMatchObject({ kind: "thinking", content: "reasoning between tools" });
      expect(projector.snapshot().streamingOutputChars).toBe("reasoning between tools".length);
    });

    it("counts redacted-thinking token estimates as tokens*4 chars and flips phase to thinking", () => {
      parser.dispatch(makeEstimatedTokensDelta(100), 1000);
      parser.dispatch(makeEstimatedTokensDelta(28), 1001);

      expect(projector.streamPhase).toBe("thinking");
      expect(projector.snapshot().streamingOutputChars).toBe((100 + 28) * 4);
    });

    it("does not count subagent thinking toward the foreground stream", () => {
      parser.dispatch(makeThinkingDelta("subagent reasoning", "sub:0", "parent-tool-1"), 1000);

      expect(projector.snapshot().streamingOutputChars).toBe(0);
    });
  });
});
