import { createNestedToolDispatchBatch } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js";
import { createToolConcurrencyGate } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js";
import { boundedStringCodeModeOutput, type BoundedStringCodeModeOutput, type RuntimeTool } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import type { CodeModeLimits } from "../../../../../src/orchestration/modules/code-mode/limits.js";
import { codeModeServices, codeToolOver } from "../../../../helpers/code-mode-worker.js";
import { dispatchedToolContext } from "../../../../helpers/dispatched-tool-context.js";
import { projectFolders } from "../../../../helpers/directories.js";

/** A code-only tool that resolves to its result envelope. */
export function runtimeTool(name: string, execute: RuntimeTool["execute"], inputSchema: RuntimeTool["inputSchema"] = { type: "object", properties: {}, additionalProperties: false }): RuntimeTool {
  return {
    name,
    action: "file_read",
    description: `${name} fixture`,
    inputSchema,
    codeMode: "exclusive",
    codeModeOutput: boundedStringCodeModeOutput,
    isConcurrencySafe: true,
    execute,
  };
}

/** A direct tool, which a script's call resolves to its value and rejects on failure. */
export function sharedTool(name: string, execute: RuntimeTool["execute"], codeModeOutput?: BoundedStringCodeModeOutput): RuntimeTool {
  return { ...runtimeTool(name, execute), codeMode: undefined, codeModeOutput };
}

/** The Code Mode services of one test file, disposed after each case, and the `code` tool fixture over them.
 *  Call it once at the top level of a test file: it registers the disposal hooks of that file. */
export function codeToolFixtures() {
  const codeModeService = codeModeServices();

  /** The `code` tool over `tools`, with a context whose nested calls record `<kind>:<toolUseId>` facts and whose
   *  live output collects in `outputs`. */
  function fixture(tools: RuntimeTool[], limits: Partial<CodeModeLimits> = {}, service = codeModeService({ limits }), holdMs?: number) {
    const eligibleTools = new Map(tools.map((tool) => [tool.name, tool]));
    const facts: string[] = [];
    const outputs: string[] = [];
    const base = dispatchedToolContext({
      executionCwd: process.cwd(),
      userDataRoot: "/scratch/test-account", ...projectFolders(process.cwd()),
      artifactScopeId: "session",
      retrievalSessionId: "session",
      sessionId: "session",
      toolUseId: "outer",
      onExecutionOutput: (output) => outputs.push(output),
    });
    base.createNestedToolDispatchBatch = (options) => createNestedToolDispatchBatch({
      ...options,
      executionAdmission: () => ({ ok: true }),
      context: base,
      gate: createToolConcurrencyGate(10),
      publisher: {
        input: (call) => { facts.push(`input:${call.id}`); },
        validation: (call) => { facts.push(`validation:${call.id}`); },
        output: (call) => { facts.push(`output:${call.id}`); },
        result: (call, result) => { facts.push(`result:${call.id}:${result.outcome}`); },
      },
    });
    return { tool: codeToolOver(eligibleTools, service, undefined, holdMs), context: base, facts, outputs };
  }

  return { codeModeService, fixture };
}
