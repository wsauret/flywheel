import { describe, expect, it, spyOn } from "bun:test";

import * as controlCharacters from "../../../../../../src/infra/substrate/output/control-characters.js";
import { DELIVERY_CONFIRMATION } from "../../../../../../src/infra/substrate/output/notify/delivery-confirmation.js";
import type { LlmToolOutputPart } from "../../../../../../src/infra/providers/llm/tool-output-part-schema.js";
import type { AnyBlock, ToolEntry, AgentGroupBlock } from "../../../../../../src/infra/substrate/events/output-blocks.js";
import { extractDisplayMeta, resolveTrackedToolResult as resolveTrackedToolResultAtCwd } from "../../../../../../src/infra/substrate/output/projector/structured-event-tool-results.js";
import type { PlacedTool } from "../../../../../../src/infra/substrate/output/projector/output-tool-projection-types.js";
import { StructuredOutputBuilder } from "../../../../../../src/infra/substrate/output/projector/structured-output-builder.js";
import { getToolDisplay } from "../../../../../../src/infra/substrate/output/tools/tool-display-registry.js";
import { formatToolInputProblems } from "../../../../../../src/orchestration/agent-runtime/tools/input/validate-input.js";
import { decodeRuntimeUiPatch, encodeRuntimeUiPatch } from "../../../../../helpers/runtime-ui-patch.js";
import type { ToolOutcome } from "../../../../../../src/infra/substrate/runtime-facts/tool-outcome.js";

function textContent(text: string): LlmToolOutputPart[] {
  return [{ type: "text", text }];
}

function resolveTrackedToolResult(
  builder: StructuredOutputBuilder,
  tracked: PlacedTool,
  toolUseId: string,
  outcome: ToolOutcome,
  rawContent?: LlmToolOutputPart[],
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: tool result details, which the resolver receives as unknown
  details?: unknown,
  executionOutputTail?: string,
): void {
  resolveTrackedToolResultAtCwd(builder, tracked, toolUseId, outcome, "/workspace", rawContent, details, executionOutputTail);
}

function agentBlock(builder: StructuredOutputBuilder): AgentGroupBlock {
  const block = builder.getBlocks()[0];
  if (block?.kind !== "agentGroup") throw new Error("expected agent group block");
  return block;
}

function toolBlock(builder: StructuredOutputBuilder): ToolEntry {
  const block = builder.getBlocks()[0];
  if (block?.kind !== "tool") throw new Error("expected tool block");
  return block;
}

function outputPatch(block: AnyBlock) {
  return {
    cursor: { scope: "session", domain: "output", sessionId: "s1" },
    position: 1,
    prevPosition: 0,
    payload: {
      kind: "output.delta",
      delta: { visibleMessageCount: 0, blocks: [{ kind: "upsert", index: 0, blockId: "tool:test", block }] },
    },
  } as const;
}

