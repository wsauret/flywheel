import { describe, expect, it } from "bun:test";
import { composeModuleRuntimes, NO_MODULE_RUNTIMES } from "../../../../../src/infra/definitions/modules/module-runtime.js";
import type { ModuleId } from "../../../../../src/protocol/runtime/module-ids.js";
import { createRequestToolSurface } from "../../../../../src/orchestration/agent-runtime/request/request-tool-surface.js";
import { createNestedToolDispatchBatch } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js";
import { createToolConcurrencyGate } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js";
import { callerToolGrant, planToolExposure } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js";
import { composeFirstPartyModules } from "../../../../../src/orchestration/module-contract/module-composition.js";
import type { McpToolHit } from "../../../../../src/orchestration/modules/mcp/connection.js";
import type { McpPorts } from "../../../../../src/orchestration/modules/mcp/manager-types.js";
import { codeModeRuntimeOver, InProcessInvocationWorker, workerLog } from "../../../../helpers/code-mode-worker.js";
import { mcpRuntimeOver } from "../../../../helpers/mcp.js";
import { testCapabilityModules, testKernelToolDeps, testRuntimeConfigCapture, plannedRequest } from "../../../../helpers/request-tool-surface.js";
import { dispatchedToolContext } from "../../../../helpers/dispatched-tool-context.js";
import { codeToolFixtures } from "./_code-tool-fixtures.js";

const { codeModeService, fixture } = codeToolFixtures();
const hit: McpToolHit = { server: "work", name: "lookup", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };

/** Ports whose server is in one state: ready answers the call, the others refuse the way the manager does. */
function ports(state: "ready" | "needs_auth" | "failed" = "ready"): McpPorts {
  return {
    servers: () => [hit.server],
    tools: () => [hit],
    call: async ({ signal, onProgress }) => {
      if (state === "needs_auth") throw new Error("MCP server 'work' needs authentication; ask the user to run /mcp and reauthenticate it");
      if (state === "failed") throw new Error("MCP server 'work' failed to connect; ask the user to run /mcp and reconnect it");
      expect(signal).toBeDefined();
      onProgress?.({ progress: 1, total: 2, message: "working" });
      return { content: [{ type: "text", text: "mcp-result" }], isError: false };
    },
    toolsGeneration: () => 0,
  };
}

function plan(mcp: McpPorts | undefined) {
  return planToolExposure({
    kernel: testKernelToolDeps({ userDataRoot: process.cwd() }),
    modules: mcp ? composeModuleRuntimes([["mcp", mcpRuntimeOver(mcp)], ["code-mode", codeModeRuntimeOver(codeModeService())]]) : NO_MODULE_RUNTIMES,
  });
}

/** The planned `code` tool of one request over `mcp`, with the request's real admission and a context that records
 *  nested output. */
async function codeRequest(mcp: McpPorts) {
  const planned = await plan(mcp);
  const code = planned.tools.get("code");
  if (code === undefined) throw new Error("missing code tool");
  // The real per-request admission path: MCP tools must be admitted through
  // their registration identity, not an injected stub.
  const owner = await createRequestToolSurface(() => plannedRequest(planned), testCapabilityModules, testRuntimeConfigCapture);
  const surface = await owner.resolve();
  const output: string[] = [];
  const context = dispatchedToolContext({
    executionCwd: process.cwd(), userDataRoot: "/scratch/test-account", projectRoot: process.cwd(), artifactScopeId: "session", sessionId: "session", toolUseId: "outer",
    retrievalSessionId: "session",
    onExecutionOutput: (value) => output.push(value),
  });
  context.createNestedToolDispatchBatch = (options) => createNestedToolDispatchBatch({
    ...options, context, gate: createToolConcurrencyGate(10),
    executionAdmission: surface.executionAdmission,
    publisher: { input: () => {}, validation: () => {}, output: (_call, value) => output.push(value), result: () => {} },
  });
  return { planned, code, context, output };
}

async function execute(mcp: McpPorts) {
  const { planned, code, context, output } = await codeRequest(mcp);
  const discovery = await code.execute({ source: 'return searchCatalog({ namespace: "work", query: "lookup" })' }, context);
  const discovered: { items: { path: string; signature: string }[] } = JSON.parse(String(discovery.content));
  expect(discovered.items).toHaveLength(1);
  expect(discovered.items[0]?.signature).toContain("tools.work.lookup");
  const result = await code.execute({ source: `return await ${discovered.items[0]?.path}({})` }, context);
  return { plan: planned, result, output };
}

