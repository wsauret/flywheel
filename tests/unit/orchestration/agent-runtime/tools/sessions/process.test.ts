import { describe, expect, it } from "bun:test";

import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js";
import type { BackgroundWorkResult } from "../../../../../../src/orchestration/session/control/background-work/background-work-types.js";
import type { BackgroundOutputRequest } from "../../../../../../src/orchestration/session/control/background-work/background-work-processes.js";
import { createProcessTool } from "../../../../../../src/orchestration/agent-runtime/tools/sessions/process.js";
import type { PersistentProcessRecord } from "../../../../../../src/infra/supervision/persistent/persistent-process-manager.js";
import { unusedChildSessionControl } from "../../../../../helpers/child-session-control.js";
import { dispatchedToolContext } from "../../../../../helpers/dispatched-tool-context.js";
import { projectFolders } from "../../../../../helpers/directories.js";

const context = dispatchedToolContext({
  executionCwd: "/repo",
  userDataRoot: "/repo/.test-account", ...projectFolders("/repo"),
  artifactScopeId: "process-test",
  retrievalSessionId: "process-test",
});

function deferredTask(): PromiseWithResolvers<BackgroundWorkResult> {
  return Promise.withResolvers<BackgroundWorkResult>();
}

describe("process tool", () => {
  it("lists a workflow once and exposes member session addresses in its status, not as extra child processes", async () => {
    const workflow = { id: "run-123", kind: "workflow" as const, name: "Review", state: "running" as const, addresses: ["t1 | parser | Review | running | working"] };
    const tool = createProcessTool(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }), unusedChildSessionControl({
      list: async () => [workflow],
      isChild: async (_parent, id) => id === workflow.id,
      status: async () => ({ ...workflow, progress: ["agent session: member-a | workflow run-123 | attempt attempt-a", "agent session: member-b | workflow run-123 | attempt attempt-b"] }),
    }));
    const caller = { ...context, sessionId: "parent" };
    const listed = await tool.execute({ action: "list" }, caller);
    expect(String(listed.content).match(/^- run-123 /gm)).toHaveLength(1);
    expect(listed.content).not.toContain("- member-a ");
    expect(listed.content).not.toContain("Persistent records");
    const status = await tool.execute({ action: "status", process_id: "run-123" }, caller);
    expect(status.content).toContain("agent session: member-a");
    expect(status.content).toContain("agent session: member-b");
    // The targeting rules reach an agent only beside a child's addresses; the
    // tool text names no optional capability (ARCH-CONTEXT-033).
    expect(status.content).toContain("Never substitute an agent session id for this child's process id.");
    expect(status.content).toContain("name item keys or agent ids from its status in targets for interrupt and resume");
    expect(tool.description).not.toMatch(/workflow|subagent/i);
    expect(JSON.stringify(tool.inputSchema)).not.toMatch(/workflow|subagent/i);
  });

  // A person's interrupt of the parent's turn reaches a pending Resume of its
  // child, so the call ends at once and the turn can end (PI-AGENT-020).
  it("passes the call's signal to a child's Resume and answers an interrupted Resume as interrupted", async () => {
    const interrupt = new AbortController();
    const pending = Promise.withResolvers<void>();
    const tool = createProcessTool(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }), unusedChildSessionControl({
      isChild: async () => true,
      resume: (_parent, _child, { signal } = {}) => new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => { reject(signal.reason) }, { once: true });
        pending.resolve();
      }),
    }));
    const resumed = tool.execute({ action: "resume", process_id: "run-123" }, { ...context, sessionId: "parent", signal: interrupt.signal });
    await pending.promise;
    interrupt.abort(new DOMException("interrupted", "AbortError"));
    expect(await resumed).toEqual({ content: "The Resume of child 'run-123' was interrupted before the child started again. Resume it later with action='resume' if its work is still needed.", outcome: "interrupted" });
  });

  // A Resume's own budget reaches the child controls; any other action, and a
  // budget below one call, is refused before it reaches them (PI-AGENT-139).
  it("passes a Resume's max_llm_calls to the child controls and refuses it elsewhere", async () => {
    const budgets: unknown[] = [];
    const tool = createProcessTool(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }), unusedChildSessionControl({
      isChild: async () => true,
      resume: async (_parent, _child, { turnBudget } = {}) => { budgets.push(turnBudget); return { ok: true }; },
    }));
    const call = (input: { readonly action: string; readonly max_llm_calls?: unknown }) => tool.execute({ process_id: "run-123", ...input }, { ...context, sessionId: "parent" });
    expect((await call({ action: "resume", max_llm_calls: 40 })).outcome).toBe("ok");
    expect((await call({ action: "resume", max_llm_calls: "none" })).outcome).toBe("ok");
    expect((await call({ action: "resume" })).outcome).toBe("ok");
    expect(await call({ action: "stop", max_llm_calls: 40 })).toMatchObject({ outcome: "error", content: "process max_llm_calls is only valid for resume." });
    expect(await call({ action: "resume", max_llm_calls: 0 })).toMatchObject({ outcome: "error", content: expect.stringContaining("max_llm_calls must be an integer of at least 1") });
    expect(budgets).toEqual([40, "none", undefined]);
  });

  // Interrupt is the default way to stop a child, and a Cancel is final
  // (PI-INTERACTION-115, PI-AGENT-072): the advertised guidance and the
  // answer to a Stop both say so, and a child that ended before the Stop
  // never reads as canceled or finished.
  it("teaches interrupt as the default and answers a child's Cancel as final", async () => {
    const stops: string[] = [];
    let answer: { ok: true; status: "cancelled" | "stopped" } | { ok: false; error: string } = { ok: true, status: "cancelled" };
    const tool = createProcessTool(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }), unusedChildSessionControl({
      isChild: async () => true,
      stop: async (_parent, child) => { stops.push(child); return answer; },
    }));
    for (const text of [
      "Interrupt is the default way to stop a child.",
      "stop cancels a child for good: a canceled child is final and never resumes.",
      "Do not cancel to pause, to free capacity, or because a child failed or stalled: interrupt a stalled child, resume a failed one, or report the blocker.",
      "Completed and canceled assignments cannot resume.",
      "Use message_session for a new assignment in a completed child conversation.",
    ]) expect(tool.description).toContain(text);
    const stop = () => tool.execute({ action: "stop", process_id: "child-1" }, { ...context, sessionId: "parent" });
    expect(await stop()).toEqual({ outcome: "ok", content: "Child 'child-1' is Canceled. This is final: it cannot resume. If any of its work is still needed, start new work for it." });
    // The person dropped the work, so the parent must not redo it on its own.
    answer = { ok: true, status: "stopped" };
    expect((await stop()).content).toBe("Child 'child-1' was already canceled by the person. It is final and cannot resume. Do not redo its work unless the person asks.");
    // A completed child, or a Cancel that was not confirmed, refuses in the
    // runtime's own words.
    answer = { ok: false, error: "This child completed; there is nothing to cancel." };
    expect(await stop()).toMatchObject({ outcome: "error", content: expect.stringContaining("This child completed; there is nothing to cancel.") });
    expect(stops).toEqual(["child-1", "child-1", "child-1"]);
  });

  // An unattended chat has no list_sessions and no person who reads its transcript (PI-AGENT-121).
  it("names neither list_sessions nor the person in an unattended chat, where every other run names both", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const [attended, unattended] = [createProcessTool(registry), createProcessTool(registry, undefined, true)];
    for (const text of ["Sessions that you did not start are in list_sessions.", "The person sees each interrupt"]) {
      expect(attended.description).toContain(text);
      expect(unattended.description).not.toContain(text);
    }
    expect(unattended.description).toContain("list returns the ids of your work; never guess an id from a log suffix.");
    expect((await attended.execute({ action: "list" }, context)).content).toBe("No managed processes and no children. Other sessions of this project are in list_sessions.");
    expect((await unattended.execute({ action: "list" }, context)).content).toBe("No managed processes and no children.");
  });

  it("acknowledges waits for all processes, caps estimates at one hour and refuses invalid durations", async () => {
    const tool = createProcessTool(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} }));
    const named = await tool.execute({ action: "wait", process_id: "p1" }, context);
    expect(named.outcome).toBe("ok");
    expect(named.content).toStartWith("process_id is ignored: a wait parks on every process that you started. Wait acknowledged for at most 240 seconds.");
    const capped = await tool.execute({ action: "wait", soft_timeout: 7200 }, context);
    expect(capped.outcome).toBe("ok");
    expect(capped.content).toStartWith("Wait acknowledged for at most 3600 seconds. You asked for 7200 seconds; the one-hour ceiling applies.");
    const estimated = await tool.execute({ action: "wait", soft_timeout: 600 }, context);
    expect(estimated.content).toStartWith("Wait acknowledged for at most 600 seconds. If managed work is running");
    for (const soft_timeout of [0, -1, Infinity, "7200"]) {
      expect((await tool.execute({ action: "wait", soft_timeout }, context)).outcome).toBe("error");
    }
  });

  it("lists commands by process ID, and lists a child only through the child controls, never from its registry record", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const tasks = ["background_command", "subagent", "workflow"].map((type, index) => {
      const done = deferredTask();
      registry.track({
        done: done.promise,
        meta: { id: `process-${index + 1}`, type, description: `${type} task`, toolUseId: `tool-${index + 1}` },
        kill: { run: () => {} },
      });
      return done;
    });
    const tool = createProcessTool(registry);

    const list = await tool.execute({ action: "list" }, context);
    expect(list.content).toContain("process-1");
    // A run with no session authority, such as a headless task, has no
    // child controls, so it lists no child.
    expect(list.content).not.toContain("process-2");
    expect(list.content).not.toContain("process-3");
    expect(list.content).not.toContain("tool-1");

    const status = await tool.execute({ action: "status", process_id: "process-2" }, context);
    expect(status.content).toContain("subagent task");
    expect(status.content).toContain("running");

    for (const done of tasks) done.resolve({ status: "completed", content: "finished" });
    await Promise.all(tasks.map((done) => done.promise));
    await Promise.resolve();

    const settled = await tool.execute({ action: "status", process_id: "process-2" }, context);
    expect(settled.content).toContain("completed");
  });

  it("stops and reads retained output by process ID after settlement", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const done = deferredTask();
    let stopSource: string | undefined;
    const requests: BackgroundOutputRequest[] = [];
    registry.track({
      done: done.promise,
      meta: { id: "build-1", type: "background_command", description: "build", toolUseId: "tool-build" },
      kill: { run: (source) => { stopSource = source; } },
      readOutput: (request) => {
        requests.push(request);
        return Promise.resolve(request.query ? "2 matching line(s):\n2: error: one\n4: error: two" : "Lines 2-3 of 4:\nerror: one\nfinish\n(1 more lines; continue with offset 3)");
      },
    });
    const tool = createProcessTool(registry);

    expect(await tool.execute({ action: "read_output", process_id: "build-1", offset: 1, limit: 2 }, context)).toMatchObject({
      outcome: "ok",
      content: expect.stringContaining("Lines 2-3 of 4"),
    });
    expect((await tool.execute({ action: "stop", process_id: "build-1" }, context)).outcome).toBe("ok");
    expect(stopSource).toBe("agent");
    expect(await tool.execute({ action: "stop", process_id: "build-1" }, context)).toEqual({
      outcome: "ok",
      content: "A stop of process 'build-1' is already under way. It settles when the process exits.",
    });

    done.resolve({ status: "failed", content: "stopped" });
    await done.promise;
    await Promise.resolve();
    expect(await tool.execute({ action: "read_output", process_id: "build-1", query: "error:" }, context)).toMatchObject({
      outcome: "ok",
      content: "2 matching line(s):\n2: error: one\n4: error: two",
    });
    expect(requests).toEqual([{ offset: 1, limit: 2 }, { limit: 100, query: "error:" }]);
  });

  it("lists, reports, and stops a background script, waits for it, and says that it has no output to read", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const done = deferredTask();
    registry.track({ done: done.promise, meta: { id: "code-bg-1", type: "code_script", description: "const rows = 1", toolUseId: "tool-code", leftItsCall: true }, script: () => ({ workerWait: { heldMs: () => 0, hold: () => undefined, wait: () => undefined }, latestOutput: () => undefined }), kill: { run: () => { done.resolve({ status: "failed", content: "stopped" }); } } });
    const tool = createProcessTool(registry);
    const run = (input: Parameters<typeof tool.execute>[0]) => tool.execute(input, context);
    expect((await run({ action: "list" })).content).toContain("- code-bg-1 | running | code_script | const rows = 1 (0s)");
    expect((await run({ process_id: "code-bg-1" })).content).toContain("code-bg-1 | running | code_script");
    expect(await run({ action: "read_output", process_id: "code-bg-1" })).toEqual({ outcome: "error", content: expect.stringContaining("Process 'code-bg-1' has no pull-readable output stream. The logs of a script arrive with its result.\n") });
    expect((await run({ action: "wait" })).outcome).toBe("ok");
    expect(registry.assertHandoffReady()).toMatchObject({ active: 1, activeDescriptions: ["const rows = 1"] });
    expect((await run({ action: "stop", process_id: "code-bg-1" })).outcome).toBe("ok");
    await done.promise;
    expect((await run({ process_id: "code-bg-1" })).content).toContain("code-bg-1 | cancelled | code_script");
  });

  it("retains agent cancellation as a settled process", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const done = deferredTask();
    registry.track({
      done: done.promise,
      meta: { id: "cancelled-child", type: "background_command", description: "Canceled command", toolUseId: "child-tool" },
      kill: { run: (source) => {
        expect(source).toBe("agent");
        done.resolve({ status: "cancelled", content: "Canceled" });
      } },
    });
    const tool = createProcessTool(registry);
    await tool.execute({ action: "stop", process_id: "cancelled-child" }, context);
    await done.promise;
    expect(registry.processRecord("cancelled-child")?.status).toBe("cancelled");
    expect((await tool.execute({ action: "list" }, context)).content).toContain("cancelled");
  });

  it("keeps list and direct lookup bounded after settled history eviction", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const settled = Array.from({ length: 101 }, (_, index) => {
      const done = deferredTask();
      registry.track({
        done: done.promise,
        meta: { id: `history-${index}`, type: "background_command", description: `history ${index}`, toolUseId: `tool-history-${index}` },
        readOutput: () => Promise.resolve(`Lines 1-1 of 1:\noutput ${index}`),
      });
      done.resolve({ status: "completed", content: "done" });
      return done.promise;
    });
    await Promise.all(settled);
    await Promise.resolve();
    const tool = createProcessTool(registry);

    const list = await tool.execute({ action: "list" }, context);
    if (typeof list.content !== "string") throw new TypeError("expected process list text");
    // The header, 100 rows, and the line that names list_sessions.
    expect(list.content.split("\n")).toHaveLength(102);
    expect(list.content).not.toContain("history-0 |");
    expect(list.content).toContain("history-100 |");
    expect((await tool.execute({ action: "status", process_id: "history-0" }, context)).outcome).toBe("error");
    expect((await tool.execute({ action: "read_output", process_id: "history-100" }, context)).content).toContain("output 100");
  });

  it("answers a status without a process ID with the process list", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const tool = createProcessTool(registry);
    const list = await tool.execute({ action: "list" }, context);

    expect(await tool.execute({ action: "status" }, context)).toEqual(list);
    expect(await tool.execute({ action: "status", process_id: "" }, context)).toEqual(list);
    expect(await tool.execute({}, context)).toMatchObject({ outcome: "ok", content: `Note: omitted action was read as status.\n${list.content}` });
    expect(await tool.execute({ action: "stop" }, context)).toMatchObject({ outcome: "error" });
  });

  it("lists persistent metadata without reading spools and manages the record while the client is open", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const record: PersistentProcessRecord = {
      id: "persistent:server",
      pid: 42,
      command: ["bun", "run", "serve"],
      spool: { directory: "/spool", stdoutPath: "/spool/stdout", stderrPath: "/spool/stderr" },
      startedAtMs: Date.now() - 2_000,
      status: "running",
      stdoutBytes: 12,
      stderrBytes: 0,
    };
    const calls: string[] = [];
    const persistentProcesses = {
      launch: async () => record,
      list: async () => [record],
      read: async (_id: string, stream: "stdout" | "stderr", offset: number) => {
        calls.push(`read:${offset}`);
        const text = stream === "stdout" ? "hello\nworld" : "";
        return { data: new TextEncoder().encode(text.slice(offset)), nextOffset: text.length, eof: true };
      },
      stop: async (id: string) => { calls.push(`stop:${id}`); return "terminated" as const; },
      release: async () => {},
      close: () => {},
    };
    const persistentContext = { ...context, persistentProcesses };
    const tool = createProcessTool(registry);

    const list = await tool.execute({ action: "list" }, persistentContext);
    expect(list.content).toContain("persistent:server");
    expect(list.content).toContain("Persistent records are unavailable after host exit.");
    expect(calls).toEqual([]);

    const status = await tool.execute({ action: "status", process_id: record.id }, persistentContext);
    expect(status.content).toContain("running");
    expect(calls).toEqual([]);

    const output = await tool.execute({ action: "read_output", process_id: record.id, limit: 1 }, persistentContext);
    expect(output.content).toContain("world");
    expect(calls[0]).toBe("read:0");

    expect((await tool.execute({ action: "stop", process_id: record.id }, persistentContext)).outcome).toBe("ok");
    expect(calls).toContain("stop:persistent:server");
  });

  it("reports an unsettled persistent stop as an ownership error", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const record: PersistentProcessRecord = {
      id: "persistent:unsettled",
      pid: 48,
      command: ["server"],
      spool: { directory: "/spool", stdoutPath: "/spool/stdout", stderrPath: "/spool/stderr" },
      startedAtMs: Date.now(),
      status: "running",
      stdoutBytes: 0,
      stderrBytes: 0,
    };
    const persistentProcesses = {
      launch: async () => record,
      list: async () => [record],
      read: async () => ({ data: new Uint8Array(), nextOffset: 0, eof: true }),
      stop: async () => "unsettled" as const,
      release: async () => {},
      close: () => {},
    };

    const result = await createProcessTool(registry).execute(
      { action: "stop", process_id: record.id },
      { ...context, persistentProcesses },
    );

    expect(result.outcome).toBe("error");
    expect(result.content).toContain("Termination was not confirmed");
    expect(result.content).toContain("ownership remains managed");
  });

  it("scans a large persistent spool with bounded reads and retained output", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const bytes = new TextEncoder().encode(Array.from({ length: 30_000 }, (_, index) => `line-${index}`).join("\n"));
    const record: PersistentProcessRecord = {
      id: "persistent:scan", pid: 44, command: ["server"],
      spool: { directory: "/spool", stdoutPath: "/spool/stdout", stderrPath: "/spool/stderr" },
      startedAtMs: Date.now(), status: "running", stdoutBytes: bytes.byteLength, stderrBytes: 0,
    };
    const requests: number[] = [];
    const persistentProcesses = {
      launch: async () => record,
      list: async () => [record],
      read: async (_id: string, _stream: "stdout" | "stderr", offset: number, maxBytes: number) => {
        requests.push(maxBytes);
        const data = bytes.slice(offset, offset + maxBytes);
        return { data, nextOffset: offset + data.byteLength, eof: offset + data.byteLength >= bytes.byteLength };
      },
      stop: async () => "terminated" as const,
      release: async () => {},
      close: () => {},
    };

    const result = await createProcessTool(registry).execute({ action: "read_output", process_id: record.id, offset: 29_990, limit: 3 }, { ...context, persistentProcesses });
    expect(result.content).toContain("Lines 29991-29993 of 30000");
    expect(result.content.length).toBeLessThan(1_000);
    expect(requests.length).toBeGreaterThan(1);
    expect(Math.max(...requests)).toBe(64 * 1024);
  });

  it("numbers persistent lines by the last frame of each redrawn line", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const bytes = new TextEncoder().encode("start\r\n 10%\r 50%\r100%\ndone\r\r\nlast\n");
    const record: PersistentProcessRecord = {
      id: "persistent:progress", pid: 46, command: ["server"],
      spool: { directory: "/spool", stdoutPath: "/spool/stdout", stderrPath: "/spool/stderr" },
      startedAtMs: Date.now(), status: "running", stdoutBytes: bytes.byteLength, stderrBytes: 0,
    };
    const persistentProcesses = {
      launch: async () => record,
      list: async () => [record],
      read: async (_id: string, _stream: "stdout" | "stderr", offset: number, maxBytes: number) => {
        const data = bytes.slice(offset, offset + maxBytes);
        return { data, nextOffset: offset + data.byteLength, eof: offset + data.byteLength >= bytes.byteLength };
      },
      stop: async () => "terminated" as const,
      release: async () => {},
      close: () => {},
    };

    const result = await createProcessTool(registry).execute({ action: "read_output", process_id: record.id, offset: 1, limit: 2 }, { ...context, persistentProcesses });
    expect(result.content).toBe("Lines 2-3 of 4:\n100%\ndone\n(1 more lines; continue with offset 3)");
  });

  it("reads persistent stderr backward before stdout and preserves combined order", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const stdout = new TextEncoder().encode("out-1\nout-2\nout-3");
    const stderr = new TextEncoder().encode("err-1\nerr-2");
    const record: PersistentProcessRecord = {
      id: "persistent:combined", pid: 45, command: ["server"],
      spool: { directory: "/spool", stdoutPath: "/spool/stdout", stderrPath: "/spool/stderr" },
      startedAtMs: Date.now(), status: "running", stdoutBytes: stdout.byteLength, stderrBytes: stderr.byteLength,
    };
    const streams: string[] = [];
    const persistentProcesses = {
      launch: async () => record,
      list: async () => [record],
      read: async (_id: string, stream: "stdout" | "stderr", offset: number, maxBytes: number) => {
        streams.push(stream);
        const source = stream === "stdout" ? stdout : stderr;
        const data = source.slice(offset, offset + maxBytes);
        return { data, nextOffset: offset + data.byteLength, eof: offset + data.byteLength >= source.byteLength };
      },
      stop: async () => "terminated" as const,
      release: async () => {},
      close: () => {},
    };

    const result = await createProcessTool(registry).execute({ action: "read_output", process_id: record.id, limit: 3 }, { ...context, persistentProcesses });

    expect(streams[0]).toBe("stderr");
    expect(result.content).toContain("out-3\nerr-1\nerr-2");
  });

  it("keeps persistent query scanning bounded and globally numbered", async () => {
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const stdout = new TextEncoder().encode("alpha\nneedle-out");
    const stderr = new TextEncoder().encode("needle-err\nomega");
    const record: PersistentProcessRecord = {
      id: "persistent:query", pid: 46, command: ["server"],
      spool: { directory: "/spool", stdoutPath: "/spool/stdout", stderrPath: "/spool/stderr" },
      startedAtMs: Date.now(), status: "running", stdoutBytes: stdout.byteLength, stderrBytes: stderr.byteLength,
    };
    const requests: number[] = [];
    const persistentProcesses = {
      launch: async () => record,
      list: async () => [record],
      read: async (_id: string, stream: "stdout" | "stderr", offset: number, maxBytes: number) => {
        requests.push(maxBytes);
        const source = stream === "stdout" ? stdout : stderr;
        const data = source.slice(offset, offset + maxBytes);
        return { data, nextOffset: offset + data.byteLength, eof: offset + data.byteLength >= source.byteLength };
      },
      stop: async () => "terminated" as const,
      release: async () => {},
      close: () => {},
    };

    const result = await createProcessTool(registry).execute({ action: "read_output", process_id: record.id, query: "needle" }, { ...context, persistentProcesses });

    expect(result.content).toContain("2: needle-out");
    expect(result.content).toContain("3: needle-err");
    expect(Math.max(...requests)).toBeLessThanOrEqual(64 * 1024);
  });
});