describe("resolveTrackedToolResult", () => {
  it.each([false, true])("keeps the handoff's first sentence when partial is %s", (partial) => {
    const builder = new StructuredOutputBuilder();
    builder.startAgent("agent", { containerKind: "subagent", label: "Explorer", description: "Trace" }, 1, "dispatch");
    resolveTrackedToolResult(builder, { kind: "agent", agentId: "agent", spawnedAt: 1, toolName: "subagent" }, "dispatch", "ok",
      textContent(JSON.stringify({ summary: "**Fixed** the issue. The tests pass." })), { partial, totalTokens: 48200 });
    expect(agentBlock(builder)).toMatchObject({ status: partial ? "partial" : "completed", totalTokens: 48200, summary: "Fixed the issue" });
  });

  it.each(["plain result", '{"summary":42}'])("does not invent a summary from %s", (content) => {
    const builder = new StructuredOutputBuilder();
    builder.startAgent("agent", { containerKind: "subagent", label: "Explorer", description: "Trace" }, 1, "dispatch");
    resolveTrackedToolResult(builder, { kind: "agent", agentId: "agent", spawnedAt: 1, toolName: "subagent" }, "dispatch", "ok", textContent(content));
    expect(agentBlock(builder)).not.toHaveProperty("summary");
  });

  it("names the recipient even when message delivery fails", () => {
    const builder = new StructuredOutputBuilder();
    builder.pushStandaloneToolEntry({ kind: "tool", id: "message-1", name: "message_session", action: "ui_meta", presentation: { name: "Message to", detail: "3f2a-parent" }, timestamp: 1, status: "pending" });
    resolveTrackedToolResult(builder, { kind: "standalone", toolName: "message_session", streamsInput: false, input: { to: "3f2a-parent" } }, "message-1", "error", textContent("Delivery failed."), { targetName: "Plan the\nrelease" });
    expect(toolBlock(builder).presentation).toEqual({ name: "Message to", detail: "Plan the release" });
  });

  // PI-INTERACTION-223: clients read the bytes from the stored result, and a place that shows only text reads the names.
  it("states the images of a result on its row by count and name, without their bytes or a line in the body", () => {
    const builder = new StructuredOutputBuilder();
    builder.pushStandaloneToolEntry({ kind: "tool", id: "read-1", name: "read", action: "file_read", presentation: { name: "Read", detail: "shot.png" }, timestamp: 1, status: "pending" });
    resolveTrackedToolResult(builder, { kind: "standalone", toolName: "read", streamsInput: false }, "read-1", "ok", [
      { type: "image", mediaType: "image/png", data: "aGk=", source: "shots/left.png" },
      { type: "image", mediaType: "image/jpeg", data: "Ynll" },
      { type: "text", text: "(640x480)" },
    ]);
    const block = toolBlock(builder);
    expect(block).toMatchObject({ status: "completed", content: "(640x480)", imageCount: 2, imageText: "[image: shots/left.png]\n[image: image/jpeg]" });
    expect(JSON.stringify(block)).not.toMatch(/aGk=|Ynll/);
  });

  // PI-AGENT-131: the result, never the empty input, says that a call read its tool's contract.
  it("presents a call as a read of its tool's contract only when its ok result states it", () => {
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: tool result details, which the resolver receives as unknown
    const settle = (toolName: string, outcome: ToolOutcome, details?: unknown) => {
      const builder = new StructuredOutputBuilder();
      builder.pushStandaloneToolEntry({ kind: "tool", id: "call", name: toolName, action: getToolDisplay(toolName).action, presentation: { name: "Neutral", detail: "" }, timestamp: Date.now(), status: "pending" });
      resolveTrackedToolResult(builder, { kind: "standalone", toolName, streamsInput: false }, "call", outcome, textContent("result"), details);
      return toolBlock(builder);
    };
    const read = { name: "Read", detail: "list tool contract" };
    expect(settle("list", "ok", { contractRead: true })).toMatchObject({ presentation: read, action: "search" });
    // A bookkeeping tool's contract read is a lookup too, so it presents as a read, not a command.
    expect(settle("memory", "ok", { contractRead: true })).toMatchObject({ presentation: { name: "Read", detail: "memory tool contract" }, action: "search" });
    // A full-form call with no arguments, and a refused or invalid call, keep their own presentation.
    expect(settle("search", "error").presentation).toEqual({ name: "Neutral", detail: "" });
    expect(settle("list", "ok").presentation).toEqual({ name: "Neutral", detail: "" });
  });

  it("settles a message that its recipient holds as waiting, with the line its result states", () => {
    const builder = new StructuredOutputBuilder();
    builder.pushStandaloneToolEntry({ kind: "tool", id: "message-1", name: "message_session", action: "ui_meta", presentation: { name: "Message to", detail: "3f2a-parent" }, timestamp: Date.now(), status: "pending" });
    resolveTrackedToolResult(builder, { kind: "standalone", toolName: "message_session", streamsInput: false, input: { to: "3f2a-parent" } }, "message-1", "ok", textContent("Held for 3f2a-parent."), { targetName: "Plan", statusMessage: "Held: nothing runs it now." });
    expect(toolBlock(builder)).toMatchObject({ status: "blocked", statusMessage: "Held: nothing runs it now.", presentation: { detail: "Plan" } });
  });

  it("keeps background shell management text out of the row until command output is recorded", () => {
    for (const output of [undefined, "command output\n"]) {
      const builder = new StructuredOutputBuilder();
      builder.pushStandaloneToolEntry({ kind: "tool", id: "bash-background", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "Run command" }, timestamp: Date.now(), status: "pending" });
      const agentResult = textContent("Process moved to background. Use process wait.");
      resolveTrackedToolResult(builder, { kind: "standalone", toolName: "bash", streamsInput: false }, "bash-background", "ok", agentResult, { background: true }, output);
      expect(toolBlock(builder).status).toBe("completed");
      expect(toolBlock(builder).content).toBe(output);
      expect(agentResult).toEqual(textContent("Process moved to background. Use process wait."));
    }
  });

  it("shows a curated memory failure without exposing recovery data", () => {
    const builder = new StructuredOutputBuilder();
    builder.pushStandaloneToolEntry({ kind: "tool", id: "memory-overflow", name: "memory", action: "ui_meta", presentation: { name: "Memory", detail: "Save preference" }, timestamp: Date.now(), status: "pending" });
    resolveTrackedToolResult(
      builder,
      { kind: "standalone", toolName: "memory", streamsInput: false },
      "memory-overflow",
      "error",
      textContent(JSON.stringify({ success: false, error: "Memory at 1,409/1,500 chars. Adding this entry (159 chars) would exceed the limit by 68 chars.", current_entries: ["Private memory."] })),
    );
    const tool = toolBlock(builder);
    if (tool.status !== "error") throw new Error("expected failed memory tool");
    expect(tool.errorMessage).toBe("Memory update exceeds the limit by 68 characters");
    expect(tool.content).toBeUndefined();
  });

  it("surfaces a clean auth explanation as the agent error detail, dropping the agent-instructional tail", () => {
    const builder = new StructuredOutputBuilder();
    const now = Date.now();
    builder.startAgent("agent-1", { containerKind: "subagent", label: "Explorer", description: "Trace tab bar rendering" }, now, "tu-agent-1");

    const rawText =
      "Subagent 'explorer' failed: Authentication failed: the OpenAI API key was rejected. " +
      "Provider response: 401 Incorrect API key provided. " +
      "The runner exited before producing a result; either retry with a tighter scope, do the work directly.";
    resolveTrackedToolResult(
      builder,
      { kind: "agent", agentId: "agent-1", spawnedAt: now, toolName: "subagent" },
      "toolu_agent",
      "error",
      textContent(rawText),
    );

    const block = agentBlock(builder);
    expect(block.status).toBe("error");
    if (block.status !== "error") return;
    expect(block.failure.message).toContain("API key was rejected");
    expect(block.failure.detail ?? "").not.toContain("Provider response");
    expect(block.failure.guidance).not.toContain("retry with a tighter scope");
  });

  it("surfaces the failure reason for non-auth agent failures, dropping the instructional tail", () => {
    const builder = new StructuredOutputBuilder();
    const now = Date.now();
    builder.startAgent("agent-1", { containerKind: "subagent", label: "Explorer", description: "Trace tab bar rendering" }, now, "tu-agent-1");

    resolveTrackedToolResult(
      builder,
      { kind: "agent", agentId: "agent-1", spawnedAt: now, toolName: "subagent" },
      "toolu_agent",
      "error",
      textContent("Subagent 'explorer' failed: rate limited. The runner exited before producing a result; either retry with a tighter scope."),
    );

    const block = agentBlock(builder);
    expect(block.status).toBe("error");
    if (block.status !== "error") return;
    expect(block.failure.title).toBe("Rate limited");
    expect(block.failure.guidance).not.toContain("The runner exited");
  });

  it("turns a provider billing failure into an actionable subagent error", () => {
    const builder = new StructuredOutputBuilder();
    const now = Date.now();
    builder.startAgent("agent-1", { containerKind: "subagent", label: "Design Reviewer", description: "Review provider settings UX" }, now, "tu-agent-1");

    resolveTrackedToolResult(
      builder,
      { kind: "agent", agentId: "agent-1", spawnedAt: now, toolName: "subagent" },
      "toolu_agent",
      "error",
      textContent(
        "Subagent 'reviewer-code-design' (Review provider settings UX) failed: Out of credits: 402 This request requires more credits, or fewer max_tokens. " +
        "You requested up to 128000 tokens, but can only afford 124062. To increase, visit https://openrouter.ai/settings/credits and add more credits. " +
        "The runner exited before producing a result; either retry with a tighter scope, do the work directly, or surface the failure to the user if it indicates a deeper problem.",
      ),
    );

    const block = agentBlock(builder);
    expect(block.status).toBe("error");
    if (block.status !== "error") return;
    expect(block.failure.title).toBe("Out of credits");
    expect(block.failure.guidance).toContain("/model");
    expect(block.failure.message).toContain("OpenRouter");
    expect(block.failure.message).toContain("128,000");
    expect(block.failure.detail).toContain("124,062");
  });

  it("shows the generic launch error without provider-specific advice", () => {
    const builder = new StructuredOutputBuilder();
    const now = Date.now();
    builder.startAgent("agent-1", { containerKind: "subagent", label: "Subagent", description: "Initializing…" }, now, "tu-agent-1");

    resolveTrackedToolResult(
      builder,
      { kind: "agent", agentId: "agent-1", spawnedAt: now, toolName: "subagent" },
      "toolu_agent",
      "error",
      textContent("subagent was called without a 'persona' string. Pick one of the registered agents: implementer."),
    );

    const block = agentBlock(builder);
    expect(block.status).toBe("error");
    if (block.status !== "error") return;
    expect(block.failure.message).toBe("Subagent was called without a 'persona' string");
    expect(block.failure.guidance).toBe("Send a message to retry.");
    expect(block.failure.action).toBeUndefined();
  });

  it("uses raw failure evidence when structured failure metadata is blank", () => {
    const builder = new StructuredOutputBuilder();
    const now = Date.now();
    builder.startAgent("agent-1", { containerKind: "subagent", label: "Subagent", description: "Review the change" }, now, "tu-agent-1");

    resolveTrackedToolResult(
      builder,
      { kind: "agent", agentId: "agent-1", spawnedAt: now, toolName: "subagent" },
      "toolu_agent",
      "error",
      textContent(formatToolInputProblems("subagent", ["The required parameter `kind` is missing"])),
      {
        agentFailure: {
          title: "Subagent failed",
          message: "",
          guidance: "Send a message to retry. If it fails again, run /model.",
        },
      },
    );

    const block = agentBlock(builder);
    expect(block.status).toBe("error");
    if (block.status !== "error") return;
    expect(block.failure).toEqual({
      title: "Subagent failed",
      message: "Invalid input: The required parameter `kind` is missing",
      guidance: "Correct the tool input and retry.",
    });
  });

  it("renders a cancelled agent as Canceled instead of an error", () => {
    const builder = new StructuredOutputBuilder();
    const now = Date.now();
    builder.startAgent("agent-1", { containerKind: "subagent", label: "Explorer", description: "Trace cancellation" }, now, "tu-agent-1");

    resolveTrackedToolResult(
      builder,
      { kind: "agent", agentId: "agent-1", spawnedAt: now, toolName: "subagent" },
      "toolu_agent",
      "cancelled",
      textContent("Subagent was canceled by the requesting agent."),
    );

    expect(agentBlock(builder)).toMatchObject({ status: "cancelled", description: "Trace cancellation" });
  });

  it("renders an agent a person stopped as stopped, not as an error or a completion", () => {
    const builder = new StructuredOutputBuilder();
    const now = Date.now();
    builder.startAgent("agent-1", { containerKind: "subagent", label: "Explorer", description: "Trace the stop" }, now, "tu-agent-1");

    resolveTrackedToolResult(
      builder,
      { kind: "agent", agentId: "agent-1", spawnedAt: now, toolName: "subagent" },
      "toolu_agent",
      "stopped",
      textContent("Subagent was stopped by the user."),
    );

    expect(agentBlock(builder)).toMatchObject({ status: "stopped", description: "Trace the stop" });
  });

  it("preserves a structured non-API provider failure", () => {
    const builder = new StructuredOutputBuilder();
    const now = Date.now();
    builder.startAgent("agent-1", { containerKind: "subagent", label: "Reviewer", description: "Review the change" }, now, "tu-agent-1");

    resolveTrackedToolResult(
      builder,
      { kind: "agent", agentId: "agent-1", spawnedAt: now, toolName: "subagent" },
      "toolu_agent",
      "error",
      textContent("Subagent 'reviewer' failed: Persistent provider overload after 10 recovery attempts: overloaded."),
      {
        agentFailure: {
          title: "Provider overloaded",
          message: "The model provider is temporarily overloaded. Nothing is wrong on your end.",
          guidance: "Send a message to retry, or switch models with /model.",
          detail: "Persistent provider overload after 10 recovery attempts: overloaded",
          action: { label: "Switch models", command: "/model" },
        },
      },
    );

    const block = agentBlock(builder);
    expect(block.status).toBe("error");
    if (block.status !== "error") return;
    expect(block.failure.title).toBe("Provider overloaded");
    expect(block.failure.message).toContain("Nothing is wrong on your end");
  });

  it.each([
    ["read", { displayContent: { text: "source text", startLine: 3 } }, "source text"],
    ["search", { displayContent: "search match" }, "search match"],
    ["list", undefined, "result"],
    ["skill", undefined, "result"],
    ["list_sessions", undefined, "result"],
    ["external_tool", undefined, "result"],
  ] as const)("shows the recorded display text for %s", (toolName, details, expected) => {
    const builder = new StructuredOutputBuilder();
    builder.pushStandaloneToolEntry({ kind: "tool", id: "call", name: toolName, action: getToolDisplay(toolName).action, presentation: { name: toolName, detail: "" }, timestamp: Date.now(), status: "pending" });
    resolveTrackedToolResult(builder, { kind: "standalone", toolName, streamsInput: false }, "call", "ok", textContent("result"), details);
    expect(toolBlock(builder).content).toBe(expected);
  });

  it("drops the delivery receipt from display content: it is turn metadata, not tool output", () => {
    const builder = new StructuredOutputBuilder();
    builder.pushStandaloneToolEntry({ kind: "tool", id: "toolu_bash", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "bun run lint" }, timestamp: Date.now(), status: "pending" });

    resolveTrackedToolResult(
      builder,
      { kind: "standalone", toolName: "bash", streamsInput: false },
      "toolu_bash",
      "ok",
      [
        { type: "text", text: "lint passed" },
        { type: "text", text: DELIVERY_CONFIRMATION },
      ],
      { exitCode: 0 },
    );

    const tool = toolBlock(builder);
    expect(tool.content).toBe("lint passed");
  });

  it("sanitizes ANSI escapes out of preserved result content once before it reaches the display block", () => {
    const builder = new StructuredOutputBuilder();
    builder.pushStandaloneToolEntry({ kind: "tool", id: "toolu_bash", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "make dbt-prod-state-local" }, timestamp: Date.now(), status: "pending" });
    // A result can be megabytes of text, so the finalized and the completed row share one sanitized body.
    const sanitize = spyOn(controlCharacters, "sanitizeExternalText");

    try {
      resolveTrackedToolResult(
        builder,
        { kind: "standalone", toolName: "bash", streamsInput: false },
        "toolu_bash",
        "ok",
        textContent("\u001b[0m03:36:30  Running with dbt=1.11.11\n\u001b[0m03:36:36  1 of 10 START \u001b[32m[RUN]\u001b[0m"),
        { exitCode: 0 },
      );
      expect(sanitize).toHaveBeenCalledTimes(1);
    } finally {
      sanitize.mockRestore();
    }

    const tool = toolBlock(builder);
    expect(tool.content).toBe("03:36:30  Running with dbt=1.11.11\n03:36:36  1 of 10 START [RUN]");
  });

  it("prefers the execution output tail for successful bash display content", () => {
    const builder = new StructuredOutputBuilder();
    builder.pushStandaloneToolEntry({ kind: "tool", id: "toolu_bash", name: "bash", action: "shell_exec", presentation: { name: "Bash", detail: "generate output" }, timestamp: Date.now(), status: "pending" });

    resolveTrackedToolResult(
      builder,
      { kind: "standalone", toolName: "bash", streamsInput: false },
      "toolu_bash",
      "ok",
      textContent("compressed model result"),
      { exitCode: 0 },
      "settled \u001b[32mexecution\u001b[0m tail",
    );

    const tool = toolBlock(builder);
    expect(tool.content).toBe("settled execution tail");
  });

  it("settles a blocked (wait-state) result as a blocked row plus an injected system message with the full text", () => {
    const builder = new StructuredOutputBuilder();
    builder.pushStandaloneToolEntry({ kind: "tool", id: "toolu_handoff", name: "handoff", action: "handoff_write", presentation: { name: "Handoff", detail: "" }, timestamp: Date.now(), status: "pending" });

    const message = "handoff blocked: owned background work is still running or its result has not been incorporated.\nStill running: verifier. End your turn and wait for it or stop it before handoff.";
    resolveTrackedToolResult(
      builder,
      { kind: "standalone", toolName: "handoff", streamsInput: false },
      "toolu_handoff",
      "blocked",
      textContent(message),
    );

    const blocks = builder.getBlocks();
    const tool = toolBlock(builder);
    expect(tool.status).toBe("blocked");
    if (tool.status !== "blocked") throw new Error("expected blocked tool");
    expect(tool.statusMessage).toBe("handoff blocked: owned background work is still running or its result has not been incorporated.");
    const notice = blocks[1];
    if (notice?.kind !== "userMessage") throw new Error("expected injected user message");
    expect(notice.injected).toBe(true);
    expect(notice.content).toBe(message);
  });

  it.each(["code", "recall"])("preserves %s result content before settling every ordinary terminal outcome", (toolName) => {
    for (const outcome of ["error", "blocked", "interrupted", "cancelled"] as const) {
      const builder = new StructuredOutputBuilder();
      const toolUseId = `toolu_${toolName}_${outcome}`;
      builder.pushStandaloneToolEntry({ kind: "tool", id: toolUseId, name: toolName, action: getToolDisplay(toolName).action, presentation: { name: toolName, detail: "" }, timestamp: Date.now(), status: "pending" });
      resolveTrackedToolResult(
        builder,
        { kind: "standalone", toolName, streamsInput: false },
        toolUseId,
        outcome,
        textContent(`exact ${outcome} result`),
      );
      expect(toolBlock(builder).content).toBe(`exact ${outcome} result`);
      // "cancelled" renders as an error row: the call produced no result.
      expect(toolBlock(builder).status).toBe(outcome === "error" || outcome === "cancelled" ? "error" : outcome);
    }
  });
});

