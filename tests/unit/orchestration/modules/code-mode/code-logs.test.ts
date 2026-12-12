import { describe, expect, it, spyOn } from "bun:test";
import { Effect } from "effect";
import type { RuntimeTool } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { codeToolFixtures, runtimeTool } from "./_code-tool-fixtures.js";

const TEXT_INPUT: RuntimeTool["inputSchema"] = { type: "object", properties: { text: { type: "string" } }, required: ["text"] };
const { fixture } = codeToolFixtures();

function captureLogTimers() {
  const callbacks = new Map<Parameters<typeof clearTimeout>[0], () => void>();
  const originalClear = globalThis.clearTimeout;
  const originalTimeout = globalThis.setTimeout;
  const timeout = spyOn(globalThis, "setTimeout").mockImplementation(new Proxy(originalTimeout, {
    apply(target, _receiver, args: Parameters<typeof setTimeout>) {
      if (args[1] !== 50) return target(...args);
      const handle = target(() => {}, 0);
      originalClear(handle);
      callbacks.set(handle, () => { args[0](...args.slice(2)); });
      return handle;
    },
  }));
  const clear = spyOn(globalThis, "clearTimeout").mockImplementation(new Proxy(originalClear, {
    apply(target, _receiver, args: Parameters<typeof clearTimeout>) {
      callbacks.delete(args[0]);
      target(...args);
    },
  }));
  return {
    callbacks,
    tick() {
      const current = [...callbacks.values()];
      callbacks.clear();
      for (const flush of current) flush();
    },
    restore() { timeout.mockRestore(); clear.mockRestore(); },
  };
}