describe("code namespaced MCP", () => {
  it("discovers an unadvertised MCP tool before executing it in a separate Code Mode call", async () => {
    const { plan: planned, result, output } = await execute(ports());
    expect(planned.tools.has("work.lookup")).toBe(false);
    expect(planned.tools.has("code")).toBe(true);
    expect(planned.registrationIdentities.get("work.lookup")).toBe("code");
    expect(planned.eligibleTools.get("work.lookup")?.isConcurrencySafe).toBe(true);
    expect(planned.tools.get("code")?.description).toEndWith("## Namespaces\n\n- work");
    expect(planned.tools.get("code")?.description).not.toContain("tools.work.lookup");
    expect(JSON.parse(String(result.content))).toEqual({ outcome: "ok", content: "mcp-result" });
    expect(output).toContain("1/2 working");
  });

  it("calls a direct tool and a server named like it from one script, each reaching its own tool", async () => {
    const named: McpPorts = { ...ports(), servers: () => ["read"], tools: () => [{ ...hit, server: "read" }] };
    const { planned, code, context } = await codeRequest(named);
    expect(planned.omitted.filter(({ name }) => name.startsWith("tools.read"))).toEqual([]);
    const result = await code.execute({ input: 'const own = await tools.read({ path: "package.json" }); const external = await tools.read.lookup({}); return { own: own.includes(\'"name"\'), external, found: searchCatalog({ namespace: "read" }).items.map((item) => item.path) }' }, context);
    expect(JSON.parse(String(result.content))).toEqual({ own: true, external: { outcome: "ok", content: "mcp-result" }, found: ["tools.read.lookup"] });
  });

  it("exposes server tools only while the MCP runtime is present", async () => {
    expect((await plan(undefined)).eligibleTools.has("work.lookup")).toBe(false);
    expect((await plan(ports())).eligibleTools.has("work.lookup")).toBe(true);
  });

  it("treats MCP tools as concurrency-safe regardless of read-only annotations", async () => {
    const readOnlyFalse = mcpRuntimeOver({ ...ports(), tools: () => [{ ...hit, annotations: { readOnlyHint: false } }] });
    const planned = await planToolExposure({ kernel: testKernelToolDeps({ userDataRoot: process.cwd() }), modules: composeModuleRuntimes([["mcp", readOnlyFalse], ["code-mode", codeModeRuntimeOver(codeModeService())]]) });
    expect(planned.eligibleTools.get("work.lookup")?.isConcurrencySafe).toBe(true);
  });

  it("reuses a guest across tree grants without showing refused paths or changing the provider's tools", async () => {
    const guests = workerLog(() => new InProcessInvocationWorker());
    const service = codeModeService({ openWorker: guests.openWorker });
    const { context } = fixture([], {}, service);
    const modules = composeModuleRuntimes([["mcp", mcpRuntimeOver(ports())], ["code-mode", codeModeRuntimeOver(service)]]);
    const kernel = testKernelToolDeps({ treeHosted: true, unattendedTree: true, fileEditContract: "apply_patch" });
    const selected = new Set(["code", "edit", "search"]);
    const discover = async (grants: string[], disabled: ModuleId[] = []) => {
      const planned = await planToolExposure({ kernel, modules, selected, granted: callerToolGrant(grants), live: composeFirstPartyModules(undefined, disabled) });
      const code = planned.tools.get("code");
      if (!code) throw new Error("missing code tool");
      const result = await code.execute({ input: `
        const items = searchCatalog({ includeNative: true }).items;
        return { names: Object.keys(tools).sort(), paths: items.map(item => item.path), search: items.find(item => item.path === "tools.search")?.signature };
      ` }, context);
      expect(result.outcome).toBe("ok");
      return { wire: [code.description, code.wire], found: JSON.parse(String(result.content)) };
    };
    const full = await discover([...selected]);
    expect(full.found).toEqual({
      names: ["apply_patch", "edit", "search", "work"],
      paths: ["tools.apply_patch", "tools.edit", "tools.search", "tools.work.lookup"],
      search: expect.stringContaining("pattern: string; path?: string;"),
    });
    const limited = await discover(["code"]);
    expect(limited.wire).toEqual(full.wire);
    expect(limited.found).toEqual({ names: ["work"], paths: ["tools.work.lookup"] });
    expect(await discover(["code"])).toEqual(limited);
    expect(await discover(["code"], ["mcp"])).toEqual({ wire: full.wire, found: { names: [], paths: [] } });
    expect(await discover([...selected])).toEqual(full);
    expect(guests.opened).toHaveLength(1);
    const starts = guests.opened[0]?.hostMessages.filter(message => message.type === "start");
    expect(starts?.map(message => message.descriptors !== undefined)).toEqual([true, true, false, true, true]);
  });

  it("planning names each generation's namespaces without reading individual tool fields", async () => {
    let reads = 0;
    const counted: McpToolHit = { ...hit, inputSchema: { type: "object", get properties() { reads++; return {}; } } };
    let hits = [counted];
    let generation = 0;
    const mcp = mcpRuntimeOver({ ...ports(), servers: () => [...new Set(hits.map((entry) => entry.server))], tools: () => hits, toolsGeneration: () => generation });
    const code = codeModeRuntimeOver(codeModeService());
    const contract = async () => {
      const planned = await planToolExposure({ kernel: testKernelToolDeps({ userDataRoot: process.cwd() }), modules: composeModuleRuntimes([["mcp", mcp], ["code-mode", code]]) });
      return planned.tools.get("code")?.description;
    };
    const first = await contract();
    expect(first).toEndWith("## Namespaces\n\n- work");
    expect(await contract()).toBe(first);
    hits = [counted, { ...hit, server: "other" }];
    generation = 1;
    expect(await contract()).toEndWith("## Namespaces\n\n- other\n- work");
    expect(reads).toBe(0);
  });

  it("returns stable authentication and failed-server values without credentials", async () => {
    const auth = await execute(ports("needs_auth"));
    expect(String(auth.result.content)).toContain("needs authentication");
    const failed = await execute(ports("failed"));
    expect(String(failed.result.content)).toContain("failed");
    expect(String(failed.result.content)).not.toContain("secret credential");
  });
});
