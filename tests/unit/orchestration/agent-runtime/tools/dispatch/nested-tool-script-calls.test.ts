import { describe, expect, it, spyOn } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Effect } from "effect";
import { asRecord } from "../../../../../../src/infra/guards/record.js";
import type { EventPayload } from "../../../../../../src/infra/substrate/store/event-store-types.js";
import type { GitAiAttributionService } from "../../../../../../src/orchestration/agent-runtime/git-ai-attribution-service.js";
import { FUNCTION_TOOL_PRESENTATION } from "../../../../../../src/orchestration/agent-runtime/llm/types.js";
import { stableSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { resolveModelInteractionProfile } from "../../../../../../src/orchestration/agent-runtime/request/prompt/model-interaction-profile.js";
import { createRequestToolSurface } from "../../../../../../src/orchestration/agent-runtime/request/request-tool-surface.js";
import { advertisedBashTool } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { createNestedToolDispatchBatch, createNestedToolFactPublisher } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js";
import { createToolConcurrencyGate } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js";
import { callerToolGrant } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js";
import type { ExecutionWhitelist } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-policy.js";
import { settleFileMutationArtifact } from "../../../../../../src/orchestration/agent-runtime/tools/edit/file-mutation-artifact.js";
import { textCodeModeOutput, type RuntimeTool, type ToolAttributionIdentity, type ToolResult } from "../../../../../../src/orchestration/agent-runtime/tools/types.js";
import * as sessionArtifacts from "../../../../../../src/orchestration/session/persistence/storage/session-artifacts.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { codeModeRuntimeOver, codeModeServices } from "../../../../../helpers/code-mode-worker.js";
import { plannedRequest, RequestToolMap, testCapabilityModules, testKernelToolDeps, testRuntimeConfigCapture } from "../../../../../helpers/request-tool-surface.js";
import { eventPublisher, factRecordingWriter, nestedContext, nestedTool } from "./_nested-tool-dispatch-fixtures.js";
import { plan } from "./_planner-fixtures.js";

describe("script calls of direct tools", () => {
  const directory = temporaryDirectories();
  const codeService = codeModeServices();

  /** A bash whose execution returns `result`, with the shipped script transport. */
  function bashReturning(result: ToolResult, policy?: RuntimeTool["executionPolicy"]): RuntimeTool {
    return { ...advertisedBashTool(), execute: async () => result, ...(policy ? { executionPolicy: policy } : {}) };
  }

  /** A direct tool without an output type, which the script calls by the name `bash`. */
  function textTool(execute: RuntimeTool["execute"]): RuntimeTool {
    return { ...nestedTool("bash", execute), inputSchema: { type: "object", properties: { command: { type: "string" } } }, codeMode: "shared", codeModeOutput: textCodeModeOutput };
  }

  async function scriptValue(bash: RuntimeTool, root: string, options: { readonly results?: ToolResult[]; readonly whitelist?: ExecutionWhitelist } = {}) {
    const batch = createNestedToolDispatchBatch({
      executionAdmission: () => ({ ok: true }), tools: new RequestToolMap([["bash", bash]]),
      context: { ...nestedContext(), projectRoot: root, executionCwd: root }, gate: createToolConcurrencyGate(10), parentToolUseId: "outer",
      publisher: { ...eventPublisher([]), result: (_call, result) => { options.results?.push(result); } },
      ...(options.whitelist ? { executionWhitelist: options.whitelist } : {}),
    });
    const { result, tool: resolved } = await Effect.runPromise(batch.execute("bash", { command: "make" }));
    await Effect.runPromise(batch.close());
    const encoded = resolved!.codeModeOutput!.encode(result); // SAFETY: bash resolves, and its definition carries the transport.
    if (encoded.script !== "json") return { kind: encoded.script, text: encoded.content };
    const value: unknown = JSON.parse(encoded.content);
    return { kind: "value" as const, value };
  }

  it("resolves a command to its exit as data, also when it failed or left for the background", async () => {
    const root = directory("script-bash-");
    const failed = bashReturning({ content: "boom\n[exit code: 2 in 1.2s]", outcome: "ok", details: { background: false, exitCode: 2, durationMs: 1_234 }, commandOutput: { output: "boom" } });
    expect(await scriptValue(failed, root)).toEqual({ kind: "value", value: { output: "boom", truncated: false, exit_code: 2, wall_time_seconds: 1.2 } });
    const timedOut = bashReturning({ content: "[Command timed out after 1s; killed]\n[exit code: 124]", outcome: "error", details: { background: false, exitCode: 124, durationMs: 1_000 }, commandOutput: { output: "[Command timed out after 1s; killed]" } });
    expect(await scriptValue(timedOut, root)).toMatchObject({ kind: "value", value: { exit_code: 124 } });
    const managed = bashReturning({ content: "Moved to managed work.", outcome: "ok", details: { background: true, releaseReason: "runtime_cap", durationMs: 240_000 } });
    expect(await scriptValue(managed, root)).toEqual({ kind: "value", value: { output: "Moved to managed work.", truncated: false, background: true, wall_time_seconds: 240 } });
  });

  it("rejects a call that ran no command, whatever refused it", async () => {
    const root = directory("script-bash-");
    let executions = 0;
    const counted = (result: ToolResult, policy?: RuntimeTool["executionPolicy"]) => ({ ...bashReturning(result, policy), execute: async () => { executions += 1; return result; } });
    const ran: ToolResult = { content: "ran\n[exit code: 0]", outcome: "ok", details: { background: false, exitCode: 0, durationMs: 1 } };
    expect(await scriptValue(counted(ran, async () => "Refused: this command deletes the project."), root)).toEqual({ kind: "reject", text: "Refused: this command deletes the project." });
    expect(await scriptValue(counted(ran), root, { whitelist: { tools: new Set(), deniedReason: () => "bash is not granted" } })).toEqual({ kind: "reject", text: "bash is not granted" });
    expect(await scriptValue(counted({ content: "Error: 'persist_after_exit=true' requires 'background=true'", outcome: "error" }), root)).toEqual({ kind: "reject", text: "Error: 'persist_after_exit=true' requires 'background=true'" });
    expect(executions).toBe(1);
  });

  it("saves the output a command dropped through the tool-output boundary, and records where", async () => {
    const root = directory("script-bash-");
    const results: ToolResult[] = [];
    const full = Array.from({ length: 50 }, (_, index) => `test ${index} passed`).join("\n");
    const compressed = bashReturning({ content: "50 tests passed\n[exit code: 0]", fullContent: full, outcome: "ok", details: { background: false, exitCode: 0, durationMs: 10 }, commandOutput: { output: "50 tests passed" } });
    const script = await scriptValue(compressed, root, { results });
    expect(script).toMatchObject({ kind: "value", value: { output: "50 tests passed", truncated: true, exit_code: 0 } });
    const path = String(asRecord("value" in script ? script.value : undefined)?.full_output_path);
    expect(path.startsWith(join(root, ".flywheel", "agent-outputs"))).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(full);
    // The transcript row reads what a direct call's would: the kept text and the boundary's notice.
    expect(results).toHaveLength(1);
    expect(results[0]?.content).toEqual([{ type: "text", text: expect.stringMatching(/^50 tests passed\n\[exit code: 0\]\n\[Full output saved to .+\]$/) }]);
    expect(results[0]?.retainedFullContent).toEqual({ path, bytes: Buffer.byteLength(full), sha256: new Bun.CryptoHasher("sha256").update(full).digest("hex") });
  });

  it("records a dropped output's recovery in the durable result fact", async () => {
    const root = directory("script-bash-");
    const facts: Array<{ readonly type: string; readonly payload: EventPayload }> = [];
    const durableContext = { ...nestedContext(), projectRoot: root, executionCwd: root, sessionEventWriter: factRecordingWriter(facts) };
    const full = Array.from({ length: 50 }, (_, index) => `test ${index} passed`).join("\n");
    const compressed = bashReturning({ content: "50 tests passed\n[exit code: 0]", fullContent: full, outcome: "ok", details: { background: false, exitCode: 0, durationMs: 10 }, commandOutput: { output: "50 tests passed" } });
    const batch = createNestedToolDispatchBatch({
      executionAdmission: () => ({ ok: true }), tools: new RequestToolMap([["bash", compressed]]),
      context: durableContext, gate: createToolConcurrencyGate(10), parentToolUseId: "outer", modelRequestId: "request", publisher: createNestedToolFactPublisher(durableContext),
    });
    expect((await Effect.runPromise(batch.execute("bash", { command: "make" }))).result.outcome).toBe("ok");
    await Effect.runPromise(batch.close());

    const recorded = facts.find((fact) => fact.type === "tool.result.recorded")?.payload;
    const path = asRecord(recorded)?.fullContentPath;
    expect(recorded).toMatchObject({
      outcome: "ok",
      contentTruncated: true,
      originalContentBytes: Buffer.byteLength(full),
      originalContentSha256: new Bun.CryptoHasher("sha256").update(full).digest("hex"),
      semanticOutputTruncated: true,
    });
    expect(typeof path === "string" && readFileSync(path, "utf8")).toBe(full);
  });

  // The machine refuses the write as a read-only mount does. A read-only directory mode would state the same premise
  // only on POSIX, because Windows does not enforce directory modes.
  it("states that a dropped output was not saved when the boundary could not save it", async () => {
    const root = directory("script-bash-");
    const refused = spyOn(sessionArtifacts, "writeArtifactBreadcrumb").mockImplementation(() => {
      throw Object.assign(new Error("EROFS: read-only file system"), { code: "EROFS" });
    });
    try {
      const compressed = bashReturning({ content: "ok\n[exit code: 0]", fullContent: "ok\nmore", outcome: "ok", details: { background: false, exitCode: 0, durationMs: 1 }, commandOutput: { output: "ok" } });
      expect(await scriptValue(compressed, root)).toEqual({ kind: "value", value: { output: "ok", truncated: true, full_output_error: "The full output could not be saved to disk.", exit_code: 0, wall_time_seconds: 0 } });
      const search = textTool(async () => ({ content: "first match", fullContent: "first match\nsecond match", outcome: "ok" }));
      expect(await scriptValue(search, root)).toEqual({ kind: "text", text: "first match\n[Output was truncated and the full output could not be saved to disk]" });
    } finally {
      refused.mockRestore();
    }
  });

  it("resolves a tool without an output type to its text, and rejects its failure with that text", async () => {
    const root = directory("script-text-");
    const ok = textTool(async () => ({ content: "1|line", outcome: "ok" }));
    expect(await scriptValue(ok, root)).toEqual({ kind: "text", text: "1|line" });
    const missing: RuntimeTool = { ...ok, execute: async () => ({ content: "File not found: a.ts", outcome: "error" }) };
    expect(await scriptValue(missing, root)).toEqual({ kind: "reject", text: "File not found: a.ts" });
  });

  it("admits a structured edit to the nested path gate but never stamps or advertises it as a direct patch-profile call", async () => {
    const model = "gpt-6.3-astra";
    const profile = resolveModelInteractionProfile(model, "openai");
    const kernel = testKernelToolDeps({ fileEditContract: profile.fileEditContract });
    const planned = await plan(kernel, [["code-mode", codeModeRuntimeOver(codeService())]]);
    const owner = await createRequestToolSurface(() => plannedRequest(planned, kernel), testCapabilityModules, testRuntimeConfigCapture);
    const surface = await owner.resolve();
    await surface.prepareStablePrompt(() => stableSystemPrompt("prompt"), profile);
    const attempt = surface.prepareAttempt({ model, toolPresentation: FUNCTION_TOOL_PRESENTATION });
    const audited = attempt.auditTools.map((tool) => tool.registrationId);
    expect(audited).toContain("apply_patch");
    expect(audited).not.toContain("edit");
    expect(surface.registrationIds.has("edit")).toBe(false);
    expect(surface.historicalRegistrationId("edit", model, "openai")).toBeUndefined();
    expect(surface.usableToolNames.has("edit")).toBe(true);
    const root = realpathSync.native(directory("nested-edit-"));
    const context = { ...nestedContext(), projectRoot: root, executionCwd: root };
    const calls: string[] = [];
    context.createNestedToolDispatchBatch = (options) => createNestedToolDispatchBatch({
      ...options, context, gate: createToolConcurrencyGate(1), publisher: eventPublisher(calls), executionAdmission: surface.executionAdmission,
      toolExecutionGate: ({ tool, preparedReservedPaths }) => ({ kind: "veto", reason: `Veto: ${tool} on ${preparedReservedPaths.join(", ")}` }),
    });
    const input = { input: 'return await tools.edit({path: "a.ts", edits: [{old_string: "a", new_string: "b"}]})' };
    const result = await surface.tools.get("code")?.execute(input, context);
    expect(result?.outcome).toBe("error");
    expect(result?.content).toContain(`Veto: edit on ${join(root, "a.ts")}`);
    expect(calls).toEqual([`input:${context.toolUseId}#1`, `result:${context.toolUseId}#1:error`]);

    const denied = await plan({ ...kernel, treeHosted: true }, [["code-mode", codeModeRuntimeOver(codeService())]], { granted: callerToolGrant(["code", "read"]) });
    const restricted = await (await createRequestToolSurface(() => plannedRequest(denied, kernel), testCapabilityModules, testRuntimeConfigCapture)).resolve();
    const gated: string[] = [];
    context.createNestedToolDispatchBatch = (options) => createNestedToolDispatchBatch({
      ...options, context, gate: createToolConcurrencyGate(1), publisher: eventPublisher([]), executionAdmission: restricted.executionAdmission,
      toolExecutionGate: ({ tool }) => { gated.push(tool); return { kind: "allow" }; },
    });
    expect((await restricted.tools.get("code")?.execute(input, context))?.content).toContain("not granted");
    expect(gated).toEqual([]);
  });

  it("offers a script's file edit to Git AI attribution once, under the nested call", async () => {
    const offered: Array<Parameters<GitAiAttributionService["direct"]>[0]> = [];
    const service: GitAiAttributionService = {
      canonicalRepositoryRoot: "/scratch/repository",
      status: () => ({ kind: "available" }),
      subscribe: () => () => {},
      checkAvailability: async () => ({ kind: "available" }),
      registerRequest: (registration) => registration,
      direct: (operation) => { offered.push(operation); },
      dispose: async () => {},
    };
    const identity: ToolAttributionIdentity = { service, repositoryRoot: "/scratch/repository", requestId: "request-1", profileId: "work", enabled: true, conversationId: "conversation-1", model: "model-1", transcriptBytes: 0, transcript: () => ({ messages: [] }) };
    const ids: string[] = [];
    const edit = nestedTool("edit", async (_input, ctx) => {
      ids.push(ctx.toolUseId);
      settleFileMutationArtifact(ctx, { path: "/scratch/repository/a.ts", beforeContent: "a", afterContent: "b" });
      return { content: "edited", outcome: "ok" };
    });
    const batch = createNestedToolDispatchBatch({
      executionAdmission: () => ({ ok: true }), tools: new RequestToolMap([["edit", edit]]),
      context: { ...nestedContext(), gitAiAttribution: service, attributionIdentity: identity }, gate: createToolConcurrencyGate(10),
      parentToolUseId: "outer", publisher: eventPublisher([]),
    });
    await Effect.runPromise(batch.execute("edit", {}));
    await Effect.runPromise(batch.close());
    expect(ids).toEqual(["outer#1"]);
    expect(offered).toEqual([{ identity, files: [{ path: "/scratch/repository/a.ts", beforeContent: "a", afterContent: "b" }] }]);
  });
});
