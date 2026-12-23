import { describe, it, expect, beforeEach } from "bun:test";
import { StructuredOutputBuilder } from "../../../../../../src/infra/substrate/output/projector/structured-output-builder";
import { getToolDisplay } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry";
import type { ToolEntry } from "../../../../../../src/infra/substrate/events/output-blocks";

function resolvedTool(name: string, detail: string, timestamp: number): ToolEntry {
  return { kind: "tool", id: `tool-${detail}`, name, action: getToolDisplay(name).action, presentation: { name, detail }, timestamp, status: "completed" };
}

describe("StructuredOutputBuilder — pinned zone", () => {
  let builder: StructuredOutputBuilder;

  beforeEach(() => {
    builder = new StructuredOutputBuilder();
  });

  describe("pending message ordering", () => {
    it("keeps follow-ups in send order after an open text block and later output", () => {
      builder.pushText("Hello", 1, "text-1");
      builder.pushUserMessage("first follow-up", 2, true);
      builder.pushText(" world", 3, "text-1");
      builder.pushUserMessage("second follow-up", 4, true);
      builder.pushSystemMessage("step done", 5);

      expect(builder.hasQueued()).toBe(true);
      expect(builder.getBlocks()).toMatchObject([
        { kind: "text", content: "Hello world" },
        { kind: "system", message: "step done" },
        { kind: "userMessage", content: "first follow-up", pending: true },
        { kind: "userMessage", content: "second follow-up", pending: true },
      ]);
    });

    it("top-level tools after drainQueued land below the delivered message", () => {
      const now = 1000;
      builder.pushStandaloneToolEntry(resolvedTool("Read", "a.ts", now));
      builder.pushUserMessage("follow-up", now + 50, true);
      builder.pushStandaloneToolEntry(resolvedTool("Read", "b.ts", now + 100));

      expect(builder.drainQueued()).toEqual(["follow-up"]);
      builder.pushStandaloneToolEntry(resolvedTool("Read", "c.ts", now + 200));

      expect(builder.getBlocks()).toMatchObject([
        { kind: "tool", presentation: { detail: "a.ts" } },
        { kind: "tool", presentation: { detail: "b.ts" } },
        { kind: "userMessage", pending: false },
        { kind: "tool", presentation: { detail: "c.ts" } },
      ]);
    });
  });

});
