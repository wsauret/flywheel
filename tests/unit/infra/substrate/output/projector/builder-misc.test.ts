import { describe, it, expect, beforeEach, spyOn } from "bun:test";
import { ScriptCallRows } from "../../../../../../src/infra/substrate/output/projector/structured-output-helpers";
import { StructuredOutputBuilder } from "../../../../../../src/infra/substrate/output/projector/structured-output-builder";
import type { AnyBlock, ToolEntry } from "../../../../../../src/infra/substrate/events/output-blocks";

describe("StructuredOutputBuilder — misc", () => {
  let builder: StructuredOutputBuilder;

  beforeEach(() => {
    builder = new StructuredOutputBuilder();
  });

  describe("resetTracking", () => {
    it("starts fresh agent and text rows after reset", () => {
      const now = 1000;
      builder.startAgent("agent-1", { containerKind: "subagent", label: "Explore", description: "Searching" }, now, "tu-agent-1");
      builder.pushText("agent output", now + 100, "text-1");
      builder.completeAgent("agent-1", 200);

      builder.resetTracking();

      // Starting a new agent with the same ID should create a new block,
      // not try to append to the old one
      builder.startAgent("agent-1", { containerKind: "subagent", label: "Explore", description: "Searching again" }, now + 300, "tu-agent-1");
      builder.pushText("new agent output", now + 400, "text-1");
      builder.completeAgent("agent-1", 200);

      expect(builder.getBlocks()).toMatchObject([
        { kind: "agentGroup", description: "Searching", status: "completed" },
        { kind: "text", content: "agent output" },
        { kind: "agentGroup", description: "Searching again", status: "completed" },
        { kind: "text", content: "new agent output" },
      ]);
    });
  });

  describe("getBlocks live array", () => {
    it("keeps the live array but replaces a changed row", () => {
      builder.pushText("hello", 1, "text-1");
      const blocks = builder.getBlocks();
      const original = blocks[0];
      builder.pushText(" world", 2, "text-1");
      expect(builder.getBlocks()).toBe(blocks);
      expect(blocks[0]).not.toBe(original);
      expect(blocks[0]).toMatchObject({ kind: "text", content: "hello world" });
    });
  });

  describe("seedBlocks", () => {
    it("replaces an earlier startup seed instead of duplicating it", () => {
      const optimistic: AnyBlock = { kind: "userMessage", id: "optimistic", content: "hello", timestamp: 1, pending: false, injected: false };
      const durable: AnyBlock = { kind: "userMessage", id: "durable", content: "hello", timestamp: 1, pending: false, injected: false };

      builder.seedBlocks([optimistic], 0);
      builder.getBlocks();
      builder.seedBlocks([durable], 0);

      expect(builder.getBlocks()).toEqual([durable]);
    });
  });

  describe("block cap", () => {
    // The eviction wiring is cap-independent, so a small injected cap proves
    // it without paying for 40k pushes against the production 20k.
    it("caps blocks at the injected cap, dropping oldest on overflow", () => {
      const capped = new StructuredOutputBuilder({ blocksCap: 100 });
      const now = Date.now();
      for (let i = 0; i < 60; i++) {
        // Alternate text and standalone tool to prevent merging/grouping
        capped.pushText(`text-${i}\n`, now + i * 2, `text-${i}`);
        capped.pushStandaloneToolEntry({ kind: "tool", id: `edit-${i}`, name: "Edit", action: "file_edit", presentation: { name: "Edit", detail: `detail-${i}` }, timestamp: now + i * 2 + 1, status: "pending" });
      }
      const blocks = capped.getBlocks();
      expect(blocks.length).toBeLessThanOrEqual(100);
      // Oldest evicted: the first text block is gone, the newest survives.
      expect(blocks.some((block) => block.kind === "text" && block.content.startsWith("text-0\n"))).toBe(false);
      expect(blocks.some((block) => block.kind === "text" && block.content.startsWith("text-59\n"))).toBe(true);
    });

    it("remembers no script whose rows it dropped", () => {
      using prune = spyOn(ScriptCallRows.prototype, "prune");
      const capped = new StructuredOutputBuilder({ blocksCap: 100 });
      const row = (id: string, name: string): ToolEntry => ({ kind: "tool", id, name, action: "shell_exec", presentation: { name, detail: id }, timestamp: 1, status: "completed" });
      for (let script = 0; script < 300; script++) {
        capped.pushStandaloneToolEntry(row(`code-${script}`, "code"));
        capped.pushStandaloneToolEntry(row(`call-${script}`, "bash"), `code-${script}`);
      }
      // A prune asks about each script once, so the questions count the scripts it remembers.
      const asked: string[] = [];
      const index = new Map<string, number>();
      index.has = (id) => { asked.push(id); return true; };
      const rows = prune.mock.contexts.at(-1);
      if (!(rows instanceof ScriptCallRows)) throw new TypeError("The cap never pruned the scripts");
      rows.prune(index);
      expect(asked).toEqual(capped.getBlocks().flatMap((block) => block.kind === "tool" && block.name === "bash" ? [block.id] : []));
    });
  });

});
