import type { NestedToolFactPublisher } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js";
import type { DispatchedToolContext, RuntimeTool } from "../../../../../../src/orchestration/agent-runtime/tools/types.js";
import { createSessionFactWriter, type SessionFactWriter } from "../../../../../../src/orchestration/session/persistence/session-fact-writer.js";
import { storedFact, type EventStoreAppend } from "../../../../../../src/infra/substrate/store/event-store-types.js";
import { dispatchedToolContext } from "../../../../../helpers/dispatched-tool-context.js";
import { discardingSessionFactWriter, refusingEventWriter } from "../../../../../helpers/event-writer-doubles.js";
import { projectFolders } from "../../../../../helpers/directories.js";

const FIXTURE_SECRET = ["Bearer", "fixturevalue123"].join(" ");

/** The dispatch context of an outer call in the session `session`, rooted at the working directory. */
export function nestedContext(): DispatchedToolContext {
  return dispatchedToolContext({
    executionCwd: process.cwd(),
    userDataRoot: "/scratch/test-account", ...projectFolders(process.cwd()),
    artifactScopeId: "session",
    retrievalSessionId: "session",
    sessionId: "session",
  });
}

/** A concurrency-safe read tool named `name` that takes an empty object. */
export function nestedTool(name: string, execute: RuntimeTool["execute"]): RuntimeTool {
  return {
    name,
    action: "file_read",
    description: name,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    isConcurrencySafe: true,
    execute,
  };
}

/** A publisher that records `<kind>:<toolUseId>` for each fact, with the output text or the result outcome. */
export function eventPublisher(events: string[]): NestedToolFactPublisher {
  return {
    input: (call) => { events.push(`input:${call.id}`); },
    validation: (call) => { events.push(`validation:${call.id}`); },
    output: (call, output) => { events.push(`output:${call.id}:${output}`); },
    result: (call, result) => { events.push(`result:${call.id}:${result.outcome}`); },
  };
}

/** A real session writer over a store that records appends in commit order. */
export function committingFactWriter(appends: EventStoreAppend[]): SessionFactWriter {
  return createSessionFactWriter({ sessionId: "session", writer: refusingEventWriter({
    append: async (event) => {
      appends.push(event);
      return storedFact(event, { position: appends.length, id: `event-${appends.length}`, seq: appends.length - 1 });
    },
  }) });
}

/** One nested result whose text parts hold a credential and about 160 KB of ordinary text. */
export function largeSecretResult(id: string): Parameters<NestedToolFactPublisher["result"]> {
  return [{ id, name: "probe", input: {} }, {
    content: [{ type: "text", text: `${id}\n${FIXTURE_SECRET}\n${"payload ".repeat(20_000)}` }, { type: "text", text: FIXTURE_SECRET }],
    outcome: "ok",
  }, { parentToolUseId: "outer" }];
}

/** A fact writer that records `<toolUseId>:redacted` or `<toolUseId>:raw` for each fact it stores, and refuses to store the facts of the refused tool use. */
export function resultRecordingWriter(records: string[], refusedToolUseId?: string): SessionFactWriter {
  return discardingSessionFactWriter({
    recordBatch: async () => { throw new Error("unused request audit"); },
    record: async (fact, contentRows) => {
      const toolUseId = "toolUseId" in fact.payload ? String(fact.payload.toolUseId) : "none";
      if (toolUseId === refusedToolUseId) return null;
      const stored = JSON.stringify([fact.payload, contentRows]);
      const redacted = stored.includes("[redacted secret]") && !stored.includes(FIXTURE_SECRET);
      records.push(`${toolUseId}:${redacted ? "redacted" : "raw"}`);
      return storedFact({ ...fact, aggregateId: "session:session", sessionId: "session", timestamp: Date.now() },
        { position: records.length, id: `event-${records.length}`, seq: records.length - 1 });
    },
    recordGuarded: async () => null,
    transaction: async (fn) => { fn(); },
    dispose: () => {},
  });
}
