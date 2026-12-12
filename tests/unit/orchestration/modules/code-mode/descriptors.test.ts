import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { advertisedBashTool } from "../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { shortFormTool } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/short-form.js";
import { applyPatchDefinition } from "../../../../../src/orchestration/agent-runtime/tools/edit/apply-patch.js";
import { editDefinition } from "../../../../../src/orchestration/agent-runtime/tools/edit/edit.js";
import { readDefinition } from "../../../../../src/orchestration/agent-runtime/tools/read/read.js";
import { searchDefinition } from "../../../../../src/orchestration/agent-runtime/tools/search/search.js";
import { boundedStringCodeModeOutput, type RuntimeTool, type RuntimeToolInput } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { createCatalogRenderer } from "../../../../../src/orchestration/modules/code-mode/catalog.js";
import { describeCodeModeTools } from "../../../../../src/orchestration/modules/code-mode/descriptors.js";
import { makeScriptRuntime, toolFailure } from "../../../../../src/orchestration/modules/code-mode/script/runtime.js";
import { prepareToolCatalog } from "../../../../../src/orchestration/modules/code-mode/script/tool-catalog.js";

const tool = (name: string, schema: RuntimeToolInput = { type: "object" }): RuntimeTool => ({
  name,
  action: "file_read",
  description: `${name} description`,
  inputSchema: schema,
  codeMode: "exclusive",
  codeModeOutput: boundedStringCodeModeOutput,
  isConcurrencySafe: true,
  execute: async () => ({ outcome: "ok", content: "unused" }),
});

const describeTools = (...tools: RuntimeTool[]) => describeCodeModeTools(new Map(tools.map((entry) => [entry.name, entry])), undefined);

