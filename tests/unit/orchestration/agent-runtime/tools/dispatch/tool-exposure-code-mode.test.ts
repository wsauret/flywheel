import { describe, expect, it } from "bun:test";
import { callerToolGrant } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-exposure-planner.js";
import { renderSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/llm/system-prompt-tiers.js";
import { buildSystemPrompt } from "../../../../../../src/orchestration/agent-runtime/request/prompt/system-prompt.js";
import { composeFirstPartyModules } from "../../../../../../src/orchestration/module-contract/module-composition.js";
import type { DeferredToolFactory } from "../../../../../../src/orchestration/module-contract/module-seams.js";
import { codeModeRuntimeOver } from "../../../../../helpers/code-mode-worker.js";
import { mcpPortsOver, mcpRuntimeOver } from "../../../../../helpers/mcp.js";
import { promptOptions } from "../../../../../helpers/prompt-capabilities.js";
import { makeContext } from "../_fixtures.js";
import { plan } from "./_planner-fixtures.js";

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

  it("never exposes retired MCP meta-tools", async () => {
    const mcp = ["mcp", mcpRuntimeOver(mcpPortsOver([]))] as const;
    const wired = await plan({}, [mcp, ["code-mode", codeModeRuntimeOver()]], { selected: new Set(["read", "code"]) });
    const unwired = await plan({}, [mcp]);

    for (const planned of [wired, unwired]) {
      expect(planned.tools.has("mcp_search")).toBe(false);
      expect(planned.tools.has("mcp_call")).toBe(false);
      expect(planned.eligibleTools.has("mcp_search")).toBe(false);
      expect(planned.eligibleTools.has("mcp_call")).toBe(false);
    }
    expect(wired.tools.has("code")).toBe(true);
    expect(unwired.tools.has("code")).toBe(false);
    expect(unwired.omitted).toContainEqual({ name: "code", reason: "code mode is not wired" });
  });

  it("withholds the code surface and its MCP exclusives from a selected realm that did not name code", async () => {
    const hit = {
      server: "github",
      name: "issue_get",
      description: "Get one issue",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      annotations: { readOnlyHint: true },
    };
    const mcp = ["mcp", mcpRuntimeOver(mcpPortsOver([hit]))] as const;
    const codeMode = ["code-mode", codeModeRuntimeOver()] as const;

    const scoped = await plan({}, [mcp, codeMode], { selected: new Set(["read"]) });
    expect(scoped.tools.has("code")).toBe(false);
    expect(scoped.eligibleTools.has("code")).toBe(false);
    expect(scoped.eligibleTools.has("github.issue_get")).toBe(false);
    expect(scoped.omitted).toContainEqual({ name: "code", reason: "not in selected allowlist" });

    const granted = await plan({}, [mcp, codeMode], { selected: new Set(["read", "code"]) });
    expect(granted.tools.has("code")).toBe(true);
    expect(granted.eligibleTools.has("github.issue_get")).toBe(true);
    expect(granted.tools.has("github.issue_get")).toBe(false);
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
    const mcp = { ...mcpPortsOver([hit], async ({ name }) => ({ content: [{ type: "text" as const, text: name }], isError: false })), servers: () => ["github", "linear"] };
    const planned = await plan({}, [["mcp", mcpRuntimeOver(mcp)], ["code-mode", codeModeRuntimeOver()]]);

    const exclusive = planned.eligibleTools.get("github.issue_get");
    expect(exclusive?.codeMode).toBe("exclusive");
    expect(exclusive?.action).toBe("shell_exec");
    expect(exclusive?.isConcurrencySafe).toBe(true);
    expect(planned.tools.has("github.issue_get")).toBe(false);
    const code = planned.tools.get("code");
    // The catalog follows the code tool's description, so the system prompt's guidelines stay one flat list.
    expect(code?.description).toEndWith("## Namespaces\n\n- github\n- linear");
    expect(code?.description).not.toContain("tools.read(");
    const later = { name: "later", action: "ui_meta" as const, description: "Later.", promptGuidelines: ["LATER TOOL GUIDELINE"] };
    const prompt = renderSystemPrompt(buildSystemPrompt(promptOptions({ tools: [code!, later], promptKind: "chat", chatHost: { communication: true } })));
    expect(prompt).not.toContain("## Namespaces");
    expect(prompt).toContain(`- ${code?.promptGuidelines?.[0]}\n- LATER TOOL GUIDELINE`);
    expect(planned.eligibleTools.get("code")).toBe(code);
    expect(code?.gateAdmission).toBe("none");
    expect(planned.registrationIdentities.get("github.issue_get")).toBe(planned.registrationIdentities.get("code"));
    expect(await exclusive?.execute({ number: 7 }, makeContext())).toEqual({ content: [{ type: "text", text: "issue_get" }], outcome: "ok" });
  });

  it("exposes code while keeping native MCP names provider-hidden", async () => {
    const hit = { server: "github", name: "issue_get", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
    const planned = await plan({}, [["mcp", mcpRuntimeOver(mcpPortsOver([hit]))], ["code-mode", codeModeRuntimeOver()]]);

    expect(planned.tools.has("code")).toBe(true);
    expect(planned.eligibleTools.has("code")).toBe(true);
    expect(planned.tools.has("mcp_search")).toBe(false);
    expect(planned.tools.has("mcp_call")).toBe(false);
    expect(planned.tools.has("github.issue_get")).toBe(false);
    expect(planned.eligibleTools.has("github.issue_get")).toBe(true);
  });

  it("states what a script call of bash resolves to while code is offered, in the same bytes for an agent that may not call code", async () => {
    const codeMode = ["code-mode", codeModeRuntimeOver()] as const;
    const granted = await plan({}, [codeMode]);
    const withheld = await plan({}, [codeMode], { granted: callerToolGrant(["bash", "read"], ["code"]) });
    const off = await plan({});
    const direct = off.tools.get("bash")?.description;

    expect(withheld.usable.has("code")).toBe(false);
    expect(withheld.tools.has("code")).toBe(true);
    expect(granted.tools.get("bash")?.description).toBe(`${direct?.trim()}\n\ncode: \`tools.bash(args)\` resolves to \`{ output, truncated, full_output_path?, full_output_error?, exit_code?, wall_time_seconds?, background?, mutation_report? }\`.`);
    expect(withheld.tools.get("bash")?.description).toBe(granted.tools.get("bash")?.description);
    // A script reads the definition's own description, and a tool without an output type is unchanged.
    expect(granted.eligibleTools.get("bash")?.description).toBe(direct);
    expect(granted.tools.get("read")?.description).toBe(off.tools.get("read")?.description);
  });
});
