import { describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { createNestedToolDispatchBatch, type OpenNestedCall } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js";
import { safeToRepeat } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-catalog.js";
import { createToolConcurrencyGate } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js";
import type { DispatchedToolContext, RuntimeTool } from "../../../../../../src/orchestration/agent-runtime/tools/types.js";
import { RequestToolMap } from "../../../../../helpers/request-tool-surface.js";
import { eventPublisher, nestedContext, nestedTool } from "./_nested-tool-dispatch-fixtures.js";

/** A batch over `tools`, with the records of its calls. */
function batchOf(tools: readonly RuntimeTool[], options: { readonly firstCall?: number; readonly slots?: number } = {}) {
  const events: string[] = [];
  const batch = createNestedToolDispatchBatch({
    executionAdmission: () => ({ ok: true }), tools: new RequestToolMap(tools.map((tool) => [tool.name, tool])),
    context: nestedContext(), gate: createToolConcurrencyGate(options.slots ?? 10), parentToolUseId: "outer", publisher: eventPublisher(events),
    ...(options.firstCall === undefined ? {} : { firstCall: options.firstCall }),
  });
  return { batch, events };
}

/** A tool that runs until its call is aborted, and tells when it started. */
function endless(name: string, onStart: (context: DispatchedToolContext) => void = () => {}) {
  const started = Promise.withResolvers<void>();
  const tool = nestedTool(name, async (_input, context) => {
    onStart(context);
    started.resolve();
    await new Promise<void>((resolve) => { context.signal?.addEventListener("abort", () => resolve(), { once: true }); });
    return { content: "cut", outcome: "interrupted" };
  });
  return { tool, started: started.promise };
}

describe("the nested calls of a script at a planned replacement", () => {
  it("start none after the freeze, and leave only the calls that wait for a child session open", async () => {
    const agent = endless("agent", (context) => { context.script?.outlives(["session child"], "child"); });
    const slow = endless("slow");
    const queued = nestedTool("queued", async () => { throw new Error("must not run"); });
    const { batch, events } = batchOf([agent.tool, slow.tool, queued], { slots: 2 });
    const open: OpenNestedCall[] = [];
    const calls = [agent.tool, slow.tool, queued].map(({ name }) => Effect.runPromise(batch.execute(name, {}, undefined, undefined, { opened: (call) => { open.push(call); } })));
    await Promise.all([agent.started, slow.started]);

    batch.freeze();
    const late = Effect.runPromise(batch.execute("queued", {}));
    await Effect.runPromise(batch.close({ leaveChildren: true }));
    await Promise.all([...calls, late]);

    expect(open.map((call) => [call.toolUseId, call.started(), call.childSessionId()])).toEqual([
      ["outer#1", true, "child"], ["outer#2", true, undefined], ["outer#3", false, undefined],
    ]);
    expect(events.filter((event) => event.startsWith("result:")).toSorted()).toEqual(["result:outer#2:interrupted", "result:outer#3:interrupted", "result:outer#4:interrupted"]);
    expect(batch.nextCall()).toBe(5);
  });

  it("end when a close waits for the join that an earlier close began, and a close that leaves no child open ends the child's call too", async () => {
    const release = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const agent = endless("agent", (context) => { context.script?.outlives(["session child"], "child"); });
    const slow = nestedTool("slow", async () => {
      started.resolve();
      await release.promise;
      return { content: "late", outcome: "ok" };
    });
    const { batch, events } = batchOf([agent.tool, slow]);
    const calls = ["agent", "slow"].map((name) => Effect.runPromise(batch.execute(name, {})));
    await Promise.all([agent.started, started.promise]);
    let closes = 0;
    const closed = [{ leaveChildren: true }, {}].map((closing) => Effect.runPromise(batch.close(closing)).then(() => { closes += 1; }));
    await Bun.sleep(1);
    expect(closes).toBe(0);
    release.resolve();
    await Promise.all([...closed, ...calls]);
    expect(events.filter((event) => event.startsWith("result:")).map((event) => event.split(":")[1]).toSorted()).toEqual(["outer#1", "outer#2"]);
  });

  it("go on with the saved number, and wait again for a child under the id of the open call, whose input has its record", async () => {
    const reconnects: unknown[] = [];
    const agent = nestedTool("agent", async (_input, context) => {
      reconnects.push(context.script?.reconnects);
      return { content: "answer", outcome: "ok" };
    });
    const { batch, events } = batchOf([agent], { firstCall: 5 });
    await Effect.runPromise(batch.execute("agent", {}, undefined, undefined, { reconnects: { toolUseId: "outer#1", childSessionId: "child" } }));
    await Effect.runPromise(batch.execute("agent", {}));
    await Effect.runPromise(batch.close());

    expect(reconnects).toEqual(["child", undefined]);
    expect(events).toEqual(["result:outer#1:ok", "input:outer#5", "result:outer#5:ok"]);
    expect(batch.nextCall()).toBe(6);
  });
});

describe("a call that a planned replacement cut", () => {
  it.each([
    { call: { name: "read" }, input: { path: "a" }, repeats: true },
    { call: { name: "list" }, input: {}, repeats: true },
    { call: { name: "search" }, input: { pattern: "a" }, repeats: true },
    { call: { name: "read", registrationId: "read_file" }, input: { path: "a" }, repeats: true },
    { call: { name: "list", registrationId: "glob_files" }, input: {}, repeats: true },
    { call: { name: "code", registrationId: "code.llm" }, input: { prompt: "a" }, repeats: true },
    { call: { name: "bash", registrationId: "fetch.script" }, input: { method: "GET", url: "u" }, repeats: true },
    { call: { name: "bash", registrationId: "fetch.script" }, input: { method: "HEAD", url: "u" }, repeats: true },
    { call: { name: "bash", registrationId: "fetch.script" }, input: { method: "GET", url: "u", headers: ["accept"] }, repeats: false },
    { call: { name: "bash", registrationId: "fetch.script" }, input: { method: "GET", url: "u", body_bytes: 0 }, repeats: false },
    { call: { name: "bash", registrationId: "fetch.script" }, input: { method: "POST", url: "u" }, repeats: false },
    { call: { name: "write", registrationId: "write_file" }, input: { path: "a" }, repeats: false },
    { call: { name: "subagent", registrationId: "subagent.script" }, input: { prompt: "a" }, repeats: false },
    { call: { name: "bash" }, input: { command: "ls" }, repeats: false },
    { call: { name: "edit" }, input: {}, repeats: false },
    { call: { name: "mcp__server__list" }, input: {}, repeats: false },
  ])("of $call with $input runs again: $repeats", ({ call, input, repeats }) => {
    expect(safeToRepeat(call, input)).toBe(repeats);
  });
});
