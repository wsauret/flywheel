import { describe, expect, onTestFinished, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createToolGate } from "../../../../../../src/orchestration/modules/provider-claude-agent-sdk/query/tool-gate.js";

const READ_SCHEMA = { type: "object" as const, properties: { path: { type: "string" } }, required: ["path"] };
const BASH_SCHEMA = { type: "object" as const, properties: { command: { type: "string" } } };
// A short-form tool's open object root (ARCH-CONTEXT-038).
const SHORT_FORM_SCHEMA = { type: "object" as const, properties: { open: { type: "array", items: { type: "object", additionalProperties: true } } }, additionalProperties: true };
const TOOLS = [
  { name: "read", description: "Reads a file.", inputSchema: READ_SCHEMA },
  { name: "bash", description: "Runs a command.", inputSchema: BASH_SCHEMA },
  { name: "web", description: "Researches the web. Call with {} to read its full contract first.", inputSchema: SHORT_FORM_SCHEMA },
];

/** The gate's server, reached as the CLI reaches it: through an MCP client over a linked transport. */
async function connectedGate() {
  const gate = createToolGate(TOOLS);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await gate.server.connect(serverSide);
  const client = new Client({ name: "claude-cli", version: "0.0.0" });
  await client.connect(clientSide);
  const call = (name: string, toolUseId: string) => client.callTool({ name, arguments: {}, _meta: { "claudecode/toolUseId": toolUseId } });
  onTestFinished(() => client.close());
  return { gate, client, call };
}

/** Lets pending transport messages run without a real timer. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
}

describe("the bridge tool gate", () => {
  test("declares the raw tool schemas, each always loaded and with the result size annotation, and only the tools capability", async () => {
    const { client } = await connectedGate();

    expect(client.getServerCapabilities()).toEqual({ tools: {} });
    expect((await client.listTools()).tools).toEqual([
      { name: "read", description: "Reads a file.", inputSchema: READ_SCHEMA, _meta: { "anthropic/alwaysLoad": true, "anthropic/maxResultSizeChars": 500_000 } },
      { name: "bash", description: "Runs a command.", inputSchema: BASH_SCHEMA, _meta: { "anthropic/alwaysLoad": true, "anthropic/maxResultSizeChars": 500_000 } },
      { name: "web", description: "Researches the web. Call with {} to read its full contract first.", inputSchema: SHORT_FORM_SCHEMA, _meta: { "anthropic/alwaysLoad": true, "anthropic/maxResultSizeChars": 500_000 } },
    ]);
  });

  test("each delivered result answers one call, and closing refuses waiting and later calls", async () => {
    const { gate, call } = await connectedGate();
    let answered = false;
    const first = call("read", "toolu_a").then((result) => { answered = true; return result; });
    await settle();
    expect(answered).toBe(false);

    gate.deliver([
      { toolUseId: "toolu_a", content: [{ type: "text", text: "A" }, { type: "text", text: "more" }] },
      { toolUseId: "toolu_b", content: [{ type: "text", text: "B" }] },
    ]);
    expect(await first).toEqual({ content: [{ type: "text", text: "A" }, { type: "text", text: "more" }] });
    expect(await call("bash", "toolu_b")).toEqual({ content: [{ type: "text", text: "B" }] });

    const repeated = call("bash", "toolu_b");
    await settle();
    gate.deliver([{ toolUseId: "toolu_unused", content: [{ type: "text", text: "never sent" }] }]);
    gate.close();

    expect((await repeated).isError).toBe(true);
    expect(await call("bash", "toolu_unused")).toMatchObject({ isError: true, content: [{ type: "text", text: "The host did not return a result for this call." }] });
  });
});
