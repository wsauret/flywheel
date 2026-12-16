import { test, expect } from "bun:test";
import { OutputProjector } from "../../../../src/infra/substrate/output/projector/output-projector";
import { RuntimeEventProjector } from "../../../../src/infra/substrate/output/projector/runtime-event-projector";
import { createRuntimeEvent } from "../../../../src/infra/substrate/runtime-facts/runtime-event-factory";

const write = createRuntimeEvent("model.assistant_message.recorded", {
  type: "model.assistant_message.recorded",
  message: { content: [{ type: "tool_use", id: "tc-1", name: "write", input: {} }] },
});
const delta = createRuntimeEvent("tool.input.delta", {
  type: "tool.input.delta", tool_use_id: "tc-1", partial_json: '{"path":"test.ts","content":"hello"',
});

test("the final write proposal replaces its streaming preview without showing raw content", () => {
  const projector = new OutputProjector({ executionCwd: "/workspace" });
  const parser = new RuntimeEventProjector(projector);
  parser.dispatch(write);
  parser.dispatch(delta);
  const streaming = projector.snapshot().streamingToolText["tc-1"];
  expect(streaming?.proposedDiff?.files[0]?.hunks[0]?.lines).toMatchObject([{ kind: "add", text: "hello" }]);
  expect(streaming?.content).toBeUndefined();
  parser.dispatch(createRuntimeEvent("tool.input.completed", {
    type: "tool.input.completed", tool_use: { id: "tc-1", name: "write", input: { path: "test.ts", content: "final" } },
  }));
  const tool = projector.getBlocks().find(block => block.kind === "tool");
  expect(tool?.status).toBe("pending");
  expect(tool?.proposedDiff?.files[0]?.hunks[0]?.lines).toMatchObject([{ kind: "add", text: "final" }]);
  expect(tool?.content).toBeUndefined();
  expect(projector.snapshot().streamingToolText).toEqual({});
});

test("reset ignores late deltas for a previous write", () => {
  const projector = new OutputProjector({ executionCwd: "/workspace" });
  const parser = new RuntimeEventProjector(projector);
  parser.dispatch(write);
  parser.reset();
  parser.dispatch(delta);
  expect(projector.snapshot().streamingToolText).toEqual({});
});