describe("canonical mutation artifacts", () => {
  const EVIDENCE = {
    version: 2,
    manifest: { version: 1, root: "a".repeat(64), bytes: 20_000_000, entries: 5000 },
    applied: 5000, retainedFiles: 4999, omissions: 1, notApplied: 0, added: 0, modified: 5000, removed: 0,
    addedLines: 6000, removedLines: 4000, conflictMarkers: 0,
    samples: [{ kind: "applied", path: "/workspace/src/a.ts" }],
  } as const;

  it("projects bounded evidence without legacy patches, including failed settled prefixes", () => {
    for (const outcome of ["ok", "error", "interrupted"] as const) {
      const builder = new StructuredOutputBuilder();
      builder.pushStandaloneToolEntry({
        kind: "tool", id: "edit-evidence", name: "edit", action: "file_edit", presentation: { name: "Edit", detail: "src/a.ts" },
        timestamp: 1, status: "pending",
        proposedDiff: { files: [], unavailable: "malformed" },
      });
      resolveTrackedToolResult(builder, { kind: "standalone", toolName: "edit", streamsInput: false },
        "edit-evidence", outcome, textContent("settled"), { mutationEvidence: EVIDENCE, diff: "-secret\n+secret" });
      const tool = toolBlock(builder);
      expect(tool.mutationEvidence).toEqual({
        ...EVIDENCE, samples: [{ kind: "applied", path: "src/a.ts" }],
      });
      expect(Object.hasOwn(tool, "mutation")).toBe(false);
      expect(tool.diff).toBeUndefined();
      expect(tool.proposedDiff).toBeUndefined();
      expect(decodeRuntimeUiPatch(
        encodeRuntimeUiPatch(outputPatch(tool)))).toEqual(outputPatch(tool));
    }
  });

  it("accepts advisory previews and rejects oversized mutation samples", () => {
    const identity = { source: "edit", toolUseId: "sensitive" };
    expect(extractDisplayMeta({ diff: "-advice\n+proposal" }, identity)).toEqual({ diff: "-advice\n+proposal" });
    expect(() => extractDisplayMeta({ mutationEvidence: { ...EVIDENCE, samples: Array.from({ length: 4 }, () => EVIDENCE.samples[0]) } }, identity))
      .toThrow(/malformed mutationEvidence/);
  });

  it("keeps resolved skill scope beside mutation evidence on the completed row", () => {
    const builder = new StructuredOutputBuilder();
    builder.pushStandaloneToolEntry({ kind: "tool", id: "toolu_m", name: "skill_manage", action: "ui_meta", presentation: { name: "Save Skill", detail: "example" }, timestamp: Date.now(), status: "pending" });

    resolveTrackedToolResult(
      builder,
      { kind: "standalone", toolName: "skill_manage", streamsInput: false },
      "toolu_m",
      "ok",
      textContent("Skill saved. Reach: global."),
      { mutationEvidence: EVIDENCE, resultAction: "created" },
    );

    const tool = toolBlock(builder);
    expect(tool.status).toBe("completed");
    expect(tool.mutationEvidence).toEqual({ ...EVIDENCE, samples: [{ kind: "applied", path: "src/a.ts" }] });
    expect(tool.resultAction).toBe("created");
    expect(tool.content).toContain("Reach: global.");
    expect(tool.diff).toBeUndefined();
  });

  it("recognizes only the canonical artifact contract, and refuses a present shape that is not it", () => {
    const identity = { source: "skill_manage", toolUseId: "toolu_m" } as const;
    expect(extractDisplayMeta({ mutationEvidence: EVIDENCE }, identity).mutationEvidence).toEqual(EVIDENCE);
    // Absent is ordinary: most results publish no artifact at all.
    expect(extractDisplayMeta({ diff: "-a\n+b" }, identity).mutationEvidence).toBeUndefined();
    expect(extractDisplayMeta({}, identity).mutationEvidence).toBeUndefined();
    // Present but not the contract: a producer defect, named rather than dropped.
    for (const malformed of [{ ...EVIDENCE, version: 1 }, { manifest: EVIDENCE.manifest }, "a diff", null]) {
      expect(() => extractDisplayMeta({ mutationEvidence: malformed }, identity)).toThrow(/malformed mutationEvidence in skill_manage result details for toolu_m/);
    }
    expect(extractDisplayMeta({ resultAction: "invented" }, identity).resultAction).toBeUndefined();
  });

  it("uses the canonical mutation instead of a sensitive legacy diff", () => {
    const mutationEvidence = { ...EVIDENCE, applied: 0, retainedFiles: 0, omissions: 1, unknownChanges: 1, samples: [] };
    const meta = extractDisplayMeta({
      files: [{ path: ".env", diff: "-API_KEY=old\n+API_KEY=new", filetype: "text" }],
      mutationEvidence,
    }, { source: "edit", toolUseId: "toolu_sensitive" });

    expect(meta).toEqual({ mutationEvidence });
  });

  it("replaces an input-derived preview when successful details carry a verified mutation", () => {
    const builder = new StructuredOutputBuilder();
    builder.pushStandaloneToolEntry({
      kind: "tool",
      id: "toolu_verified",
      name: "edit", action: "file_edit",
      presentation: { name: "Edit", detail: "src/a.ts" },
      timestamp: Date.now(),
      status: "pending",
      diff: "-unverified\n+preview",
      filetype: "diff",
    });

    resolveTrackedToolResult(
      builder,
      { kind: "standalone", toolName: "edit", streamsInput: false },
      "toolu_verified",
      "ok",
      textContent("done"),
      { mutationEvidence: EVIDENCE },
    );

    const tool = toolBlock(builder);
    expect(tool).toEqual(expect.objectContaining({
      status: "completed",
      mutationEvidence: { ...EVIDENCE, samples: [{ kind: "applied", path: "src/a.ts" }] },
    }));
    expect(tool.diff).toBeUndefined();
    expect(tool.filetype).toBeUndefined();
    expect(tool.presentation).toEqual({ name: "Edit", detail: "src/a.ts" });
    expect(Object.hasOwn(tool, "diff")).toBe(false);
    expect(Object.hasOwn(tool, "filetype")).toBe(false);

    const patch = outputPatch(tool);
    expect(encodeRuntimeUiPatch(patch)).toEqual(patch);
  });

  it("keeps the legacy per-file diff of an edit alongside an artifact-free result", () => {
    const meta = extractDisplayMeta({ files: [{ path: "src/a.ts", diff: "-a\n+b", filetype: "typescript" }] }, { source: "edit", toolUseId: "toolu_e" });
    expect(meta).toEqual({ diff: "-a\n+b", filetype: "typescript" });
  });
});
