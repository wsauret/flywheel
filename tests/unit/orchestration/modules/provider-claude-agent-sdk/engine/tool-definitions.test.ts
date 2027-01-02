/**
 * The tool definitions plugin against its host: the plugin's own hook module from the copy that an engine loads, over
 * the real socket, with a fake engine whose Code Mode tool runs the plugin's scripts and cuts a long result as the
 * engine does.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { serveToolDefinitions, TOOL_DEFINITIONS_SOCKET_VARIABLE, type ToolDefinitions } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/engine/tool-definitions.js";

const RESULT_CUT = 30_000;
const NEVER = new AbortController().signal;

interface Schema { readonly type: "object"; readonly [keyword: string]: unknown }
interface Definition { readonly name: string; readonly description: string; readonly inputSchema: Schema }
interface SessionStart { readonly cwd: string }
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the engine interface that the Claude engine passes to a plugin hook
type Start = ($: unknown, event: SessionStart, next: (event: SessionStart) => Promise<SessionStart>) => Promise<SessionStart>;

const served: ToolDefinitions[] = [];
afterEach(() => { for (const definitions of served.splice(0)) definitions.close(); });

function serve(options?: Parameters<typeof serveToolDefinitions>[0]): ToolDefinitions {
  const definitions = serveToolDefinitions(options);
  served.push(definitions);
  return definitions;
}

/** Starts the plugin in a fake engine that holds `tools`. `script` can hold back or replace a script's result. */
async function startPlugin(definitions: ToolDefinitions, tools: readonly Definition[], { codeMode = true, script = async (result: string): Promise<string | undefined> => result } = {}): Promise<void> {
  const plugin: { register(on: (event: string, hook: Start) => void): void } = await import(join(definitions.pluginPath, "hooks/register.js"));
  const describeTool = async (name: string) => tools.find((tool) => tool.name === name) ?? { error: `describeTool: no tool named ${name}.` };
  const engine = {
    env: { get: async (name: string) => name === TOOL_DEFINITIONS_SOCKET_VARIABLE ? definitions.socketPath : undefined },
    http: { fetch: async (url: string, { socketPath, ...init }: { socketPath: string; method: string; body: string }) => {
      const response = await fetch(url, { ...init, unix: socketPath });
      return { ok: response.ok, text: await response.text() };
    } },
    tool: {
      list: async () => [...(codeMode ? [{ name: "REPL" }] : []), ...tools.map(({ name }) => ({ name }))],
      call: async ({ code }: { code: string }) => {
        const answer: string = await runInNewContext(`(async () => ${code})()`, { describeTool });
        const result = await script(answer);
        return { result: result === undefined ? { error: "the script failed" } : { result: result.slice(0, RESULT_CUT) } };
      },
    },
  };
  let start: Start | undefined;
  plugin.register((event, hook) => { if (event === "session.start") start = hook; });
  await start?.(engine, { cwd: "/scratch" }, async (event) => event);
}

const tool = (name: string, inputSchema: Schema, description = "Does it."): Definition => ({ name, description, inputSchema });

describe("the tool definitions of a discovery engine", () => {
  test("a read answers each schema whole, also one longer than the engine's result cut with characters outside ASCII, and leaves out a tool that the engine does not offer", async () => {
    const definitions = serve();
    const long: Schema = { type: "object", properties: Object.fromEntries(Array.from({ length: 400 }, (_, index) => [`p${index}`, { type: "string", description: `\u{1F600} "${index}" \u2028\n`.repeat(20) }])) };
    const nested: Schema = { type: "object", properties: { a: { type: "object", properties: { b: { type: ["string", "null"], enum: ["x", null] } } } }, required: ["a"] };
    await startPlugin(definitions, [tool("mcp__docs__long", long), tool("mcp__docs__nested", nested, "")]);
    expect(JSON.stringify(long).length).toBeGreaterThan(RESULT_CUT);

    const found = await definitions.describe(["mcp__docs__long", "mcp__docs__nested", "mcp__docs__app_only"], NEVER);
    expect(new Map(found.map((entry) => [entry.name, entry]))).toEqual(new Map([
      ["mcp__docs__long", { name: "mcp__docs__long", description: "Does it.", input_schema: long }],
      ["mcp__docs__nested", { name: "mcp__docs__nested", description: "", input_schema: nested }],
    ]));
    // The same tools read again, after the plugin's first wait for work ended empty.
    expect(await definitions.describe(["mcp__docs__nested"], NEVER)).toHaveLength(1);
  });

  test("a plugin whose wait for work ends empty asks again and serves a later read", async () => {
    const definitions = serve({ nextHoldMs: 1 });
    await startPlugin(definitions, [tool("mcp__docs__read", { type: "object" })]);
    await Bun.sleep(15);
    expect(await definitions.describe(["mcp__docs__read"], NEVER)).toHaveLength(1);
  });

  test("a read fails with its reason when Code Mode is off, a script fails, its answer is no definition, or no plugin answers", async () => {
    const schema = [tool("mcp__docs__read", { type: "object" })];
    const off = serve();
    await startPlugin(off, schema, { codeMode: false });
    await expect(off.describe(["mcp__docs__read"], NEVER)).rejects.toMatchObject({ kind: "code-mode-off" });
    for (const answer of [undefined, "{\"name\":\"mcp__docs__read\",", "{\"name\":\"mcp__docs__read\",\"description\":\"\"}"]) {
      const broken = serve();
      await startPlugin(broken, schema, { script: async () => answer });
      await expect(broken.describe(["mcp__docs__read"], NEVER)).rejects.toMatchObject({ kind: "unreadable" });
    }
    await expect(serve({ readTimeoutMs: 5 }).describe(["mcp__docs__read"], NEVER)).rejects.toMatchObject({ kind: "timeout" });
  });

  test("a late answer of an aborted read never reaches the next read", async () => {
    const definitions = serve();
    const held = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    let calls = 0;
    await startPlugin(definitions, [tool("mcp__docs__read", { type: "object" })], { script: async (result) => {
      calls += 1;
      if (calls > 1) return result;
      asked.resolve();
      await held.promise;
      return JSON.stringify(tool("mcp__docs__read", { type: "object", title: "stale" }));
    } });
    const abort = new AbortController();
    const first = definitions.describe(["mcp__docs__read"], abort.signal);
    await asked.promise;
    abort.abort(new Error("cancelled"));
    await expect(first).rejects.toThrow("cancelled");
    const second = definitions.describe(["mcp__docs__read"], NEVER);
    held.resolve();
    expect(await second).toEqual([{ name: "mcp__docs__read", description: "Does it.", input_schema: { type: "object" } }]);
  });

  test("the close fails an open read and removes the plugin's copy", async () => {
    const definitions = serve();
    const read = definitions.describe(["mcp__docs__read"], NEVER);
    definitions.close();
    await expect(read).rejects.toMatchObject({ kind: "engine-stopped" });
    expect(existsSync(definitions.pluginPath)).toBe(false);
  });
});