describe("describeCodeModeTools", () => {
  it("nests canonical MCP paths and keeps the exact callable tool", () => {
    const issue = tool("github.issue_get");
    const described = describeTools(issue);
    expect(described.descriptors).toEqual([{ name: "github.issue_get", path: ["github", "issue_get"], description: "github.issue_get description", inputSchema: { type: "object" } }]);
    expect(described.callable.get("github.issue_get") === issue).toBe(true);
    expect(described.omissions).toEqual([]);
  });

  it("keeps a direct tool and an external server's tools under the same name callable, each to its own tool, in any order", async () => {
    const read: RuntimeTool = { ...tool("read"), codeMode: "shared" };
    const lookup = tool("read.lookup");
    for (const order of [[read, lookup], [lookup, read]]) {
      const described = describeTools(...order);
      expect(described.omissions).toEqual([]);
      expect(described.callable.get("read") === read && described.callable.get("read.lookup") === lookup).toBe(true);
      const runtime = makeScriptRuntime({ descriptors: described.descriptors, call: (name, input) => Effect.succeed({ name, input }), maxToolCalls: 6, maxLogBytes: 1024, maxTextBytes: 1024 });
      const result = await Effect.runPromise(runtime.execute(`
        const paths = (request) => searchCatalog(request).items.map(item => item.path)
        return [await tools.read({ path: 'a' }), await tools.read.lookup({ q: 1 }), await tools['read.lookup']({ q: 2 }),
          Object.keys(tools.read), paths({ query: 'read' }), paths({ includeNative: true, namespace: 'read' }),
          paths({ includeNative: true, query: 'tools.read' })]
      `));
      expect(result).toEqual({ ok: true, value: [
        { name: "read", input: { path: "a" } },
        { name: "read.lookup", input: { q: 1 } },
        { name: "read.lookup", input: { q: 2 } },
        ["lookup"],
        ["tools.read.lookup"],
        ["tools.read.lookup"],
        ["tools.read"],
      ] });
    }
  });

  it("discovers the script input and encoder result, including compact fields for a short-form tool", () => {
    const bash = { ...advertisedBashTool(), execute: async () => ({ outcome: "ok", content: "" } as const) };
    const short = shortFormTool(searchDefinition, "Search file contents.");
    const tools = describeTools(bash, readDefinition, applyPatchDefinition, editDefinition, short, tool("read.look-up"));
    const { items } = prepareToolCatalog(tools.descriptors).search({ includeNative: true });
    const [patch, shell, edit, read, external, search] = items;
    expect(patch?.signature).toMatch(/tools\.apply_patch\(input: \{[\s\S]*input: string[\s\S]*Promise<string>$/);
    expect(patch?.description).toContain("whole patch envelope");
    expect(patch?.description).not.toContain("FREEFORM");
    expect(shell?.signature).toMatch(/command: string[\s\S]*Promise<\{ output: string; truncated: boolean; .*exit_code\?: number/);
    expect(shell?.description).toContain("nonzero");
    expect(edit?.signature).toMatch(/edits: Array<\{[\s\S]*old_string: string[\s\S]*new_string: string/);
    expect(read?.signature).toEndWith("Promise<string>");
    expect(read?.description).toContain("Rejects on failure");
    expect(read?.description).not.toContain("returned as images");
    expect(external?.signature).toStartWith('tools.read["look-up"](input: ');
    expect(external?.signature).toContain('outcome: "ok" | "error" | "interrupted"');
    expect(search?.signature).toStartWith("tools.search(input: { pattern: string; path?: string;");
    expect(search?.signature).not.toContain("/**");
    expect(search?.description).toContain("Call with {}");
  });

  it("isolates denied names in the guest revision but keeps host refusals and the shared provider catalog", async () => {
    const eligible = new Map([readDefinition, searchDefinition, tool("read.lookup"), tool("other.hidden")].map((entry) => [entry.name, entry]));
    const full = describeCodeModeTools(eligible, "mcp:1");
    const denied = new Set(["read", "search", "other.hidden"]);
    const limited = describeCodeModeTools(eligible, "mcp:1", denied);
    const externalOnly = describeCodeModeTools(eligible, "mcp:1", new Set(["other.hidden"]));
    expect(externalOnly.revision).not.toBe(full.revision);
    expect(limited.revision).not.toBe(externalOnly.revision);
    expect(describeCodeModeTools(eligible, "mcp:1", denied).revision).toBe(limited.revision);
    expect(describeCodeModeTools(eligible, undefined, denied).revision).toBeUndefined();
    const render = createCatalogRenderer();
    expect(render(limited, [])).toBe(render(full, []));
    expect(limited.callable.get("read") === readDefinition).toBe(true);
    const runtime = makeScriptRuntime({
      descriptors: limited.descriptors, maxToolCalls: 5, maxLogBytes: 1024, maxTextBytes: 1024,
      call: (name) => Effect.fail(toolFailure(`${name} refused`)),
    });
    const result = await Effect.runPromise(runtime.execute(`
      return [Object.keys(tools), Object.keys(tools.read),
        searchCatalog({ includeNative: true }).items.map(item => item.path),
        searchCatalog({ namespace: 'other' }).items,
        await tools.read({ path: 'a' }).catch(e => e.message)]
    `));
    expect(result).toEqual({ ok: true, value: [["read"], ["lookup"], ["tools.read.lookup"], [], "read refused"] });
    expect(await Effect.runPromise(runtime.execute("return Object.keys(tools.other)"))).toMatchObject({ ok: false, error: { kind: "UnknownTool" } });
  });

  it("marks a tool the model is also offered directly, and names its descriptor in the revision", () => {
    const read: RuntimeTool = { ...tool("read"), codeMode: "shared" };
    const described = describeCodeModeTools(new Map([["read", read], ["github.issue_get", tool("github.issue_get")]]), "mcp:1");
    expect(described.descriptors.map(({ name, direct }) => ({ name, direct }))).toEqual([{ name: "read", direct: true }, { name: "github.issue_get", direct: undefined }]);
    expect(described.revision).toStartWith("mcp:1 direct:");
    const edited = describeCodeModeTools(new Map([["read", { ...read, description: "changed" }]]), "mcp:1");
    expect(edited.revision).not.toBe(described.revision);
    expect(describeTools(tool("github.issue_get")).revision).toBeUndefined();
    expect(describeCodeModeTools(new Map([["github.issue_get", tool("github.issue_get")]]), "mcp:1").revision).toBe("mcp:1");
  });

  it("omits unsupported paths, schemas, and transports with stable reasons", () => {
    const { codeModeOutput: _, ...withoutTransport } = tool("bare");
    const described = describeTools(tool("bad.__proto__"), tool("unsupported", { type: 7 }), withoutTransport, { ...tool("provider"), codeMode: undefined });
    expect(described.omissions).toEqual([
      { path: "tools.bad.__proto__", reason: "unsupported executable path" },
      { path: "tools.unsupported", reason: "unsupported input schema" },
      { path: "tools.bare", reason: "incomplete code-mode transport contract" },
    ]);
    expect(described.callable.size).toBe(0);
  });

  it("allows an MCP namespace named searchCatalog because the discovery global is a separate binding", async () => {
    const described = describeTools(tool("searchCatalog.remote"));
    expect(described.omissions).toEqual([]);
    const runtime = makeScriptRuntime({ descriptors: described.descriptors, call: (name) => Effect.succeed(name), maxToolCalls: 5, maxLogBytes: 1024, maxTextBytes: 1024 });
    const result = await Effect.runPromise(runtime.execute("return [Object.keys(tools), await tools.searchCatalog.remote({}), searchCatalog({}).items.map((item) => item.path)]"));
    expect(result).toEqual({ ok: true, value: [["searchCatalog"], "searchCatalog.remote", ["tools.searchCatalog.remote"]] });
  });

  it("renders the documented content signature for described tools", () => {
    const rendered = createCatalogRenderer()(describeTools(tool("read")), []);
    expect(rendered).toContain("/** Parsed data when the tool's text output is a JSON object or array; otherwise the raw string. */");
    expect(rendered).toContain("content: unknown,");
  });
});
