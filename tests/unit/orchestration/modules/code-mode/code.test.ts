import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { boundedStringCodeModeOutput, type BoundedStringCodeModeOutput, type RuntimeTool, type ToolResult } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { codeModeRuntimeOver, codeToolOver, InProcessInvocationWorker, scriptedWorker, workerLog } from "../../../../helpers/code-mode-worker.js";
import { turnDispatchHarnesses } from "../../agent-runtime/_turn-dispatch.js";
import { codeToolFixtures, runtimeTool, sharedTool } from "./_code-tool-fixtures.js";

/** A shared tool's output type: the call resolves to the JSON document in its text, also when it failed. */
const jsonOutput: BoundedStringCodeModeOutput = {
  kind: "bounded-string",
  encode: (result) => ({ ...boundedStringCodeModeOutput.encode(result), script: "json" }),
};

const { codeModeService, fixture } = codeToolFixtures();
const { harness: turnHarness, makeContext } = turnDispatchHarnesses();

describe("code tool", () => {
  it("A code tool call dispatched by the loop runs nested calls through the batch that the dispatch seam built", async () => {
    const nestedIds: string[] = [];
    const read = runtimeTool("read", async (_input, context) => {
      nestedIds.push(context.toolUseId);
      return { content: "nested answer", outcome: "ok" };
    });
    const code = codeToolOver(new Map([[read.name, read]]), codeModeService());
    const call = { id: "call-code", name: "code", input: { source: "return (await tools.read({})).content" } };
    const turn = turnHarness({ tools: new Map([[code.name, code], [read.name, read]]) });
    turn.onToolUse(call);
    const { toolResults } = await turn.settle([call]);
    expect(toolResults.map(({ toolUseId, outcome, content }) => ({ toolUseId, outcome, content }))).toEqual([{ toolUseId: "call-code", outcome: "ok", content: [{ type: "text", text: "nested answer" }] }]);
    expect(nestedIds).toEqual(["call-code#1"]);
  });

  it("gives the model a result cut to its own budget once, saves the whole text, and keeps the turn budget", async () => {
    const code = codeToolOver(new Map(), codeModeService());
    const tools = new Map([[code.name, code]]);
    const expected = `${"a".repeat(32 * 1024)}${"z".repeat(32 * 1024)}`;
    const call = { id: "call-code", name: "code", input: { input: `return "${expected}"` } };
    const toolContext = makeContext();
    const turn = turnHarness({ tools, toolContext });
    turn.onToolUse(call);
    const [result] = (await turn.settle([call])).toolResults;
    expect(result?.outcome).toBe("ok");
    const text = result?.content[0]?.type === "text" ? result.content[0].text : "";
    // Above the 30,000-byte per-result cap, which would cut the budgeted text a second time.
    const budgeted = `Warning: truncated output (original token count: 16384)\nTotal output lines: 1\n\n${"a".repeat(20_000)}…6384 tokens truncated…${"z".repeat(20_000)}\n[Full output saved to `;
    expect(text.startsWith(budgeted)).toBe(true);
    const saved = text.slice(budgeted.length, -1);
    expect(text).toEndWith("]");
    expect(saved).toMatch(/^\.flywheel\/agent-outputs\/test-session\/code_[^\]]+\.txt$/);
    expect(await Bun.file(join(toolContext.executionCwd, saved)).text()).toBe(expected);

    const bounded = turnHarness({ tools, outputBound: { chars: 16_000, readsExempt: false, admit: () => {} } });
    bounded.onToolUse(call);
    const [replaced] = (await bounded.settle([call])).toolResults;
    expect(replaced?.content[0]?.type === "text" ? replaced.content[0].text : "").toStartWith("<persisted-output>");
  });

  it("lets the first line set the output budget up to the host ceiling", async () => {
    const run = fixture([], { maxOutputTokens: 10 });
    const expected = "x".repeat(64 * 1024);
    const raised = fixture([]);
    expect(await raised.tool.execute({ source: `// @options: {"max_output_tokens": 20000}\nreturn "${expected}"` }, raised.context)).toEqual({ outcome: "ok", content: expected });
    // Above the ceiling, the ceiling applies.
    const capped = await run.tool.execute({ source: `// @options: {"max_output_tokens": 20000}\nreturn "${expected}"` }, run.context);
    expect(capped.content).toBe(`Warning: truncated output (original token count: 16384)\nTotal output lines: 1\n\n${"x".repeat(20)}…16374 tokens truncated…${"x".repeat(20)}`);
    expect(capped.fullContent).toBe(expected);
  });

  it("refuses a malformed options line before any batch or Worker exists", async () => {
    const guests = workerLog(() => new InProcessInvocationWorker());
    const run = fixture([], {}, codeModeService({ openWorker: guests.openWorker }));
    let batches = 0;
    const inner = run.context.createNestedToolDispatchBatch;
    run.context.createNestedToolDispatchBatch = (options) => { batches++; return inner(options); };
    expect(await run.tool.execute({ source: '// @options: {"retries": 2}\nreturn 1' }, run.context)).toEqual({
      outcome: "error",
      content: "@options only supports `max_output_tokens`, `timeout_ms` and `background`; got `retries`\n\nThe script did not start.",
    });
    expect(await run.tool.execute({ source: "return 1\n// @options: {}" }, run.context)).toEqual({
      outcome: "error",
      content: "The // @options: line must be the first line of the input; found one on line 2\n\nThe script did not start.",
    });
    // A refusal that echoes a long key keeps within the diagnostic bound of 2,000 estimated tokens.
    const long = await run.tool.execute({ source: `// @options: {"${"k".repeat(20_000)}": 1}\nreturn 1` }, run.context);
    expect(String(long.content).length).toBeLessThan(8_200);
    expect(long.content).toEndWith("\n\nThe script did not start.");
    expect(long.fullContent).toContain("k".repeat(20_000));
    expect(guests.opened).toHaveLength(0);
    expect(batches).toBe(0);
  });

  it("resolves a shared tool's call to its value, rejects on its failure, and keeps the envelope of a code-only tool", async () => {
    const secret = ["Bearer", "fixturevalue123"].join(" ");
    const read = sharedTool("read", async (input) => input.fail === true
      ? { outcome: "error", content: `File not found: missing.txt, auth ${secret}` }
      : { outcome: "ok", content: "1|first line" });
    read.inputSchema = { type: "object", properties: { fail: { type: "boolean" } }, additionalProperties: false };
    const shell = sharedTool("bash", async () => ({ outcome: "error", content: '{"output":"oops","exit_code":2}' }), jsonOutput);
    const external = runtimeTool("server.lookup", async () => ({ outcome: "ok", content: '{"id":7}' }));
    const data = sharedTool("data", async () => ({ outcome: "ok", content: "for the model", scriptValue: { auth: secret, rows: [1, 2] } }));
    const run = fixture([read, shell, external, data]);
    const result = await run.tool.execute({
      source: [
        "const first = await tools.read({})",
        // An encoding of the message would pass the result's own redaction, so the rejection is redacted before it.
        "const failed = await tools.read({ fail: true }).then(() => 'resolved', (error) => btoa(error.message))",
        "const command = await tools.bash({})",
        "const envelope = await tools.server.lookup({})",
        "const { auth, rows } = await tools.data({})",
        "return { text: first, failed, exit: command.exit_code, envelope, auth: btoa(auth), rows: rows.length }",
      ].join("\n"),
    }, run.context);
    expect(result.outcome).toBe("ok");
    expect(JSON.parse(String(result.content))).toEqual({
      text: "1|first line",
      failed: btoa("File not found: missing.txt, auth [redacted secret]"),
      exit: 2,
      envelope: { outcome: "ok", content: { id: 7 } },
      auth: btoa("[redacted secret]"),
      rows: 2,
    });
    // Every nested call keeps its ordinary child evidence.
    expect(run.facts).toEqual([
      "input:outer#1", "result:outer#1:ok", "input:outer#2", "result:outer#2:error",
      "input:outer#3", "result:outer#3:error", "input:outer#4", "result:outer#4:ok",
      "input:outer#5", "result:outer#5:ok",
    ]);
  });

  it("returns text() items and the returned value as labelled items, and a failure after output with the calls it completed", async () => {
    const read = sharedTool("read", async () => ({ outcome: "ok", content: "contents" }));
    const run = fixture([read]);
    expect(await run.tool.execute({ source: 'text("alone")' }, run.context)).toEqual({ outcome: "ok", content: "alone" });
    expect(await run.tool.execute({ source: 'text("first"); text({ b: [1] }); return { c: 2 }' }, run.context)).toEqual({
      outcome: "ok",
      content: '==> text 1/3 <==\nfirst\n==> text 2/3 <==\n{"b":[1]}\n==> text 3/3 <==\n{\n  "c": 2\n}',
    });
    const failed = await run.tool.execute({ source: 'text(await tools.read({})); await tools.read({}); throw new Error("boom")' }, run.context);
    expect(failed.outcome).toBe("error");
    expect(failed.content).toStartWith("contents\n\nScript error:\nError: boom");
    expect(failed.content).toEndWith("\n\nTool calls that already ran; a failed script doesn't undo them:\n- read({})\n- read({})");
  });

  it("names the one call that failed the script and the last ten calls that ran, with short redacted inputs", async () => {
    const secret = ["Bearer", "fixturevalue123"].join(" ");
    const step = sharedTool("step", async ({ id }) => id === "bad" ? { outcome: "error", content: "no such step" } : { outcome: "ok", content: "done" });
    step.inputSchema = { type: "object", properties: { id: { type: "string" }, note: { type: "string" } } };
    const run = fixture([step]);
    const failed = await run.tool.execute({ source: `
      for (let index = 1; index <= 12; index++) await tools.step({ id: String(index), note: index === 12 ? "${secret} " + "n".repeat(400) : "" })
      await tools.step({ id: "bad" })` }, run.context);
    const text = String(failed.content);
    expect(text).toStartWith("Error: no such step");
    expect(text).toContain('\n\nFailed call: step({"id":"bad"})\n\nTool calls that already ran; a failed script doesn\'t undo them:\n- … 2 earlier calls\n- step({"id":"3","note":""})\n');
    const last = text.split("\n").at(-1);
    expect(last).toStartWith('- step({"id":"12","note":"[redacted secret] nnn');
    expect(last).toHaveLength("- step(".length + 150 + "…)".length);
    // Another error after a caught failure did not come from that call.
    const other = await run.tool.execute({ source: `await tools.step({ id: "1" }); await tools.step({ id: "bad" }).catch(() => {}); throw new Error("own")` }, run.context);
    expect(other.content).not.toContain("Failed call");
    expect(other.content).toEndWith('undo them:\n- step({"id":"1"})');
  });

  it("copies the call list from the pinned upstream slice with only its listed edits", async () => {
    const upstream = await Bun.file(new URL("script/upstream-script-calls.txt", import.meta.url)).text();
    expect(new Bun.CryptoHasher("sha256").update(upstream).digest("hex")).toBe("d90417219d6aaa2f771ffe3461f3f001faf79b992f6b5314bbfa2feb94a9adb2");
    const copy = await Bun.file(new URL("../../../../../src/orchestration/modules/code-mode/script/script-calls.ts", import.meta.url)).text();
    const edits = [
      ["export function failedCall", "function failedCall"],
      [', ended: "failed" | "cut") {', ") {"],
      ["export function ranCalls", "function ranCalls"],
      ['ended === "cut" ? "Tool calls that already ran; they are not undone:" : ', ""],
      ["  const [failed, ...others] = calls", "  const failed = calls"],
      ["if (failed === undefined || others.length > 0 || calls.length < 2)", "if (failed.length !== 1 || calls.length < 2)"],
      ["callLine(failed, FAILED_INPUT_CHARS)", "callLine(failed[0], 300)"],
      [' || call.status === "moved"', ""],
      [`\${call.status === "moved" ? " (moved to the background)" : ""}`, ""],
      ["  const { input } = call\n", "  const input = JSON.stringify(call.input ?? {})\n"],
      ["{head(input, limit)}", "{TextBoundary.head(input, limit)}"],
    ] as const;
    expect(edits.reduce((text, [edited, original]) => text.replace(edited, () => original), copy)).toEndWith(`\n${upstream}`);
  });

  it("ends at a shortened deadline with the output and completed calls so far, and names the call still running", async () => {
    const run = fixture([
      sharedTool("read", async () => ({ outcome: "ok", content: "done" })),
      sharedTool("bash", async (_input, context) => {
        const pending = Promise.withResolvers<void>();
        context.signal?.addEventListener("abort", () => pending.resolve(), { once: true });
        await pending.promise;
        return { outcome: "interrupted", content: "stopped" };
      }),
    ], { activeMs: 10_000 });
    const started = performance.now();
    const result = await run.tool.execute({ source: '// @options: {"timeout_ms": 30}\ntext(await tools.read({})); await tools.bash({})' }, run.context);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(result).toEqual({
      outcome: "error",
      content: "done\n\nScript error:\nExecution timed out after 30ms.\n\nTool calls that already ran; they are not undone:\n- read({})\nCalls still running when the program ended, whose effects may have completed: bash. Check their effects before you run them again.",
    });
    // An output budget smaller than the diagnostics cuts only the output, and the diagnostics stay whole.
    const diagnostics = "Script error:\nExecution timed out after 30ms.\n\nTool calls that already ran; they are not undone:\n- read({})\nCalls still running when the program ended, whose effects may have completed: bash. Check their effects before you run them again.";
    const whole = `${"x".repeat(400)}\n\n${diagnostics}`;
    const small = await run.tool.execute({ source: '// @options: {"timeout_ms": 30, "max_output_tokens": 8}\ntext("x".repeat(400)); await tools.read({}); await tools.bash({})' }, run.context);
    expect(small).toEqual({
      outcome: "error",
      content: `Warning: truncated output (original token count: ${Math.ceil(whole.length / 4)})\nTotal output lines: 8\n\n${"x".repeat(16)}…92 tokens truncated…${"x".repeat(16)}\n\n${diagnostics}`,
      fullContent: whole,
    });
    // A longer deadline does not extend the time that the script may hold its Worker.
    const capped = fixture([], { activeMs: 1 });
    expect(await capped.tool.execute({ source: '// @options: {"timeout_ms": 60000}\nwhile (true) {}' }, capped.context)).toEqual({ outcome: "error", content: "Execution timed out after 1ms of running time. Split the work into shorter scripts." });
  });

  it("runs five concurrent scripts with nested shared calls, the fifth after a Worker frees", async () => {
    const guests = workerLog(() => new InProcessInvocationWorker());
    let calls = 0;
    const run = fixture([sharedTool("read", async () => ({ outcome: "ok", content: `value-${++calls}` }))], {}, codeModeService({ openWorker: guests.openWorker }));
    const results = await Promise.all(Array.from({ length: 5 }, (_, index) =>
      run.tool.execute({ source: `const values = await Promise.all([tools.read({}), tools.read({})]); return "${index}:" + values.length` }, { ...run.context, toolUseId: `outer-${index}` })));
    expect(results).toEqual(Array.from({ length: 5 }, (_, index) => ({ outcome: "ok", content: `${index}:2` })));
    expect(calls).toBe(10);
    expect(guests.opened).toHaveLength(4);
  });

  it("answers a name that does not resolve with the interpreter's UnknownTool diagnostic, which names no callable tool", async () => {
    const names = Array.from({ length: 40 }, (_, index) => `server${index % 2}.tool_${index}`);
    const run = fixture(names.map((name) => runtimeTool(name, async () => ({ content: "unused", outcome: "ok" }))));
    const result = await run.tool.execute({ source: "return await tools.nope({})" }, run.context);

    // The suggestion line is the UnknownTool diagnostic's own; a refused call's ToolFailure has none.
    expect(result).toEqual({ outcome: "error", content: "Error: Unknown tool 'nope'. A script cannot call it. If it is in your own tool list, call it directly, outside the script.\n    at <program>:1:14\nUse searchCatalog to find the tools that a script can call." });
    expect(run.facts).toEqual(["validation:outer#1"]);

    const caught = await run.tool.execute({ source: "try { await tools.nope({}) } catch (error) { return error.message }" }, run.context);
    expect(caught).toEqual({ outcome: "ok", content: "Unknown tool 'nope'. A script cannot call it. If it is in your own tool list, call it directly, outside the script." });
  });

  it("gives the script the text of a direct tool's image and attaches the image to the script's result, also when the call failed", async () => {
    const shot = (data: string) => ({ type: "image", mediaType: "image/png", data }) as const;
    const read = sharedTool("read", async () => ({ outcome: "ok", content: [shot("aGk="), { type: "text", text: "(1x1)" }] }));
    const tap = sharedTool("tap", async () => ({ outcome: "error", content: [{ type: "text", text: "missed" }, shot("bm8=")] }));
    const run = fixture([read, tap]);
    const result = await run.tool.execute({ source: "return [await tools.read({}), await tools.tap({}).catch((error) => error.message)].join()" }, run.context);
    expect(result).toEqual({ outcome: "ok", content: [{ type: "text", text: "(1x1),missed" }, shot("aGk="), shot("bm8=")], imageCalls: ["outer#1", "outer#2"] });
  });

  it("refuses a script inside a script with the reason", async () => {
    const run = fixture([]);
    const result = await run.tool.execute({ source: "return await tools.code({ input: 'return 1' }).catch((error) => error.message)" }, run.context);
    expect(result).toEqual({ outcome: "ok", content: "Tool 'code' did not run. A script cannot start another script. Call it directly, outside the script." });
  });

  it("relays concurrent nested images in invocation order and keeps captions in the script result", async () => {
    const deferred = (result: ToolResult) => ({ ...Promise.withResolvers<ToolResult>(), result });
    const first = deferred({ outcome: "ok", content: [
      { type: "text", text: "caption" },
      { type: "image", mediaType: "image/png", data: "first-a" },
      { type: "image", mediaType: "image/png", data: "first-b" },
    ] });
    const second = deferred({ outcome: "ok", content: [
      { type: "image", mediaType: "image/png", data: "second-a" },
      { type: "image", mediaType: "image/png", data: "second-b" },
    ] });
    let secondInvoked!: () => void;
    const secondInvocation = new Promise<void>((resolve) => { secondInvoked = resolve; });
    const run = fixture([
      runtimeTool("first", () => first.promise),
      runtimeTool("second", () => { secondInvoked(); return second.promise; }),
    ]);

    const execution = run.tool.execute({ source: "return await Promise.all([tools.first({}), tools.second({})])" }, run.context);
    await secondInvocation;
    second.resolve(second.result);
    await Promise.resolve();
    first.resolve(first.result);
    const result = await execution;

    expect(result.outcome).toBe("ok");
    expect(run.facts.filter((fact) => fact.startsWith("result:")).sort()).toEqual(["result:outer#1:ok", "result:outer#2:ok"]);
    expect(result.content).toEqual([
      { type: "text", text: "[\n  {\n    \"outcome\": \"ok\",\n    \"content\": \"caption\"\n  },\n  {\n    \"outcome\": \"ok\",\n    \"content\": \"\"\n  }\n]" },
      { type: "image", mediaType: "image/png", data: "first-a" },
      { type: "image", mediaType: "image/png", data: "first-b" },
      { type: "image", mediaType: "image/png", data: "second-a" },
      { type: "image", mediaType: "image/png", data: "second-b" },
    ]);
    expect(result.imageCalls).toEqual(["outer#1", "outer#1", "outer#2", "outer#2"]);
  });

  it("parses JSON-document text for the script and redacts after parsing", async () => {
    const run = async (content: string) => {
      const nested = fixture([runtimeTool("fetch", async () => ({ outcome: "ok", content }))]);
      const result = await nested.tool.execute({ source: "const { content } = await tools.fetch({}); return { kind: typeof content, content }" }, nested.context);
      return JSON.parse(String(result.content));
    };
    expect(await run("{not json")).toEqual({ kind: "string", content: "{not json" });
    // The \u0020 escape hides the Bearer pattern from a text-level redactor.
    expect(await run('{"token":"Bearer\\u0020abcdefghijklmnop"}')).toEqual({ kind: "object", content: { token: "[redacted secret]" } });
  });

  it("counts relayed image data against the aggregate budget", async () => {
    const run = fixture([runtimeTool("image", async () => ({ outcome: "ok", content: [{ type: "image", mediaType: "image/png", data: "aGk=" }] }))], { maxAggregateResultBytes: 4 });
    const result = await run.tool.execute({ source: "await tools.image({}); return await tools.image({})" }, run.context);
    // The first image fits the budget and stays on the result; the second is refused.
    const [text, ...images] = Array.isArray(result.content) ? result.content : [];
    expect(result.outcome).toBe("error");
    expect(text?.type === "text" ? text.text : "").toContain("Nested tool results exceeded the 4-byte aggregate limit");
    expect(images).toEqual([{ type: "image", mediaType: "image/png", data: "aGk=" }]);
    expect(result.imageCalls).toEqual(["outer#1"]);
    expect(run.facts.filter((fact) => fact.startsWith("result:"))).toHaveLength(2);
  });

  it("keeps unknown names and non-object inputs refused at the shared boundary", async () => {
    let dispatched = 0;
    const replies: unknown[] = [];
    const guest = () => scriptedWorker((message, worker) => {
      if (message.type === "start") {
        worker.send({ type: "call", key: "call:0", name: "other.secret", input: {} });
        worker.send({ type: "call", key: "call:1", name: "own", input: "not an object" });
      }
      if (message.type !== "call-result") return;
      replies.push(message.reply);
      if (replies.length === 2) worker.send({ type: "result", outcome: "ok", sections: { value: "done" }, ending: "returned" });
    });
    const service = codeModeService({ openWorker: guest });
    const own = runtimeTool("own", async () => { dispatched++; return { outcome: "ok", content: "unused" }; });
    const sibling = runtimeTool("other.secret", async () => { dispatched++; return { outcome: "ok", content: "unused" }; });
    // The sibling request plans its own map from the same service; this one never holds it.
    codeToolOver(new Map([[sibling.name, sibling]]), service);
    const run = fixture([own], {}, service);
    expect(await run.tool.execute({ source: "unused by the scripted guest" }, run.context)).toEqual({ outcome: "ok", content: "done" });
    expect(replies).toEqual([
      { kind: "unresolved" },
      { kind: "ok", outcome: "error", content: expect.stringContaining("not an object") },
    ]);
    expect(dispatched).toBe(0);
    expect(run.facts).toEqual(["validation:outer#1", "validation:outer#2"]);
  });

  it("lets a nested name repair and JSON-text input reach the shared dispatcher", async () => {
    const inputs: unknown[] = [];
    const read = runtimeTool("demo.lookup", async input => { inputs.push(input); return { content: "ran", outcome: "ok" }; }, { type: "object", properties: { count: { type: "number" } }, required: ["count"] });
    const bash = runtimeTool("bash", async () => ({ content: "shell ran", outcome: "ok" }));
    const run = fixture([read, bash]);
    const shell = JSON.parse(String((await run.tool.execute({ source: "return await tools.Bash({})" }, run.context)).content));
    expect(shell).toEqual({ outcome: "ok", content: "Note: tool 'Bash' was read as 'bash'.\nshell ran" });
    run.facts.length = 0;
    const result = await run.tool.execute({ source: `return await tools.demo.Lookup('{"count":"2"}')` }, run.context);
    expect(result.outcome).toBe("ok");
    const reply = JSON.parse(String(result.content));
    expect(reply.outcome).toBe("ok");
    expect(reply.content).toContain("Note: the text value of `input` was read as an object.");
    expect(reply.content).toContain("tool 'demo.Lookup' was read as 'demo.lookup'");
    expect(inputs).toEqual([{ count: 2 }]);
    expect(run.facts).toEqual(["input:outer#1", "result:outer#1:ok"]);
    read.execute = async () => ({ outcome: "error", content: "EXPECTED FAILURE" });
    for (const name of ["lookup", "Lookup"]) {
      const failure = await run.tool.execute({
        source: `const r = await tools.demo.${name}({ count: 2 }); return { handled: r.outcome === "error", content: r.content }`,
      }, run.context);
      expect(failure.outcome).toBe("ok");
      const value = JSON.parse(String(failure.content));
      expect(value.handled).toBe(true);
      expect(value.content).toContain("EXPECTED FAILURE");
      if (name === "Lookup") expect(value.content).toStartWith("Note: tool 'demo.Lookup' was read as 'demo.lookup'.");
      else expect(value.content).toBe("EXPECTED FAILURE");
    }
  });

  it("refuses a script-only function that the agent's plan does not hold", async () => {
    const { tool, context, facts } = fixture([]);
    expect((await tool.execute({ source: 'return await agent("look").catch((error) => error.message)' }, context)).content).toBe("agent() is not available to this agent, because the subagent tool is not.");
    expect(facts).toEqual(["validation:outer#1"]);
  });

  it("enforces nested call and aggregate text limits", async () => {
    let calls = 0;
    const nested = runtimeTool("read", async () => { calls += 1; return { content: "payload", outcome: "ok" }; });
    const capped = fixture([nested], { maxToolCalls: 2, maxAggregateResultBytes: 100, activeMs: 10_000 });
    // The call over the limit ends the script, which cannot catch it and go on.
    for (const last of ["return await tools.read({})", "try { await tools.read({}) } catch {} return 'went on'", "tools.read({}); return 'went on'", "while (true) tools.read({}).catch(() => {})"]) {
      calls = 0;
      expect(await capped.tool.execute({ source: `searchCatalog({}); await tools.searchCatalog({}); await tools.read({}); await tools.read({}); ${last}` }, capped.context), last).toEqual({
        outcome: "error",
        content: "Execution exceeded its tool-call limit of 2.\n\nTool calls that already ran; a failed script doesn't undo them:\n- read({})\n- read({})",
      });
      expect(calls).toBe(2);
    }
    // Each script starts with a full budget.
    expect((await capped.tool.execute({ source: "await tools.read({}); await tools.read({}); return 'done'" }, capped.context)).content).toBe("done");

    const aggregate = fixture([nested], { maxAggregateResultBytes: 3 });
    const aggregateResult = await aggregate.tool.execute({ source: "return await tools.read({})" }, aggregate.context);
    expect(aggregateResult.outcome).toBe("error");
    expect(String(aggregateResult.content)).toContain("aggregate limit");
    // Only results that the script did not take yet count, so many calls one after another fit.
    const taken = fixture([nested], { maxAggregateResultBytes: 7 });
    expect((await taken.tool.execute({ source: "for (let i = 0; i < 5; i++) await tools.read({}); return 'done'" }, taken.context)).content).toBe("done");
    const together = await taken.tool.execute({ source: "return (await Promise.allSettled([tools.read({}), tools.read({})])).map(({ status }) => status).join()" }, taken.context);
    expect(together.content).toBe("fulfilled,rejected");
  });

  it("names the nested calls still running when the program ends", async () => {
    // The guest calls `done`, then `demo.pending`, and ends once the second call runs.
    const guest = scriptedWorker((message, worker) => {
      if (message.type === "start") worker.send({ type: "call", key: "call:0", name: "done", input: {} });
      if (message.type === "call-result") worker.send({ type: "call", key: "call:1", name: "demo.pending", input: {} });
    });
    const run = fixture([
      runtimeTool("done", async () => ({ content: "ok", outcome: "ok" })),
      runtimeTool("demo.pending", async (_input, context) => {
        guest.send({ type: "result", outcome: "ok", sections: { value: "returned" }, ending: "returned" });
        await new Promise((resolve) => context.signal?.addEventListener("abort", resolve, { once: true }));
        return { content: "stopped", outcome: "interrupted" };
      }),
    ], {}, codeModeService({ openWorker: () => guest }));
    const result = await run.tool.execute({ source: "unused by the scripted guest" }, run.context);
    expect(result).toEqual({
      outcome: "ok",
      content: "returned\nCalls still running when the program ended, whose effects may have completed: demo.pending. Check their effects before you run them again.",
    });
  });

  it("completes normally while the heap watchdog races", async () => {
    const run = fixture([], { maxHeapDeltaBytes: 8 * 1024 * 1024, heapSampleMs: 5 });
    const result = await run.tool.execute({ source: "return [1, 2, 3].map((value) => value * 2)" }, run.context);

    expect(result.outcome).toBe("ok");
    expect(JSON.parse(String(result.content))).toEqual([2, 4, 6]);
  });

  it("reuses prepared tools but not script variables until a new revision replaces the tools", async () => {
    const guests = workerLog(() => new InProcessInvocationWorker());
    const service = codeModeService({ openWorker: guests.openWorker });
    const { context } = fixture([], {}, service);
    const runtime = codeModeRuntimeOver(service);
    const codeAt = (revision: string, tool: RuntimeTool) => runtime.createTool(revision)(new Map([[tool.name, tool]]), []).tool;
    const read = runtimeTool("read", async () => ({ content: "read result", outcome: "ok" }));
    const write = runtimeTool("write", async () => ({ content: "write result", outcome: "ok" }));

    expect(await codeAt("mcp:1", read).execute({ source: "const previous = await tools.read({}); return previous.content" }, context)).toEqual({ outcome: "ok", content: "read result" });
    const held = await codeAt("mcp:1", read).execute({ source: 'const found = searchCatalog({ query: "read" }); return [typeof previous, found.items[0].path, (await tools.read({})).content]' }, context);
    expect(held).toEqual({ outcome: "ok", content: '[\n  "undefined",\n  "tools.read",\n  "read result"\n]' });
    expect(await codeAt("mcp:2", write).execute({ source: "return (await tools.write({})).content" }, context)).toEqual({ outcome: "ok", content: "write result" });

    expect(guests.opened).toHaveLength(1);
    const starts = guests.opened[0]?.hostMessages.flatMap((message) => message.type === "start" ? [{ revision: message.revision, descriptors: message.descriptors?.map(({ name }) => name) }] : []);
    expect(starts).toEqual([
      { revision: "mcp:1", descriptors: ["read"] },
      { revision: "mcp:1", descriptors: undefined },
      { revision: "mcp:2", descriptors: ["write"] },
    ]);
  });

  it("records bounded burst memory evidence", async () => {
    const nested = runtimeTool("read", async () => ({ content: "x".repeat(1_024), outcome: "ok" }));
    const before = process.memoryUsage().heapUsed;
    const run = fixture([nested]);
    const result = await run.tool.execute({ source: `return await Promise.all([${Array.from({ length: 50 }, () => "tools.read({})").join(",")}])` }, run.context);
    const peakDelta = process.memoryUsage().heapUsed - before;
    expect(result.outcome).toBe("ok");
    expect(run.facts.filter((fact) => fact.startsWith("result:"))).toHaveLength(50);
    expect(Number.isFinite(peakDelta)).toBe(true);
  });
});
