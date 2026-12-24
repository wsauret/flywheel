import { describe, expect, it } from "bun:test";

import { createBudgetNudge } from "../../../../../../src/orchestration/agent-runtime/loop/nudges/budget-nudge.js";
import type { ToolResultEntry } from "../../../../../../src/orchestration/agent-runtime/loop/turn/agent-state.js";
import { toTextParts } from "../../../../../../src/infra/providers/llm/tool-output-part-schema.js";

function entry(id: string, text: string): ToolResultEntry {
  return { toolUseId: id, content: toTextParts(text), outcome: "ok" };
}

describe("createBudgetNudge", () => {
  it("is inactive without a cap or without a handoff", () => {
    const results = [entry("tc_1", "ok")];
    for (const nudge of [createBudgetNudge(undefined, true), createBudgetNudge(10, false)]) {
      expect(nudge.applyTrailer(results, 9)).toBe(results);
      expect(nudge.trailerBytes(9)).toBe(0);
    }
  });

  it("appends the trailer to the last result only, from 80% of the cap until the cap", () => {
    const nudge = createBudgetNudge(150, true);
    const imageBearing: ToolResultEntry = {
      toolUseId: "tc_img",
      content: [{ type: "text", text: "screenshot follows" }, { type: "image", mediaType: "image/png", data: "aGk=" }],
      outcome: "ok",
    };
    const results = [entry("tc_1", "a"), imageBearing];
    // ceil(150 * 0.8) = 120: turn 119 is below the stage, turn 120 is in it.
    expect(nudge.applyTrailer(results, 119)).toBe(results);
    const nudged = nudge.applyTrailer(results, 120);
    expect(nudged[0]).toBe(results[0]);
    expect(nudged[1]?.content).toEqual([
      { type: "text", text: "screenshot follows" },
      { type: "image", mediaType: "image/png", data: "aGk=" },
      { type: "text", text: expect.stringMatching(/^\[budget: 30 of 150 turns remain.*handoff/) },
    ]);
    expect(imageBearing.content).toHaveLength(2);
    // The reserve that a bounded route takes is the joined text that the trailer adds.
    const joined = (result: ToolResultEntry | undefined) => (result?.content ?? []).flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
    expect(Buffer.byteLength(joined(nudged[1])) - Buffer.byteLength(joined(results[1]))).toBe(nudge.trailerBytes(120));
    // A script's model requests can carry a turn that starts below the stage into it.
    expect(nudge.trailerBytes(1)).toBe(nudge.trailerBytes(120));
    // At the cap the exhaustion turn's notice speaks instead.
    expect(nudge.applyTrailer(results, 150)).toBe(results);
    expect(nudge.trailerBytes(150)).toBe(0);
  });

  it("counts a budget that starts after earlier calls from its first call", () => {
    // A Resume gave a run that had used 40 calls 10 more: the stage starts at 40 + ceil(10 * 0.8) = 48.
    const nudge = createBudgetNudge(50, true, 40);
    const results = [entry("tc_1", "a")];
    expect(nudge.applyTrailer(results, 47)).toBe(results);
    expect(JSON.stringify(nudge.applyTrailer(results, 48))).toContain("[budget: 2 of 10 turns remain");
  });
});
