import { describe, expect, it } from "bun:test";

import {
  deliveredHandoffResult,
  failedRunResult,
  resolveSubagentResult,
  type SubagentResultContext,
} from "../../../../../src/orchestration/modules/subagents/execution/result/result-resolver.js";
import { createSubagentStats } from "../../../../../src/orchestration/modules/subagents/execution/result/stream-filter.js";
import { createSubagentTurnLog } from "../../../../../src/orchestration/modules/subagents/execution/result/work-log.js";
import type { AgentRunResult } from "../../../../../src/orchestration/agent-runtime/types.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();
const CAP = 2_000;

function baseCtx(overrides: Partial<SubagentResultContext> = {}): SubagentResultContext {
  return {
    agentType: "general-purpose",
    childRunId: "run1",
    childSessionId: "child-session-1",
    toolUseId: undefined,
    descriptionText: "do a thing",
    maxTurns: 10,
    end: { kind: "open" },
    textState: { finalAssistantText: "" },
    modelRequestId: undefined,
    parentToolUseId: undefined,
    stats: createSubagentStats(),
    turnLog: createSubagentTurnLog(),
    budget: { cap: CAP, executionCwd: "/scratch/project", projectRoot: "/scratch/project", artifactScopeId: "session-1", agentType: "general-purpose" },
    ...overrides,
  };
}