describe("process tool: persistent terminal newlines", () => {
  it("does not add a line after terminal LF, CRLF, or CR and preserves intentional blank lines", async () => {
    for (const [output, expected] of [["alpha\n", "of 1:\nalpha"], ["alpha\r\n", "of 1:\nalpha"], ["alpha\r", "of 1:\nalpha"], ["alpha\n\n", "of 2:\nalpha\n"]] as const) {
      const bytes = new TextEncoder().encode(output);
      const record: PersistentProcessRecord = {
        id: `persistent:newline-${bytes.byteLength}`, pid: 47, command: ["server"],
        spool: { directory: "/spool", stdoutPath: "/spool/stdout", stderrPath: "/spool/stderr" },
        startedAtMs: Date.now(), status: "running", stdoutBytes: bytes.byteLength, stderrBytes: 0,
      };
      const persistentProcesses = {
        launch: async () => record, list: async () => [record],
        read: async (_id: string, _stream: "stdout" | "stderr", offset: number, maxBytes: number) => {
          const data = bytes.slice(offset, offset + maxBytes);
          return { data, nextOffset: offset + data.byteLength, eof: offset + data.byteLength >= bytes.byteLength };
        },
        stop: async () => "terminated" as const, release: async () => {}, close: () => {},
      };

      const result = await createProcessTool(createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} })).execute(
        { action: "read_output", process_id: record.id, offset: 0 },
        { ...context, persistentProcesses },
      );
      expect(result.content).toContain(expected);
    }
  });
});
