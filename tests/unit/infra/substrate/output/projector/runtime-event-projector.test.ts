import { describe, expect, test } from "bun:test";
import { OutputProjector } from "../../../../../../src/infra/substrate/output/projector/output-projector.js";
import { RuntimeEventProjector } from "../../../../../../src/infra/substrate/output/projector/runtime-event-projector.js";

describe("runtime terminal text projection", () => {
  test("a divergent terminal value replaces the keyed draft", () => {
    const output = new OutputProjector({ executionCwd: "/workspace" });
    const runtime = new RuntimeEventProjector(output);
    runtime.dispatch({ type: "model.content.delta", data: { delta: { type: "text_delta", text: "draft" }, block_key: "message:1" } }, 1);
    runtime.dispatch({ type: "model.text.reconciled", data: { content: "final", block_key: "message:1" } }, 2);
    expect(output.getBlocks().filter((block) => block.kind === "text")).toEqual([
      expect.objectContaining({ kind: "text", content: "final" }),
    ]);
  });
});

describe("live tool result availability", () => {
  test("updates the original watch once per keyed delivery, including drops, without replacing the command output", () => {
    const projector = new OutputProjector({ executionCwd: "/workspace", onChange: () => {} });
    const runtime = new RuntimeEventProjector(projector);
    const record = { toolUseId: "bash-1", processId: "job:1", description: "tail", watch: true as const, startedAtMs: 1 };
    projector.apply({ type: "tool-use", toolUseId: record.toolUseId, name: "bash", input: { command: "tail", watch: true }, timestamp: 1 });
    runtime.dispatch({ type: "tool.background_command.recorded", data: { ...record, state: "running" } });
    projector.apply({ type: "tool-result", toolUseId: record.toolUseId, outcome: "ok", details: { background: true }, timestamp: 2 });
    expect(projector.getBlocks()[0]).toMatchObject({ watchCommand: { processId: "job:1", lineCount: 0 } });
    const live = (output: string) => runtime.dispatch({ type: "tool.execution_output.delta", data: { tool_use_id: record.toolUseId, output } });
    live("one\n");
    projector.drainChanges();
    projector.apply({ type: "end-turn", timestamp: 3, finalStatus: "completed" });
    expect(projector.snapshot().streamingToolText[record.toolUseId]).toEqual({ content: "one\n" });
    expect(projector.drainChanges().changedTools.size).toBe(0);
    live("one\ntwo\n");
    expect(projector.snapshot().streamingToolText[record.toolUseId]).toEqual({ content: "one\ntwo\n" });
    expect(projector.drainChanges().changedTools.has(record.toolUseId)).toBe(true);
    const content = "<watch_event><description>tail</description><dropped_events>2</dropped_events><output>\none\n\n...(truncated)\n</output></watch_event>";
    const event = { type: "model.user_message.recorded", data: { message: { content, origin: "system", backgroundNotificationIds: ["watch:job:1:10"] } } } as const;
    runtime.dispatch(event);
    runtime.dispatch(event);
    expect(projector.drainChanges().changes).toMatchObject([
      { kind: "upsert", index: 0, block: { watchCommand: { lineCount: 2, dropped: 2 } } },
      { index: 1, block: { watch: { toolUseId: "bash-1", lineCount: 2 } } },
    ]);
    runtime.dispatch({ type: "tool.background_command.recorded", data: { ...record, state: "settled", status: "stopped", settledAtMs: 4 } });
    runtime.dispatch({ type: "tool.execution_output.recorded", data: { tool_use_id: "bash-1", output: "raw retained tail" } });
    expect(projector.snapshot().streamingToolText[record.toolUseId]).toBeUndefined();
    expect(projector.drainChanges().changedTools.has(record.toolUseId)).toBe(true);
    projector.apply({ type: "push-system-message", timestamp: 5, id: "watch:job:1:end", message: "Stopped by the person.\npartial", watch: { processId: "job:1", kind: "end", description: "tail", dropped: 3 } });
    const watchCommand = { processId: "job:1", lineCount: 2, dropped: 5, outcome: "Stopped by the person." };
    expect(projector.getBlocks()[0]).toMatchObject({ endedAt: 4, content: "raw retained tail", watchCommand });
    expect(projector.getBlocks().at(-1)).toMatchObject({ watch: { toolUseId: "bash-1", lineCount: 2 } });
  });

  test("a watched Code child keeps streaming and settles its own shell output", () => {
    const output = new OutputProjector({ executionCwd: "/workspace" });
    const runtime = new RuntimeEventProjector(output);
    const record = { toolUseId: "child", processId: "proc", description: "tail", watch: true as const, parentToolUseId: "code", startedAtMs: 1 };
    output.apply({ type: "tool-input-complete", toolUseId: "child", name: "bash", input: { command: "tail", watch: true }, timestamp: 1, nestedInCode: true, parentToolUseId: "code" });
    runtime.dispatch({ type: "tool.background_command.recorded", data: { ...record, state: "running" } });
    output.apply({ type: "tool-result", toolUseId: "child", parentToolUseId: "code", outcome: "ok", details: { background: true }, timestamp: 2 });
    const identity = { tool_use_id: "child", parent_tool_use_id: "code" };
    runtime.dispatch({ type: "tool.execution_output.delta", data: { ...identity, output: "first" } });
    expect(output.snapshot().streamingToolText.child).toBeDefined();
    runtime.dispatch({ type: "tool.background_command.recorded", data: { ...record, state: "settled", status: "completed", settledAtMs: 9 } });
    runtime.dispatch({ type: "tool.execution_output.recorded", data: { ...identity, output: "first\nsecond" } });
    expect(output.getBlocks()).toMatchObject([{ id: "child", runCategoryOverride: "execute", content: "first\nsecond", watchCommand: { outcome: "completed" } }]);
    expect(output.snapshot().streamingToolText.child).toBeUndefined();
  });

  test("settles from the finalized payload with its output tail before the durable echo", () => {
    const output = new OutputProjector({ executionCwd: "/workspace" });
    const runtime = new RuntimeEventProjector(output);
    runtime.dispatch({
      type: "model.assistant_message.recorded",
      data: { message: { content: [{ type: "tool_use", id: "toolu_bash", name: "bash", input: { command: "printf final" } }] } },
    }, 1);

    runtime.dispatch({
      type: "tool.result.available",
      data: {
        tool_use_id: "toolu_bash",
        content: [{ type: "text", text: "provider content" }],
        outcome: "ok",
        execution_output_tail: "final tail",
      },
    }, 2);

    const settled = output.getBlocks().find((block) => block.kind === "tool");
    expect(settled).toEqual(expect.objectContaining({ kind: "tool", status: "completed", content: "final tail" }));

    runtime.dispatch({
      type: "tool.result.recorded",
      data: {
        tool_use_id: "toolu_bash",
        content: [{ type: "text", text: "durable echo" }],
        outcome: "ok",
        details: { diff: "must not replace availability" },
      },
    }, 3);

    const afterEcho = output.getBlocks().find((block) => block.kind === "tool");
    expect(afterEcho).toEqual(expect.objectContaining({
      kind: "tool",
      status: "completed",
      content: "final tail",
    }));
    expect(afterEcho?.kind === "tool" ? afterEcho.diff : undefined).toBeUndefined();
  });
});