describe("resolveSubagentResult — status derives from the typed result, not prose", () => {
  it("marks a structurally-successful run completed even when its text mentions error codes", async () => {
    // Regression: the old heuristic regex-scanned the assistant prose and
    // false-flagged legitimate text like "404" as an API error -> failed.
    const result: AgentRunResult = { servedRequests: 0, durationMs: 5, terminal: { kind: "completed" } };
    const ctx = baseCtx({ textState: { finalAssistantText: "Fixed the 404 handler and added a rate_limit test." } });
    ctx.turnLog.recordToolUse("test", "bash", { summary: "Run tests" });
    const out = await resolveSubagentResult(result, ctx);
    expect(out.status).toBe("completed");
    expect(out.content).toContain("Fixed the 404 handler");
    expect(out.content).not.toContain("Tool calls:");
  });

  it("returns a captured handoff as the same pretty JSON the parent previously read from disk", async () => {
    const result: AgentRunResult = { servedRequests: 0, durationMs: 5, terminal: { kind: "completed" } };
    const out = await resolveSubagentResult(
      result,
      baseCtx({ end: { kind: "handed_off", payload: { summary: "done", files_modified: ["src/app.ts"] } } }),
    );
    expect(out.status).toBe("completed");
    expect(out.content).toBe(JSON.stringify({ summary: "done", files_modified: ["src/app.ts"] }, null, 2));
  });

  it("reports a budget-capped run with a handoff as partial, not completed", async () => {
    // Five children hitting maxTurns must not read as five completions: the
    // status is the parent's only runtime signal that the work stopped early.
    const result: AgentRunResult = { servedRequests: 0, durationMs: 5, terminal: { kind: "budget_exhausted" } };
    const out = await resolveSubagentResult(
      result,
      baseCtx({ end: { kind: "handed_off", payload: { summary: "half done; the second file is not done" } } }),
    );
    expect(out.status).toBe("partial");
    expect(out.content).toBe(JSON.stringify({ summary: "half done; the second file is not done" }, null, 2));
  });

  it("returns a handoff in the shape before blocker retirement unchanged, blockers included", async () => {
    // The subagent handoff schema no longer names `blockers`, but it admits
    // extra keys, and the parent reads the result as text. A child on an
    // earlier prompt that still sends `blockers` loses nothing.
    const legacy = { summary: "stopped", files_modified: [], blockers: ["the credential is missing"] };
    const result: AgentRunResult = { servedRequests: 0, durationMs: 5, terminal: { kind: "completed" } };
    const out = await resolveSubagentResult(result, baseCtx({ end: { kind: "handed_off", payload: legacy } }));
    expect(out.status).toBe("completed");
    expect(out.content).toContain("the credential is missing");
  });

  it("reports a budget-capped run with text as partial and leaves the text unprefixed", async () => {
    const result: AgentRunResult = { servedRequests: 0, durationMs: 5, terminal: { kind: "budget_exhausted" } };
    const out = await resolveSubagentResult(result, baseCtx({ textState: { finalAssistantText: "Got as far as the parser." } }));
    expect(out.status).toBe("partial");
    expect(out.content).toBe("Got as far as the parser.");
  });

  it("reports a budget-capped run without a handoff or text as partial and names the turn budget", async () => {
    const result: AgentRunResult = { servedRequests: 0, durationMs: 5, terminal: { kind: "budget_exhausted" } };
    const ctx = baseCtx();
    ctx.turnLog.recordToolUse("test", "bash", { summary: "Run tests" });
    ctx.turnLog.recordToolResult("test", "error");
    const out = await resolveSubagentResult(result, ctx);
    expect(out.status).toBe("partial");
    expect(out.content).toBe("Subagent 'general-purpose' (do a thing) reached its turn budget (10 LLM calls) before it wrote a result.\n\nTool calls:\n- bash (error): Run tests");
  });

  it("reports a literal path when the child ran tools but returned no answer", async () => {
    const ctx = baseCtx();
    ctx.turnLog.recordToolUse("read", "read", { path: "two  spaces.ts" });
    ctx.turnLog.recordToolResult("read", "ok");
    const out = await resolveSubagentResult({ servedRequests: 1, durationMs: 5, terminal: { kind: "completed" } }, ctx);
    expect(out.status).toBe("failed");
    expect(out.content).toContain("ended without producing text output or a handoff");
    expect(out.content).toContain('read (done): "two  spaces.ts"');
  });

  it("cuts a text result over the cap and names the file that keeps it whole, and no tool to read it with", async () => {
    const dir = temporaryDirectory("flywheel-result-resolver-");
    const result: AgentRunResult = { servedRequests: 0, durationMs: 5, terminal: { kind: "completed" } };
    const text = `Opening conclusion.\n${"detail ".repeat(2_000)}\nClosing outcome.`;
    const out = await resolveSubagentResult(result, baseCtx({
      textState: { finalAssistantText: text },
      budget: { cap: CAP, executionCwd: dir, projectRoot: dir, artifactScopeId: "session-1", agentType: "general-purpose" },
    }));
    expect(out.status).toBe("completed");
    expect(out.content.length).toBeLessThanOrEqual(CAP);
    expect(out.content).toStartWith("Opening conclusion.");
    expect(out.content).toContain("Closing outcome.");
    // The parent can read a delayed result after its tools changed, such as after it lost search, so the notice
    // names the file alone.
    expect(out.content).toMatch(/\[Full output saved to \.flywheel\/agent-outputs\/session-1\/subagent-general-purpose_[^;\]]+\]$/);
  });

  it("bounds a failed run's work summary within the cap", async () => {
    const dir = temporaryDirectory("flywheel-result-resolver-");
    const turnLog = createSubagentTurnLog();
    for (let index = 0; index < 12; index++) {
      turnLog.recordToolUse(String(index), "read", { path: `a.ts${"a\u0301\u0302".repeat(80)}` });
      turnLog.recordToolResult(String(index), "ok");
    }
    const out = await failedRunResult(new Error("owner closed"), "run", baseCtx({
      turnLog,
      budget: { cap: CAP, executionCwd: dir, projectRoot: dir, artifactScopeId: "session-1", agentType: "general-purpose" },
    }));
    expect(out.status).toBe("failed");
    expect(out.content).toStartWith("Subagent 'general-purpose' (do a thing) failed mid-run: owner closed.");
    expect(out.content).toContain("read (done): a.ts");
    expect(out.content.length).toBeLessThanOrEqual(CAP);
  });

  it("completes a run whose handoff correction ran out with its last handoff, led by the problems that remain", async () => {
    const dir = temporaryDirectory("flywheel-result-resolver-");
    const out = await deliveredHandoffResult(
      { payload: { summary: "Found the cause." }, issues: [{ path: "summary", message: "holds collapsed tool-call markup (`</summary>`)" }] },
      baseCtx({ budget: { cap: CAP, executionCwd: dir, projectRoot: dir, artifactScopeId: "session-1", agentType: "general-purpose" } }),
    );
    expect(out.status).toBe("completed");
    expect(out.content).toStartWith("This handoff did not pass its contract after the subagent's last correction, so it is delivered as the subagent last sent it. Problems that remain:\n- summary: holds collapsed tool-call markup (`</summary>`)\n\n");
    expect(out.content).toContain("Found the cause.");
  });

  it("marks a run failed when the typed result carries a failure", async () => {
    const result: AgentRunResult = { servedRequests: 0, durationMs: 5, terminal: { kind: "api_error", message: "boom", recovery: { kind: "none" } } };
    const out = await resolveSubagentResult(result, baseCtx({ textState: { finalAssistantText: "irrelevant" } }));
    expect(out.status).toBe("failed");
  });

  it("returns failure details without retry advice", async () => {
    const cases = [
      { kind: "api_overloaded", message: "persistent overload" },
      { kind: "transient_disconnect", message: "socket reset" },
      { kind: "stream_stalled", message: "no progress", attribution: { kind: "unattributed" } },
      { kind: "api_error", message: "request failed", recovery: { kind: "none" } },
    ] satisfies ReadonlyArray<AgentRunResult["terminal"]>;

    for (const terminal of cases) {
      const result = await resolveSubagentResult(
        { servedRequests: 0, durationMs: 5, terminal },
        baseCtx({
          toolUseId: `tool-${terminal.kind}`,
          model: "review-model",
        }),
      );
      expect(result.status).toBe("failed");
      expect(result.content).toContain(terminal.message);
      expect(result.content).not.toMatch(/\bretry\b|re-dispatch|dispatch one|different provider/);
    }
  });

  it("resolves a person's Stop as stopped, naming who stopped it, without an agent failure", async () => {
    const out = await resolveSubagentResult(
      { servedRequests: 0, durationMs: 5, terminal: { kind: "aborted" } },
      baseCtx({
        end: { kind: "stopped", by: "user" },
        toolUseId: "tool-stopped",
      }),
    );

    expect(out).toMatchObject({ status: "stopped", content: expect.stringContaining("was canceled by the person. It is final and cannot resume. Do not redo its work unless the person asks.") });
    expect(out).not.toHaveProperty("modelFailure");
  });

  it("resolves an agent-requested abort as cancellation without an agent failure", async () => {
    const out = await resolveSubagentResult(
      { servedRequests: 0, durationMs: 5, terminal: { kind: "aborted" } },
      baseCtx({
        end: { kind: "stopped", by: "agent" },
        toolUseId: "tool-cancelled",
      }),
    );

    expect(out).toMatchObject({ status: "cancelled", content: expect.stringContaining("was canceled") });
  });
});