describe("code tool logs and live output", () => {
  it("bounds default logs without truncating the return or retaining later small lines", async () => {
    const run = fixture([]);
    const expected = "r".repeat(16 * 1024);
    const result = await run.tool.execute({
      source: `console.log("prefix"); console.log("x".repeat(50 * 1024)); console.log("later"); return "${expected}"`,
    }, run.context);
    const [returned, logs] = String(result.content).split("\n\nLogs:\n");
    expect(returned).toBe(expected);
    expect(logs?.length).toBeLessThan(200);
    expect(logs).toBe("prefix\n[2 more console lines dropped after the 51200-byte retention budget]");
    expect(run.outputs.at(-1)).toBe("prefix\n[2 more console lines dropped after the 51200-byte retention budget]");
  });

  it("redacts a retained private-key prefix whose END line is cut without consuming the return", async () => {
    const begin = `-----BEGIN ${"RSA PRIVATE KEY"}-----`;
    const end = `-----END ${"RSA PRIVATE KEY"}-----`;
    const body = "private-body";
    const run = fixture([], { maxLogBytes: Buffer.byteLength(`${begin}\n${body}\n`) });
    const result = await run.tool.execute({
      source: `console.log(${JSON.stringify(begin)}); console.log(${JSON.stringify(body)}); console.log(${JSON.stringify(end)}); console.log("later"); return "full-return"`,
    }, run.context);
    expect(result.content).toBe("full-return\n\nLogs:\n[redacted secret]");
    expect(run.outputs.at(-1)).toBe("[redacted secret]\n\n");
    expect(JSON.stringify(result)).not.toContain(body);
  });

  it("keeps complete-mode redaction for untruncated logs and returned values", async () => {
    const incomplete = `-----BEGIN ${"PRIVATE KEY"}-----\nordinary-incomplete-body`;
    const run = fixture([], { maxLogBytes: 1 });
    const result = await run.tool.execute({
      source: `console.log("dropped"); return ${JSON.stringify(incomplete)}`,
    }, run.context);
    expect(String(result.content).startsWith(incomplete)).toBe(true);
    const untruncated = fixture([]);
    const logs = await untruncated.tool.execute({ source: `console.log(${JSON.stringify(incomplete)}); return "done"` }, untruncated.context);
    expect(logs.content).toBe(`done\n\nLogs:\n${incomplete}`);
  });

  it("does not let a nested END expose a truncated console private-key body at any flush", async () => {
    const begin = `-----BEGIN ${"RSA PRIVATE KEY"}-----`;
    const end = `-----END ${"RSA PRIVATE KEY"}-----`;
    const body = "console-private-body";
    const nested = runtimeTool("read", async () => ({ content: "ok", outcome: "ok" }), TEXT_INPUT);
    const run = fixture([nested], { maxLogBytes: Buffer.byteLength(`${begin}\n${body}\n`) });
    const timers = captureLogTimers();
    try {
      const result = await run.tool.execute({
        source: `console.log(${JSON.stringify(begin)}); await tools.read({text: ${JSON.stringify(end)}}); console.log(${JSON.stringify(body)}); console.log(${JSON.stringify(end)}); return "full-return"`,
      }, run.context);
      for (const output of run.outputs) expect(output).not.toContain(body);
      const row = `-> tools.read ${JSON.stringify({ text: end })}`;
      expect(run.outputs).toEqual([
        `${begin}\n${row}`,
        `[redacted secret]\n${row}\n\n`,
      ]);
      expect(result.content).toBe("full-return\n\nLogs:\n[redacted secret]");
      expect(timers.callbacks.size).toBe(0);
      timers.tick();
      expect(run.outputs).toHaveLength(2);
    } finally {
      timers.restore();
    }
  });

  it("keeps incomplete untruncated console text when only nested previews overflow", async () => {
    const incomplete = `-----BEGIN ${"PRIVATE KEY"}-----\nordinary-incomplete-body`;
    const nested = runtimeTool("read", async () => ({ content: "ok", outcome: "ok" }), TEXT_INPUT);
    const run = fixture([nested]);
    const result = await run.tool.execute({
      source: `console.log(${JSON.stringify(incomplete)}); await tools.read({text: "x".repeat(50 * 1024)}); console.log("tail"); return "done"`,
    }, run.context);
    const notice = "[1 additional nested input previews omitted]";
    expect(run.outputs).toEqual([`${incomplete}\n${notice}`, `${incomplete}\ntail\n${notice}`]);
    expect(result.content).toBe(`done\n\nLogs:\n${incomplete}\ntail`);
  });

  it("keeps nested rows between original multiline and empty console entries after redaction", async () => {
    const begin = `-----BEGIN ${"PRIVATE KEY"}-----`;
    const end = `-----END ${"PRIVATE KEY"}-----`;
    const first = `before\n${begin}\nprivate-first\n`;
    const last = `private-last\n${end}\nafter\n`;
    const run = fixture([runtimeTool("read", async () => ({ content: "ok", outcome: "ok" }))]);
    const result = await run.tool.execute({
      source: `console.log(${JSON.stringify(first)}); await tools.read({}); console.log(""); await tools.read({}); console.log(${JSON.stringify(last)}); console.log(""); return "done"`,
    }, run.context);
    expect(run.outputs.at(-1)).toBe([
      "before\n[redacted secret]\n\n",
      "-> tools.read {}",
      "",
      "-> tools.read {}",
      "\n\nafter\n",
      "",
    ].join("\n"));
    expect(result.content).toBe("done\n\nLogs:\nbefore\n[redacted secret]\nafter\n\n");
  });

  it("appends warnings and logs as labelled sections", async () => {
    const run = fixture([]);
    const result = await run.tool.execute({ source: 'console.log("observed"); Promise.reject(new Error("boom")); return "done"' }, run.context);

    expect(result.content).toBe("done\n\nWarnings:\n- [ExecutionFailure] Unhandled rejection from an un-awaited promise: Error: boom\n\nLogs:\nobserved");
    expect(result.details).toBeUndefined();
  });

  it("streams deeply redacted nested-start breadcrumbs only through cumulative parent output", async () => {
    const nested = runtimeTool("context7.resolve-library-id", async () => ({ content: "done", outcome: "ok" }), { type: "object", properties: { nested: { type: "object" } }, required: ["nested"] });
    const run = fixture([nested]);
    const secret = ["Bearer", "fixturevalue123"].join(" ");
    await run.tool.execute({ source: `return await Promise.all([tools.context7["resolve-library-id"]({ nested: { token: "${secret}" } }), tools.context7["resolve-library-id"]({ nested: { token: "safe" } })])` }, run.context);

    expect(run.outputs).toHaveLength(2);
    expect(run.outputs[0]).toBe('-> tools.context7["resolve-library-id"] {"nested":{"token":"[redacted secret]"}}');
    expect(run.outputs[1]).toBe('-> tools.context7["resolve-library-id"] {"nested":{"token":"[redacted secret]"}}\n-> tools.context7["resolve-library-id"] {"nested":{"token":"safe"}}');
    expect(run.outputs.join("\n")).not.toContain(secret);
    expect(run.facts.some((fact) => fact.startsWith("output:"))).toBe(false);
  });

  it("interleaves small nested rows at retained console positions and keeps terminal logs console-only", async () => {
    const run = fixture([runtimeTool("read", async () => ({ content: "ok", outcome: "ok" }))]);
    const result = await run.tool.execute({ source: `console.log("before"); await tools.read({}); console.log("between"); await tools.read({}); console.log("after"); return "done"` }, run.context);
    expect(run.outputs).toEqual([
      "before\n-> tools.read {}",
      "before\n-> tools.read {}\nbetween\n-> tools.read {}",
      "before\n-> tools.read {}\nbetween\n-> tools.read {}\nafter",
    ]);
    expect(result.content).toBe("done\n\nLogs:\nbefore\nbetween\nafter");

    // A call starts where the program makes it, also when the program awaits it later.
    await run.tool.execute({ source: `console.log("before"); const both = Promise.all([tools.read({}), (console.log("between"), tools.read({}))]); console.log("after"); await both` }, run.context);
    expect(run.outputs.at(-1)).toBe("before\n-> tools.read {}\nbetween\n-> tools.read {}\nafter");
  });

  it("publishes count-only feedback immediately on every nested start after prefix saturation", async () => {
    let started = 0;
    const atStart: string[] = [];
    const nested = runtimeTool("read", async () => {
      started++;
      atStart.push(run.outputs.at(-1)!);
      return { content: "ok", outcome: "ok" };
    }, TEXT_INPUT);
    const run = fixture([nested]);
    const result = await run.tool.execute({
      source: `await tools.read({text: "a".repeat(30_000)}); await tools.read({text: "b".repeat(30_000)}); await tools.read({text: "later-small"}); await tools.read({text: "last"}); return "done"`,
    }, run.context);
    expect(started).toBe(4);
    expect(run.outputs).toEqual(atStart);
    for (let index = 1; index < 4; index++) expect(atStart[index]).toContain(`[${index} additional nested input previews omitted]`);
    expect(result.content).toBe("done");
    expect(run.outputs[0]).toBe(`-> tools.read {"text":"${"a".repeat(30_000)}"}`);
    for (const output of run.outputs) {
      expect(Buffer.byteLength(output)).toBeLessThan(50 * 1024 + 100);
      expect(output).not.toContain("later-small");
      expect(output).not.toContain('"last"');
      expect(output).not.toContain("bbb");
    }
  });

  it("redacts each complete incoming nested row before applying the whole-row budget", async () => {
    const run = fixture([runtimeTool("read", async () => ({ content: "ok", outcome: "ok" }))]);
    const begin = `-----BEGIN ${"PRIVATE KEY"}-----`;
    const end = `-----END ${"PRIVATE KEY"}-----`;
    const inner = run.context.createNestedToolDispatchBatch;
    run.context.createNestedToolDispatchBatch = (options) => inner({
      ...options,
      onNestedStart: () => options.onNestedStart?.(`-> fixture ${begin}\n${"private-body".repeat(6_000)}\n${end}`),
    });
    await run.tool.execute({ source: "await tools.read({}); await tools.read({}); return 1" }, run.context);
    expect(run.outputs).toEqual(["-> fixture [redacted secret]", "-> fixture [redacted secret]\n-> fixture [redacted secret]"]);
  });

  it("publishes cumulative log snapshots and flushes the final tail once", async () => {
    const run = fixture([]);
    const source = `${Array.from({ length: 65 }, (_, index) => `console.log("line-${index}")`).join(";")}; return "done"`;
    const result = await run.tool.execute({ source }, run.context);
    expect(result.outcome).toBe("ok");
    expect(run.outputs).toHaveLength(1);
    expect(run.outputs[0]?.split("\n")).toHaveLength(65);
    expect(run.outputs[0]).toContain("line-64");
  });

  it("coalesces logs on the trailing timer and cancels the final timer with no after-close output", async () => {
    const timers = captureLogTimers();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const run = fixture([runtimeTool("pause", async () => {
      started.resolve();
      await release.promise;
      return { content: "ok", outcome: "ok" };
    })]);
    const inner = run.context.createNestedToolDispatchBatch;
    run.context.createNestedToolDispatchBatch = (options) => inner({ ...options, onNestedStart: () => {} });
    try {
      const execution = run.tool.execute({
        source: `const pending = tools.pause({}); for (let i = 0; i < 65; i++) console.log("line", i); await pending; console.log("tail"); return "done"`,
      }, run.context);
      await started.promise;
      // Let the guest reach its explicit await without advancing the captured timer.
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(run.outputs).toEqual([]);
      expect(timers.callbacks.size).toBe(1);
      timers.tick();
      expect(run.outputs).toHaveLength(1);
      expect(run.outputs[0]).toContain("line 64");
      release.resolve();
      await execution;
      expect(run.outputs).toHaveLength(2);
      expect(run.outputs[1]).toEndWith("tail");
      expect(timers.callbacks.size).toBe(0);
      timers.tick();
      expect(run.outputs).toHaveLength(2);
    } finally {
      release.resolve();
      timers.restore();
    }
  });

  it("redacts outer source, logs, result values, and details", async () => {
    const run = fixture([]);
    const secret = ["Bearer", "fixturevalue123"].join(" ");
    const result = await run.tool.execute({ source: `console.log("${secret}"); return "${secret}"` }, run.context);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(run.outputs.join("\n")).not.toContain(secret);
    expect(JSON.stringify(result)).toContain("[redacted secret]");
  });

  it("closes the log publisher even when the nested batch close rejects", async () => {
    const timers = captureLogTimers();
    const run = fixture([]);
    const inner = run.context.createNestedToolDispatchBatch;
    run.context.createNestedToolDispatchBatch = (options) => {
      const batch = inner(options);
      return { ...batch, close: () => Effect.die(new Error("terminal publication failed")) };
    };

    try {
      await expect(run.tool.execute({ source: 'console.log("buffered"); return 1' }, run.context)).rejects.toThrow("terminal publication failed");
      expect(run.outputs).toEqual(["buffered"]);
      expect(timers.callbacks.size).toBe(0);
      timers.tick();
      expect(run.outputs).toEqual(["buffered"]);
    } finally {
      timers.restore();
    }
  });
});
