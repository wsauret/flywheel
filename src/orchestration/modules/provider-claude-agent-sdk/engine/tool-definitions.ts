import type { JsonValue } from "../../../../infra/providers/auth/bounded-json.js";
import { DebugLog } from "../../../../infra/diagnostics/debug-log.js";
import { asRecord } from "../../../../infra/guards/record.js";
import { ClaudeToolDefinitionsError, type CapturedTool, type ClaudeDiscoveryEngine } from "../../../../infra/providers/claude-engine.js";
import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js";
import { servePluginGate } from "./step-gate.js";
import pluginManifest from "./tool-definitions-plugin/plugin.json" with { type: "json" };
import pluginHooks from "./tool-definitions-plugin/hooks/hooks.json" with { type: "json" };
import pluginHookModule from "./tool-definitions-plugin/hooks/register.js.txt";

/** The plugin's own files by their path in each engine's private copy (the step gate's plugin explains the form). */
const TOOL_DEFINITIONS_PLUGIN_FILES = {
  ".claude-plugin/plugin.json": JSON.stringify(pluginManifest),
  "hooks/hooks.json": JSON.stringify(pluginHooks),
  "hooks/register.js": pluginHookModule,
};
/** The engine variable through which the plugin finds the host's socket. */
export const TOOL_DEFINITIONS_SOCKET_VARIABLE = "TOOL_DEFINITIONS_SOCKET";

/** How long the plugin's request for the next read stays open. The engine ends a plugin's request after 30 s. */
const NEXT_HOLD_MS = 20_000;
/** How long one read may take, from the ask to the last definition. A definition of 290,000 characters takes 4 s. */
const READ_TIMEOUT_MS = 30_000;

/** One read of tool definitions, from the host's ask until every named tool is answered. */
interface Read {
  readonly id: number;
  readonly tools: readonly string[];
  readonly unanswered: Set<string>;
  readonly found: CapturedTool[];
  readonly outcome: PromiseWithResolvers<readonly CapturedTool[]>;
}

/** The host side of the tool definitions plugin of one discovery engine. */
export interface ToolDefinitions extends Pick<ClaudeDiscoveryEngine, "describe"> {
  readonly socketPath: string;
  /** The plugin folder that the engine names in the SDK's documented `plugins` option. */
  readonly pluginPath: string;
  /** Fails an open read, stops answering, and removes the plugin's copy. */
  close(): void;
}

/**
 * Serves the tool definitions plugin of one discovery engine on a private Unix socket. The plugin asks `/next` for a
 * read, which answers empty after `nextHoldMs`, and posts each definition at `/definition`, or `/unavailable` when
 * the engine runs without Code Mode. An answer to a read that ended is dropped.
 */
export function serveToolDefinitions({ nextHoldMs = NEXT_HOLD_MS, readTimeoutMs = READ_TIMEOUT_MS } = {}): ToolDefinitions {
  let reads = 0;
  let current: Read | undefined;
  /** Whether the plugin took `current`. */
  let taken = false;
  let wake = Promise.withResolvers<void>();

  const nextRead = async (): Promise<object> => {
    if (current === undefined || taken) await Promise.race([wake.promise, Bun.sleep(nextHoldMs)]);
    if (current === undefined || taken) return {};
    taken = true;
    return { read: current.id, tools: current.tools };
  };

  const settle = (read: Read, tool: string, text: unknown): void => {
    if (!read.unanswered.delete(tool)) return;
    const definition = typeof text === "string" ? toolDefinition(tool, text) : undefined;
    if (definition === undefined) read.outcome.reject(new ClaudeToolDefinitionsError("unreadable"));
    else if (definition !== "unknown") read.found.push(definition);
    if (read.unanswered.size === 0) read.outcome.resolve(read.found);
  };

  const gate = servePluginGate({
    prefix: "tool-definitions-", files: TOOL_DEFINITIONS_PLUGIN_FILES,
    onRejected: (bytes) => { DebugLog.record({ type: "provider.claude_sdk.tool_definitions.rejected", payload: { bytes } }); },
    answer: (path, body) => {
      if (path === "/next") return nextRead();
      const answer = asRecord(body);
      if (typeof answer?.["read"] !== "number") return undefined;
      const read = current?.id === answer["read"] ? current : undefined;
      switch (path) {
        case "/definition":
          if (typeof answer["tool"] !== "string") return undefined;
          if (read !== undefined) settle(read, answer["tool"], answer["text"]);
          return {};
        case "/unavailable":
          read?.outcome.reject(new ClaudeToolDefinitionsError("code-mode-off"));
          return {};
        default: return undefined;
      }
    },
  });

  return {
    socketPath: gate.socketPath,
    pluginPath: gate.pluginPath,
    async describe(tools, signal) {
      if (current !== undefined) throw new Error("A read of tool definitions is already open");
      if (tools.length === 0) return [];
      reads += 1;
      const read: Read = { id: reads, tools, unanswered: new Set(tools), found: [], outcome: Promise.withResolvers() };
      current = read;
      taken = false;
      wake.resolve();
      wake = Promise.withResolvers();
      const timer = setTimeout(() => { read.outcome.reject(new ClaudeToolDefinitionsError("timeout")); }, readTimeoutMs);
      try {
        return await awaitWithAbortSignal(read.outcome.promise, signal);
      } finally {
        clearTimeout(timer);
        current = undefined;
      }
    },
    close: () => {
      current?.outcome.reject(new ClaudeToolDefinitionsError("engine-stopped"));
      wake.resolve();
      gate.close();
    },
  };
}

/** The definition in the JSON text of a `describeTool` answer, "unknown" when the engine has no such tool for the
 *  model, or undefined for any other answer. */
function toolDefinition(tool: string, text: string): CapturedTool | "unknown" | undefined {
  let parsed: JsonValue;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const answer = asRecord(parsed);
  if (typeof answer?.["error"] === "string") return "unknown";
  const schema = asRecord(answer?.["inputSchema"]);
  const description = answer?.["description"];
  if (answer?.["name"] !== tool || schema === undefined || typeof description !== "string") return undefined;
  return { name: tool, description, input_schema: schema };
}
