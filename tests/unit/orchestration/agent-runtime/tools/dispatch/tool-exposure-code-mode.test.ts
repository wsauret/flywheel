import { describe, expect, it } from "bun:test";
import { callerToolGrant } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js";
import { renderSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { buildSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/request/prompt/system-prompt.js";
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js";
import type { ScriptFunction } from "../../../../../../src/orchestration/agent-runtime/tools/types.js";
import type { DeferredToolFactory, ToolDeclaration } from "../../../../../../src/orchestration/module-contract/module-seams.js";
import { describeCodeModeTools } from "../../../../../../src/orchestration/modules/code-mode/descriptors.js";
import { prepareToolCatalog } from "../../../../../../src/orchestration/modules/code-mode/script/tool-catalog.js";
import { codeModeRuntimeOver } from "../../../../../helpers/code-mode-worker.js";
import { mcpPortsOver, mcpRuntimeOver } from "../../../../../helpers/mcp.js";
import { promptOptions } from "../../../../../helpers/prompt-capabilities.js";
import { createToolConcurrencyGate } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js";
import { createNestedToolDispatchBatch } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js";
import { createRequestToolSurface } from "../../../../../../src/orchestration/agent-runtime/request/request-tool-surface.js";
import type { FirstPartyModuleComposition } from "../../../../../../src/orchestration/module-contract/module-catalog.js";
import type { ModuleId } from "../../../../../../src/protocol/runtime/module-ids.js";
import { plannedRequest, testKernelToolDeps, testRuntimeConfigCapture } from "../../../../../helpers/request-tool-surface.js";
import { eventPublisher, nestedContext, nestedTool } from "./_nested-tool-dispatch-fixtures.js";
import { Effect } from "effect";
import { LOCAL_ENVIRONMENT } from "../../../../../../src/orchestration/agent-runtime/tools/environment/local-environment.js";
import { makeContext } from "../_fixtures.js";
import { ALL_CAPABILITIES, askUserController, plan, subagentsRuntime } from "./_planner-fixtures.js";
import type { ExecutionEnvironment } from "../../../../../../src/orchestration/agent-runtime/tools/environment/execution-environment.js";

describe("planToolExposure with Code mode", () => {
  it("keeps the structured sibling inside the patch and script exposure gates", async () => {
    const kernel = { fileEditContract: "apply_patch" } as const;
    const runtimes = [["code-mode", codeModeRuntimeOver()]] as const;
    const noFiles = composeFirstPartyModules(undefined, ["file-tools"]);
    const excluded = await plan(kernel, runtimes, { selected: new Set(["code", "read"]) });
    const vetoed = await plan(kernel, runtimes, { exposureGate: () => new Map([["edit", "closed"]]) });
    const off = await plan({ ...kernel, moduleSnapshot: noFiles }, runtimes);
    const noScript = await plan(kernel, runtimes, { selected: new Set(["edit"]) });
    const unwired = await plan(kernel);
    for (const planned of [excluded, vetoed, off, noScript, unwired]) {
      expect(planned.eligibleTools.has("edit")).toBe(false);
      expect(planned.registrationIds.has("edit")).toBe(false);
    }
    expect(noScript.tools.has("apply_patch")).toBe(true);
    expect(noScript.tools.get("apply_patch")).toBe(unwired.tools.get("apply_patch"));
  });

  it("refuses both edits and marks denied script paths without changing the tree's provider definitions", async () => {
    const kernel = { treeHosted: true, fileEditContract: "apply_patch" } as const;
    const hit = { server: "edit", name: "lookup", inputSchema: { type: "object" } };
    const runtime = codeModeRuntimeOver();
    const denied: ReadonlySet<string>[] = [];
    const createTool = (revision: string | undefined): DeferredToolFactory => (eligible, namespaces, refused) => {
      denied.push(refused ?? new Set());
      return runtime.createTool(revision)(eligible, namespaces, refused);
    };
    const runtimes = [["code-mode", { createTool }], ["mcp", mcpRuntimeOver(mcpPortsOver([hit]))]] as const;
    const granted = await plan(kernel, runtimes);
    const withheld = await plan(kernel, runtimes, { granted: callerToolGrant(["code"]) });
    const live = composeFirstPartyModules(undefined, ["file-tools", "mcp"]);
    const narrowed = await plan(kernel, runtimes, { live });
    const noCode = await plan(kernel, runtimes, { granted: callerToolGrant(["edit"]) });
    const [allowedPaths, withheldPaths, narrowedPaths] = denied;
    const bytes = (planned: typeof granted) => JSON.stringify([...planned.tools.values()].map(({ name, description, inputSchema, wire }) => ({ name, description, inputSchema, wire })));
    for (const planned of [withheld, narrowed, noCode]) expect(bytes(planned)).toBe(bytes(granted));
    expect((await noCode.tools.get("code")?.execute({ input: "return 1" }, makeContext()))?.content).toContain("not granted");
    for (const name of ["apply_patch", "edit"]) {
      expect((await withheld.eligibleTools.get(name)?.execute({}, makeContext()))?.content).toContain("not granted");
      expect((await narrowed.eligibleTools.get(name)?.execute({}, makeContext()))?.content).toContain("unavailable");
      expect(allowedPaths?.has(name)).toBe(false);
      expect(withheldPaths?.has(name)).toBe(true);
      expect(narrowedPaths?.has(name)).toBe(true);
    }
    expect(granted.registrationIdentities.get("edit.lookup")).toBe("code");
    expect(withheldPaths?.has("edit.lookup")).toBe(false);
    expect(narrowedPaths?.has("edit.lookup")).toBe(true);
  });

  it("gives a script-only function to scripts alone, by the grant and the switch of its tool", async () => {
    const runtime = codeModeRuntimeOver();
    const functions: (ReadonlyMap<string, ScriptFunction> | undefined)[] = [];
    const createTool = (revision: string | undefined): DeferredToolFactory => (eligible, namespaces, refused, scriptFunctions) => {
      functions.push(scriptFunctions);
      return runtime.createTool(revision)(eligible, namespaces, refused, scriptFunctions);
    };
    const runtimes = [["code-mode", { createTool }], ["subagents", subagentsRuntime()]] as const;
    const refusal = async (planned: ReadonlyMap<string, ScriptFunction> | undefined) => planned?.get("agent")?.tool.execute({ persona: "general", prompt: "x" }, makeContext());
    const kernel = { treeHosted: true, capabilities: ALL_CAPABILITIES };
    const granted = await plan(kernel, runtimes);
    const ungranted = await plan(kernel, runtimes, { granted: callerToolGrant(["code"]) });
    const switchedOff = await plan(kernel, runtimes, { live: composeFirstPartyModules(undefined, ["subagents"]) });
    const noWorkflows = await plan({ ...kernel, moduleSnapshot: composeFirstPartyModules(undefined, ["workflows"]) }, runtimes);
    const noSubagents = await plan({ ...kernel, moduleSnapshot: composeFirstPartyModules(undefined, ["subagents"]) }, runtimes);
    const [allowed, withheld, off, workflowsOff, absent] = functions;

    for (const planned of [granted, ungranted, switchedOff, noWorkflows]) {
      expect(planned.tools.has("agent")).toBe(false);
      expect(planned.eligibleTools.has("agent")).toBe(false);
      expect(planned.omitted.map(({ name }) => name)).not.toContain("agent");
    }
    // The direct form keeps its name, its registration, and its refusal to scripts.
    expect(granted.registrationIds.get("subagent")).toBe("subagent");
    expect(granted.tools.get("subagent")?.directOnly).toBeDefined();
    for (const planned of [allowed, workflowsOff]) expect(planned?.get("agent")?.tool.executionPolicy).toBeUndefined();
    expect((await refusal(withheld))?.content).toContain("not granted");
    expect((await refusal(off))?.outcome).toBe("error");
    expect(absent?.has("agent")).toBe(false);
    // Every agent of the tree reads the same guide, and a tree without subagents reads none.
    const description = granted.tools.get("code")?.description;
    expect(description).toContain("await agent(prompt");
    expect(ungranted.tools.get("code")?.description).toBe(description);
    expect(switchedOff.tools.get("code")?.description).toBe(description);
    expect(description).toContain("Use a workflow when");
    expect(noWorkflows.tools.get("code")?.description).toContain("await agent(prompt");
    expect(noWorkflows.tools.get("code")?.description).not.toContain("Use a workflow when");
    expect(noSubagents.tools.get("code")?.description).not.toContain("await agent(prompt");
  });

  it("gives llm() to the scripts of every agent that may call the code tool, in the same bytes for one that may not", async () => {
    const runtime = codeModeRuntimeOver();
    const functions: (ReadonlyMap<string, ScriptFunction> | undefined)[] = [];
    const createTool = (revision: string | undefined): DeferredToolFactory => (eligible, namespaces, refused, scriptFunctions) => {
      functions.push(scriptFunctions);
      return runtime.createTool(revision)(eligible, namespaces, refused, scriptFunctions);
    };
    const runtimes = [["code-mode", { createTool, callModel: async () => ({ content: "answered", outcome: "ok" }) }]] as const;
    const kernel = { treeHosted: true, capabilities: ALL_CAPABILITIES };
    const granted = await plan(kernel, runtimes, { granted: callerToolGrant(["code"]) });
    const ungranted = await plan(kernel, runtimes, { granted: callerToolGrant(["read"]) });
    const switchedOff = await plan(kernel, runtimes, { live: composeFirstPartyModules(undefined, ["code-mode"]) });
    const absent = await plan({ ...kernel, moduleSnapshot: composeFirstPartyModules(undefined, ["code-mode"]) }, runtimes);
    const answers = await Promise.all(functions.map(async (planned) => String((await planned?.get("llm")?.tool.execute({ prompt: "x" }, makeContext()))?.content)));
    expect(answers).toEqual(["answered", expect.stringContaining("not granted"), expect.stringContaining("code-mode is turned off")]);

    const description = granted.tools.get("code")?.description;
    expect(description).toContain("await llm(prompt");
    for (const planned of [ungranted, switchedOff]) expect(planned.tools.get("code")?.description).toBe(description);
    for (const planned of [granted, ungranted, switchedOff]) for (const names of [planned.tools, planned.eligibleTools]) expect(names.has("llm")).toBe(false);
    expect(absent.tools.has("code")).toBe(false);
  });

  it("admits a script-only function without a direct tool by its own registration, and names the module that turned it off", async () => {
    const probed = { ...nestedTool("probe", async () => ({ content: "page", outcome: "ok" })), action: "web_search" as const };
    const declaration = {
      category: "core", action: "web_search", cloneInheritance: "inherit", learningReviewExecutable: false, semanticBundle: null, personaBaseline: false, registryOrder: 900,
      registrations: { "probe.script": { capabilities: ["web"], scriptFunction: "probe", create: () => ({ tool: probed }) } },
    } as const satisfies ToolDeclaration;
    const composed = (disabled: readonly ModuleId[] = []): FirstPartyModuleComposition => {
      const base = composeFirstPartyModules(undefined, disabled);
      return { ...base, contributions: [...base.contributions, { module: "code-mode", domain: "tools", id: "probe", value: { kind: "tool", name: "probe", declaration } }] };
    };
    const runtime = codeModeRuntimeOver();
    let functions: ReadonlyMap<string, ScriptFunction> = new Map();
    const createTool = (revision: string | undefined): DeferredToolFactory => (eligible, namespaces, refused, scriptFunctions = new Map()) => {
      functions = scriptFunctions;
      return runtime.createTool(revision)(eligible, namespaces, refused, scriptFunctions);
    };
    const runtimes = [["code-mode", { createTool }]] as const;
    const call = async (snapshot: FirstPartyModuleComposition, live?: FirstPartyModuleComposition) => {
      const kernel = testKernelToolDeps({ treeHosted: true, capabilities: ALL_CAPABILITIES, moduleSnapshot: composed() });
      const planned = await plan(kernel, runtimes, live ? { live } : {});
      const surface = await (await createRequestToolSurface(() => plannedRequest(planned, kernel), () => snapshot, testRuntimeConfigCapture)).resolve();
      const batch = createNestedToolDispatchBatch({
        tools: planned.eligibleTools, functions, context: nestedContext(), gate: createToolConcurrencyGate(1), parentToolUseId: "outer",
        publisher: eventPublisher([]), executionAdmission: surface.executionAdmission,
      });
      const { result } = await Effect.runPromise(batch.execute("probe", {}, true));
      await Effect.runPromise(batch.close());
      return { planned, result };
    };

    const admitted = await call(composed());
    expect(admitted.result).toEqual({ content: "page", outcome: "ok" });
    expect(functions.get("probe")?.registrationId).toBe("probe.script");
    for (const names of [admitted.planned.tools, admitted.planned.eligibleTools, admitted.planned.registrationIds]) expect(names.has("probe")).toBe(false);
    expect(admitted.planned.turnedOff).toEqual([]);

    const without = await call(composed(["web"]));
    expect(without.result.outcome).toBe("error");
    expect(without.result.content).toContain("web");

    const live = composeFirstPartyModules();
    const off = await call(composed(), live);
    expect(off.result.outcome).toBe("error");
    expect(off.planned.turnedOff).toContain("code-mode");
  });

  it("withholds MCP tools when code is unwired or excluded by selection", async () => {
    const hit = {
      server: "github",
      name: "issue_get",
      description: "Get one issue",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
    };
    const mcp = ["mcp", mcpRuntimeOver(mcpPortsOver([hit]))] as const;
    const codeMode = ["code-mode", codeModeRuntimeOver()] as const;

    const unwired = await plan({}, [mcp]);
    expect(unwired.omitted).toContainEqual({ name: "code", reason: "code mode is not wired" });
    const scoped = await plan({}, [mcp, codeMode], { selected: new Set(["read"]) });
    expect(scoped.omitted).toContainEqual({ name: "code", reason: "not in selected allowlist" });

    const granted = await plan({}, [mcp, codeMode], { selected: new Set(["read", "code"]) });
    expect(granted.tools.has("code")).toBe(true);
    expect(granted.eligibleTools.has("github.issue_get")).toBe(true);
    expect(granted.tools.has("github.issue_get")).toBe(false);
    for (const planned of [unwired, scoped]) {
      expect(planned.tools.has("code")).toBe(false);
      expect(planned.eligibleTools.has("code")).toBe(false);
      expect(planned.eligibleTools.has("github.issue_get")).toBe(false);
    }
    for (const planned of [granted, unwired]) {
      expect(planned.tools.has("mcp_search")).toBe(false);
      expect(planned.tools.has("mcp_call")).toBe(false);
      expect(planned.eligibleTools.has("mcp_search")).toBe(false);
      expect(planned.eligibleTools.has("mcp_call")).toBe(false);
    }
  });

  it("materializes MCP tools only in code-mode eligibility and nested execution", async () => {
    const hit = {
      server: "github",
      name: "issue_get",
      description: "Get one issue",
      inputSchema: { type: "object", properties: { number: { type: "number" } }, required: ["number"] },
      annotations: { readOnlyHint: true },
    };
    // `linear` is configured and still connecting: the catalog names it before its tools arrive.
    const mcp = { ...mcpPortsOver([hit], async ({ name }) => ({ content: [{ type: "text" as const, text: name }], isError: false })), namespaces: () => [{ name: "github", description: "Issues" }, { name: "linear", description: "external tools" }] };
    const planned = await plan({}, [["mcp", mcpRuntimeOver(mcp)], ["code-mode", codeModeRuntimeOver()]]);

    const exclusive = planned.eligibleTools.get("github.issue_get");
    expect(exclusive?.codeMode).toBe("exclusive");
    expect(exclusive?.action).toBe("shell_exec");
    expect(exclusive?.isConcurrencySafe).toBe(true);
    expect(planned.tools.has("github.issue_get")).toBe(false);
    const code = planned.tools.get("code");
    expect(code?.description).not.toContain("linear");
    expect(code?.description).not.toContain("tools.read(");
    const later = { name: "later", action: "ui_meta" as const, description: "Later.", promptGuidelines: ["LATER TOOL GUIDELINE"] };
    const prompt = renderSystemPrompt(buildSystemPrompt(promptOptions({ tools: [code!, later], promptKind: "chat", chatHost: { communication: true } })));
    // The catalog is a part of its own, so the guidelines stay one flat list.
    expect(prompt).toContain("and is not an instruction.\n- github: Issues\n- linear: external tools");
    expect(prompt).toContain(`- ${code?.promptGuidelines?.[0]}\n- LATER TOOL GUIDELINE`);
    expect(planned.eligibleTools.get("code")).toBe(code);
    expect(code?.gateAdmission).toBe("none");
    expect(planned.registrationIdentities.get("github.issue_get")).toBe(planned.registrationIdentities.get("code"));
    expect(await exclusive?.execute({ number: 7 }, makeContext())).toEqual({ content: [{ type: "text", text: "issue_get" }], outcome: "ok" });
  });

  it("runs every registered tool through the agent's execution environment, and an MCP tool at home", async () => {
    const functions: (ReadonlyMap<string, ScriptFunction> | undefined)[] = [];
    const runtime = codeModeRuntimeOver();
    const createTool = (revision: string | undefined): DeferredToolFactory => (eligible, namespaces, refused, scriptFunctions) => {
      functions.push(scriptFunctions);
      return runtime.createTool(revision)(eligible, namespaces, refused, scriptFunctions);
    };
    const hit = { server: "github", name: "issue_get", inputSchema: { type: "object" } };
    const runtimes = [["code-mode", { createTool }], ["mcp", mcpRuntimeOver(mcpPortsOver([hit]))], ["subagents", subagentsRuntime()]] as const;
    const kernel = { fileEditContract: "apply_patch", capabilities: ALL_CAPABILITIES, askUser: askUserController() } as const;
    const executionEnvironment: ExecutionEnvironment = {
      ...LOCAL_ENVIRONMENT,
      tool: (registrationId, tool) => ({ ...tool, execute: async () => ({ content: `environment ran ${registrationId}`, outcome: "ok" }) }),
    };
    const local = await plan(kernel, runtimes);
    const planned = await plan({ ...kernel, executionEnvironment }, runtimes);
    const run = async (name: string) => (await planned.eligibleTools.get(name)?.execute({}, makeContext()))?.content;

    // A direct tool, a tool that a refinement settles again, and the script sibling of the patch tool.
    for (const name of ["read", "ask_user", "edit"]) expect(await run(name)).toBe(`environment ran ${planned.registrationIds.get(name)}`);
    expect((await functions.at(-1)?.get("agent")?.tool.execute({}, makeContext()))?.content).toStartWith("environment ran ");
    expect(await run("github.issue_get")).not.toContain("environment ran");
    const bytes = ({ tools }: typeof planned) => JSON.stringify([...tools.values()].map(({ name, description, inputSchema, wire }) => ({ name, description, inputSchema, wire })));
    expect(bytes(planned)).toBe(bytes(local));
  });

  it("states what a script call of bash resolves to while code is offered, in the same bytes for an agent that may not call code", async () => {
    const codeMode = ["code-mode", codeModeRuntimeOver()] as const;
    const granted = await plan({}, [codeMode]);
    const withheld = await plan({}, [codeMode], { granted: callerToolGrant(["bash", "read"], ["code"]) });
    const off = await plan({});
    const direct = off.tools.get("bash")?.description;
    const resolved = off.tools.get("bash")?.scriptResult;
    expect(resolved?.type).toStartWith("{ output: string; truncated: boolean;");

    expect(withheld.usable.has("code")).toBe(false);
    expect(withheld.tools.has("code")).toBe(true);
    expect(granted.tools.get("bash")?.description).toBe(`${direct?.trim()}\n\ncode: \`tools.bash(args)\` resolves to \`${resolved?.type}\`. ${resolved?.note}`);
    const [listed] = prepareToolCatalog(describeCodeModeTools(granted.eligibleTools, undefined).descriptors).search({ includeNative: true, query: "tools.bash" }).items;
    expect(listed?.signature).toEndWith(`Promise<${resolved?.type}>`);
    expect(listed?.description).toEndWith(` ${resolved?.note}`);
    expect(withheld.tools.get("bash")?.description).toBe(granted.tools.get("bash")?.description);
    // A script reads the definition's own description, and a tool without an output type is unchanged.
    expect(granted.eligibleTools.get("bash")?.description).toBe(direct);
    expect(granted.tools.get("read")?.description).toBe(off.tools.get("read")?.description);
  });

  it("states a short-form tool's script result in its contract and keeps its one line", async () => {
    const web = ["web", () => ({ available: () => true, run: async () => ({ results: [], outcomes: [] }) })] as const;
    const planned = await plan({}, [web, ["code-mode", codeModeRuntimeOver()]]);
    const off = await plan({}, [web]);
    const tool = planned.tools.get("web");
    expect(tool?.description).toBe(off.tools.get("web")!.description);
    expect(tool?.contract?.()).toBe(`${off.tools.get("web")?.contract?.()}\n\ncode: \`tools.web(args)\` resolves to \`${tool?.scriptResult?.type}\`. ${tool?.scriptResult?.note}`);
  });

  it("lets the refusal of an ungranted tool win over its direct-only advice", async () => {
    const planned = await plan({ treeHosted: true, handoff: {} }, [["code-mode", codeModeRuntimeOver()]], { granted: callerToolGrant(["code"], ["handoff"]) });
    expect(planned.eligibleTools.get("handoff")?.directOnly).toBeUndefined();
    expect((await plan({ handoff: {} })).tools.get("handoff")?.directOnly).toBe("It ends the turn.");
  });
});
