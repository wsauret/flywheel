/**
 * Live proof of the Code Mode invocation Worker (EXS-2). Real Bun Workers run
 * the guest. The module's production `code` tool and process service own each
 * invocation. The real nested-dispatch batch publishes every nested terminal
 * through a durable SQLite fact writer, and MCP calls cross production
 * `createMcpConnection` to a loopback server. Unit tests prove the protocol
 * and the cleanup order with an in-process guest. Only real threads prove
 * where the work runs and how long cleanup takes.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { once } from "node:events";
import { join } from "node:path";
import { asAsyncEventWriter } from "../../../src/infra/substrate/store/event-store-types.js";
import { createSqliteEventStore } from "../../../src/infra/substrate/store/sqlite-event-store.js";
import { installedModules } from "../../../src/orchestration/module-contract/module-catalog.js";
import { createNestedToolDispatchBatch, createNestedToolFactPublisher } from "../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js";
import { createToolConcurrencyGate } from "../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js";
import { boundedStringCodeModeOutput, type DispatchedToolContext, type RuntimeTool, type ToolResult } from "../../../src/orchestration/agent-runtime/tools/types.js";
import { spawnInvocationWorker } from "../../../src/orchestration/modules/code-mode/invocation/worker-pool.js";
import type { CodeModeLimits } from "../../../src/orchestration/modules/code-mode/limits.js";
import { createCodeModeService, type CodeModeService } from "../../../src/orchestration/modules/code-mode/service.js";
import { createMcpNestedTool } from "../../../src/orchestration/modules/mcp/nested-tool.js";
import { createSessionFactWriter } from "../../../src/orchestration/session/persistence/session-fact-writer.js";
import { startLoopbackMcpServer, type LoopbackMcpServer } from "../../helpers/code-mode-loopback-mcp.js";
import { codeToolOver } from "../../helpers/code-mode-worker.js";
import { temporaryDirectories, projectFolders } from "../../helpers/directories.js";
import { dispatchedToolContext } from "../../helpers/dispatched-tool-context.js";

/** The EXS-2 ceilings from the approved plan. */
const HOST_GAP_CEILING_MS = 50;
const INTERRUPT_CEILING_MS = 250;
/** A soft budget small enough to cross quickly, far below the 512 MiB default. */
const TEST_HEAP_BUDGET_BYTES = 64 * 1024 * 1024;

const directories = temporaryDirectories();
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** Runs `work` while a 1 ms host interval records the longest gap between
 *  its ticks, including the interval still open when the work settles. */
async function hostTimerGap<T>(work: () => Promise<T>): Promise<{ readonly value: T; readonly gapMs: number }> {
  let previous = performance.now();
  let gapMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    gapMs = Math.max(gapMs, now - previous);
    previous = now;
  }, 1);
  try {
    const value = await work();
    gapMs = Math.max(gapMs, performance.now() - previous);
    return { value, gapMs };
  } finally {
    clearInterval(timer);
  }
}

/** Settles when `signal` aborts or after `ms`, whichever comes first. */
async function holdUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<void> {
  const ended = AbortSignal.any([AbortSignal.timeout(ms), ...(signal ? [signal] : [])]);
  if (!ended.aborted) await once(ended, "abort");
}

interface Terminal {
  readonly name: string;
  readonly outcome: ToolResult["outcome"];
  /** When the durable writer acknowledged the terminal fact. */
  readonly at: number;
}

interface LiveFixture {
  readonly mcp: LoopbackMcpServer;
  readonly service: CodeModeService;
  readonly code: RuntimeTool;
  readonly terminals: Terminal[];
  /** When each Worker the service opened fired `close`, by opening order. */
  readonly workerClosedAt: (number | undefined)[];
  /** The heap baseline each confirmed reset reported, in order. */
  readonly resetHeapBytes: number[];
  /** The most Workers that were open at one time. */
  maxOpenWorkers(): number;
  context(session: string, options?: { readonly signal?: AbortSignal; readonly output?: (text: string) => void }): DispatchedToolContext;
}

/** A host tool a script can call. */
function hostTool(name: string, execute: RuntimeTool["execute"]): RuntimeTool {
  return {
    name,
    action: "file_read",
    description: `${name} fixture`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    codeMode: "exclusive",
    codeModeOutput: boundedStringCodeModeOutput,
    isConcurrencySafe: true,
    execute,
  };
}

/** A direct tool a script can also call: it resolves to its text and rejects on failure. */
function sharedHostTool(name: string, execute: RuntimeTool["execute"]): RuntimeTool {
  return { ...hostTool(name, execute), codeMode: undefined, codeModeOutput: undefined };
}

async function liveFixture(options: { readonly limits?: Partial<CodeModeLimits>; readonly hostTools?: readonly RuntimeTool[] } = {}): Promise<LiveFixture> {
  // The executor composes its module catalog before any tool runs. The test
  // realm loads it on the first read, so read it here, outside every measurement.
  installedModules();
  const mcp = startLoopbackMcpServer();
  cleanups.push(() => mcp.close());
  const ports = await mcp.connect();
  const store = createSqliteEventStore(join(directories("code-mode-worker-"), "events.sqlite"));
  cleanups.push(async () => store.close());
  const terminals: Terminal[] = [];
  const workerClosedAt: (number | undefined)[] = [];
  const resetHeapBytes: number[] = [];
  let openWorkers = 0;
  let maxOpenWorkers = 0;
  const service = createCodeModeService({
    ...(options.limits ? { limits: options.limits } : {}),
    openWorker: () => {
      const worker = spawnInvocationWorker();
      const index = workerClosedAt.push(undefined) - 1;
      maxOpenWorkers = Math.max(maxOpenWorkers, ++openWorkers);
      worker.addEventListener("close", () => {
        openWorkers--;
        workerClosedAt[index] = performance.now();
      });
      worker.addEventListener("message", (event) => {
        if (event.data.type === "ready") resetHeapBytes.push(event.data.heapBytes);
      });
      return worker;
    },
  });
  cleanups.push(async () => { await service.dispose(); });
  const eligible = new Map<string, RuntimeTool>();
  for (const hit of ports.tools()) {
    const tool = createMcpNestedTool(ports, hit);
    eligible.set(tool.name, tool);
  }
  for (const tool of options.hostTools ?? []) eligible.set(tool.name, tool);
  const gate = createToolConcurrencyGate(10);

  return {
    mcp,
    service,
    code: codeToolOver(eligible, service),
    terminals,
    workerClosedAt,
    resetHeapBytes,
    maxOpenWorkers: () => maxOpenWorkers,
    context(session, contextOptions = {}) {
      const context = dispatchedToolContext({
        executionCwd: process.cwd(), userDataRoot: "/scratch/test-account", ...projectFolders(process.cwd()), artifactScopeId: session, sessionId: session, toolUseId: `outer-${session}`,
        retrievalSessionId: session,
        modelRequestId: `request-${session}`,
        sessionEventWriter: createSessionFactWriter({ sessionId: session, writer: asAsyncEventWriter(store) }),
        ...(contextOptions.signal ? { signal: contextOptions.signal } : {}),
        ...(contextOptions.output ? { onExecutionOutput: contextOptions.output } : {}),
      });
      const durable = createNestedToolFactPublisher(context);
      context.createNestedToolDispatchBatch = (batchOptions) => createNestedToolDispatchBatch({
        ...batchOptions, context, gate,
        executionAdmission: () => ({ ok: true }),
        publisher: {
          ...durable,
          result: async (call, result, meta) => {
            await durable.result(call, result, meta);
            terminals.push({ name: call.name, outcome: result.outcome, at: performance.now() });
          },
        },
      });
      return context;
    },
  };
}

/** Starts one outer `code` call that the test interrupts. `ready` settles
 *  once the guest has published `marker` through the host log mirror. */
function interruptible(fixture: LiveFixture, session: string, source: string, marker: string) {
  const controller = new AbortController();
  const ready = Promise.withResolvers<void>();
  const context = fixture.context(session, {
    signal: controller.signal,
    output: (text) => { if (text.includes(marker)) ready.resolve(); },
  });
  let settledAt: number | undefined;
  const outer = fixture.code.execute({ source }, context).finally(() => { settledAt = performance.now(); });
  return {
    ready: ready.promise,
    /** Aborts the outer call and returns when the abort was dispatched. */
    interrupt(): number {
      const dispatchedAt = performance.now();
      controller.abort();
      return dispatchedAt;
    },
    outer,
    settledAt: () => settledAt,
  };
}

describe("Code Mode invocation Worker", () => {
  it("parses an 8 MB MCP result in the Worker while host timers keep running", async () => {
    const fixture = await liveFixture();
    const source = "const result = await tools.loop.large({}); return { outcome: result.outcome, items: result.content.length, last: result.content.at(-1).index }";
    const { value, gapMs } = await hostTimerGap(() => fixture.code.execute({ source }, fixture.context("large")));
    expect(value.outcome).toBe("ok");
    expect(JSON.parse(String(value.content))).toEqual({ outcome: "ok", items: fixture.mcp.largeItemCount, last: fixture.mcp.largeItemCount - 1 });
    expect(fixture.terminals.map(({ name, outcome }) => ({ name, outcome }))).toEqual([{ name: "loop.large", outcome: "ok" }]);
    expect(gapMs).toBeLessThanOrEqual(HOST_GAP_CEILING_MS);
  }, 30_000);

  it("runs at most four invocations at once on four reused Workers and closes them at disposal", async () => {
    const fixture = await liveFixture();
    const source = "const result = await tools.loop.large({}); return result.content.length";
    const jobs = Array.from({ length: 12 }, (_, index) => fixture.code.execute({ source }, fixture.context(`capacity-${index % 3}`)));
    const results = await Promise.all(jobs);
    expect(results).toEqual(Array.from({ length: 12 }, () => ({ outcome: "ok", content: String(fixture.mcp.largeItemCount) })));
    expect(fixture.maxOpenWorkers()).toBe(4);
    expect(fixture.workerClosedAt).toEqual([undefined, undefined, undefined, undefined]);
    expect(fixture.terminals.filter(({ outcome }) => outcome === "ok")).toHaveLength(12);
    await fixture.service.dispose();
    expect(fixture.workerClosedAt.every((closedAt) => closedAt !== undefined)).toBe(true);
  }, 30_000);

  it("runs the next invocation on the same Worker with nothing of the previous one and from the collected baseline", async () => {
    const hold = hostTool("hold", async (_input, context) => {
      await holdUnlessAborted(20_000, context.signal);
      return { outcome: "ok", content: "stale reply" };
    });
    const echo = hostTool("echo", async () => ({ outcome: "ok", content: "fresh reply" }));
    const fixture = await liveFixture({ limits: { maxHeapDeltaBytes: TEST_HEAP_BUDGET_BYTES }, hostTools: [hold, echo] });
    // Each array of 300,000 parsed objects takes about 40 MiB of this
    // Worker's heap, so two of them together exceed the 64 MiB budget. The
    // last program passes only if it is not charged the garbage of the one
    // before it. (Bun does not count a large array of numbers in `heapUsed`,
    // so the garbage is objects.)
    const items = 300_000;
    const allocate = `JSON.parse("[" + "{\\"text\\":\\"left behind\\"},".repeat(${items}) + "{}]")`;
    expect(await fixture.code.execute({ source: "return 1" }, fixture.context("isolation"))).toEqual({ outcome: "ok", content: "1" });
    const leaving = [
      `var leakedVar = "var"; let leakedLet = "let"; function leakedFn() { return "fn" }`,
      `console.log("line of the first program")`,
      `new Promise(() => {})`,
      `tools.hold({})`,
      `const garbage = ${allocate}`,
      `return garbage.length`,
    ].join("\n");
    expect(await fixture.code.execute({ source: leaving }, fixture.context("isolation"))).toEqual({ outcome: "ok", content: `${items + 1}\n\nLogs:\nline of the first program\nCalls still running when the program ended, whose effects may have completed: hold. Check their effects before you run them again.` });
    const outputs: string[] = [];
    const probing = [
      `const probe = (read) => { try { return typeof read() } catch { return "unavailable" } }`,
      `const names = { leakedVar: probe(() => leakedVar), leakedLet: probe(() => leakedLet), leakedFn: probe(() => leakedFn), garbage: probe(() => garbage),`,
      `  globalThis: probe(() => globalThis), self: probe(() => self), process: probe(() => process),`,
      `  setTimeout: probe(() => setTimeout), postMessage: probe(() => postMessage), onmessage: probe(() => onmessage) }`,
      `const echoed = await tools.echo({})`,
      `return { names, bun: Object.keys(Bun), echoed: echoed.content, allocated: ${allocate}.length }`,
    ].join("\n");
    const probed = await fixture.code.execute({ source: probing }, fixture.context("isolation", { output: (text) => outputs.push(text) }));
    expect(probed.outcome).toBe("ok");
    expect(JSON.parse(String(probed.content))).toEqual({
      names: Object.fromEntries(["leakedVar", "leakedLet", "leakedFn", "garbage", "globalThis", "self", "process", "setTimeout", "postMessage", "onmessage"].map((name) => [name, "unavailable"])),
      // The file functions of a script, not the runtime of the Worker.
      bun: ["file", "write", "Glob"],
      echoed: "fresh reply",
      allocated: items + 1,
    });
    // The console carries only the nested row of this program's own call.
    expect(outputs).toEqual(["-> tools.echo {}"]);
    // One Worker served all three programs. The call the second program left
    // pending settled, with its stale reply, before that invocation ended,
    // and its reply never reached the next program.
    expect(fixture.workerClosedAt).toEqual([undefined]);
    expect(fixture.terminals.map(({ name }) => name)).toEqual(["hold", "echo"]);
    // No reset keeps a program for the Worker's life, so a baseline does not
    // grow with the programs before it. It can keep one value of a finished
    // program: JavaScriptCore scans the stack conservatively, and a heap
    // snapshot of such a Worker shows the array with no root and no holder
    // but its own interpreter cell. The baseline that the next program is
    // measured from includes that value, so no program pays for it. A
    // baseline that kept one measured 110 to 130 MiB above the first, more
    // than the 40 MiB of the array alone, and one without a collection 270 MiB.
    const programs = 6;
    for (let run = 1; run < programs; run++) expect((await fixture.code.execute({ source: `return ${allocate}.length` }, fixture.context("isolation"))).content).toBe(String(items + 1));
    const [clean = 0, ...later] = fixture.resetHeapBytes;
    expect(later).toHaveLength(programs + 1);
    expect(Math.max(...later) - clean).toBeLessThan(200 * 1024 * 1024);
  }, 30_000);

  it("does not charge a host allocation to the guest's heap budget", async () => {
    let hostGrowthBytes = 0;
    const allocate = hostTool("allocate", async (_input, context) => {
      const before = process.memoryUsage().heapUsed;
      // Four times the guest budget. The reported heap lags an allocation
      // until the collector runs, so hold it until this thread reports the
      // growth, then across eight more guest samples.
      const retained = Array.from({ length: TEST_HEAP_BUDGET_BYTES / 2 }, () => 1.5);
      while (hostGrowthBytes <= TEST_HEAP_BUDGET_BYTES && context.signal?.aborted !== true) {
        await holdUnlessAborted(25, context.signal);
        hostGrowthBytes = Math.max(hostGrowthBytes, process.memoryUsage().heapUsed - before);
      }
      await holdUnlessAborted(200, context.signal);
      return { outcome: "ok", content: `held ${retained.length}` };
    });
    const fixture = await liveFixture({ limits: { maxHeapDeltaBytes: TEST_HEAP_BUDGET_BYTES }, hostTools: [allocate] });
    const result = await fixture.code.execute({ source: "const held = await tools.allocate({}); return held.content" }, fixture.context("host-heap"));
    // The allocation really grew this thread's heap past the guest budget.
    expect(hostGrowthBytes).toBeGreaterThan(TEST_HEAP_BUDGET_BYTES);
    expect(result).toEqual({ outcome: "ok", content: `held ${TEST_HEAP_BUDGET_BYTES / 2}` });
  }, 30_000);

  it("charges a surviving guest allocation to its own invocation, not to a sibling", async () => {
    // The allocating program holds its array until its own sampler trips,
    // which ends the hold. The sibling holds until that invocation settled,
    // so its sampler runs across the whole life of the allocation.
    const allocatingSettled = Promise.withResolvers<void>();
    const hold = hostTool("hold", async (_input, context) => {
      await holdUnlessAborted(20_000, context.signal);
      return { outcome: "ok", content: "held" };
    });
    const outlast = hostTool("outlast", async (_input, context) => {
      await allocatingSettled.promise;
      await holdUnlessAborted(200, context.signal);
      return { outcome: "ok", content: "outlasted" };
    });
    const fixture = await liveFixture({ limits: { maxHeapDeltaBytes: TEST_HEAP_BUDGET_BYTES }, hostTools: [hold, outlast] });
    const [allocating, sibling] = await Promise.all([
      // The guest engine refuses one array of all these elements, so they arrive in four arrays.
      fixture.code.execute({ source: `const big = []; for (let chunk = 0; chunk < 4; chunk++) big.push(new Array(${TEST_HEAP_BUDGET_BYTES / 8}).fill(1.5)); await tools.hold({}); return big.length` }, fixture.context("allocating"))
        .finally(() => allocatingSettled.resolve()),
      fixture.code.execute({ source: "const held = await tools.outlast({}); return held.content" }, fixture.context("sibling")),
    ]);
    expect(allocating.outcome).toBe("error");
    expect(String(allocating.content)).toContain(`Execution exceeded the ${TEST_HEAP_BUDGET_BYTES}-byte heap growth budget.`);
    expect(sibling).toEqual({ outcome: "ok", content: "outlasted" });
    expect(fixture.terminals.map(({ name }) => name).toSorted()).toEqual(["hold", "outlast"]);
  }, 30_000);

  it("resolves direct tool values and rejections, returns text() items, and ends five concurrent scripts at a shortened deadline with nested work", async () => {
    const read = sharedHostTool("read", async () => ({ outcome: "ok", content: "read reply" }));
    const fail = sharedHostTool("fail", async () => ({ outcome: "error", content: "File not found: missing.txt" }));
    const hold = sharedHostTool("hold", async (_input, context) => {
      await holdUnlessAborted(20_000, context.signal);
      return { outcome: "interrupted", content: "stopped" };
    });
    const fixture = await liveFixture({ hostTools: [read, fail, hold] });
    // The script moved from `source` to `input`; both carry it.
    expect(await fixture.code.execute({ input: "text(await tools.read({})); return await tools.fail({}).catch((error) => error.message)" }, fixture.context("values"))).toEqual({
      outcome: "ok",
      content: "==> text 1/2 <==\nread reply\n==> text 2/2 <==\nFile not found: missing.txt",
    });
    const source = '// @options: {"timeout_ms": 2000}\ntext(await tools.read({})); await tools.hold({})';
    const started = performance.now();
    const results = await Promise.all(Array.from({ length: 5 }, (_, index) => fixture.code.execute({ source }, fixture.context(`deadline-${index}`))));
    // The four that only wait give up their Workers, so the fifth runs too, and each deadline goes on (ARCH-TOOLS-081).
    expect(performance.now() - started).toBeLessThan(10_000);
    const ran = "read reply\n\nScript error:\nExecution timed out after 2000ms.\n\nTool calls that already ran; they are not undone:\n- read({})\nCalls still running when the program ended, whose effects may have completed: hold. Check their effects before you run them again.";
    expect(results.map(({ content }) => content)).toEqual([ran, ran, ran, ran, ran]);
    expect(results.every(({ outcome }) => outcome === "error")).toBe(true);
    expect(fixture.maxOpenWorkers()).toBe(4);
    const outcomes = fixture.terminals.map(({ name, outcome }) => `${name}:${outcome}`);
    // One call of the first script, and one of each of the five.
    expect(outcomes.filter((entry) => entry === "read:ok")).toHaveLength(6);
    expect(outcomes.filter((entry) => entry === "fail:error")).toHaveLength(1);
    expect(outcomes.filter((entry) => entry === "hold:interrupted")).toHaveLength(5);
  }, 30_000);

  it("interrupts a computing guest within the ceiling, through Worker close and service idle", async () => {
    const fixture = await liveFixture();
    const run = interruptible(fixture, "compute", `console.log("spinning"); while (true) {}`, "spinning");
    await run.ready;
    const dispatchedAt = run.interrupt();
    expect(await run.outer).toEqual({ outcome: "interrupted", content: "Execution was interrupted by the user.\n\nLogs:\nspinning" });
    // Disposal settles only once no invocation is live, so it observes idle.
    await fixture.service.dispose();
    const idleAt = performance.now();
    expect(fixture.workerClosedAt[0] ?? Infinity).toBeLessThanOrEqual(run.settledAt() ?? -Infinity);
    expect(fixture.terminals).toEqual([]);
    expect(idleAt - dispatchedAt).toBeLessThanOrEqual(INTERRUPT_CEILING_MS);
  }, 30_000);

  it("interrupts a guest awaiting a pending MCP call within the ceiling, through host settlement and durable terminal", async () => {
    const fixture = await liveFixture();
    const run = interruptible(fixture, "pending", `console.log("calling"); return await tools.loop.pending({})`, "calling");
    await Promise.all([run.ready, fixture.mcp.pendingReceived(1)]);
    // The guest is parked on a bridge reply and receives no cancel: the host
    // terminates its Worker and closes the batch that owns the MCP request.
    const dispatchedAt = run.interrupt();
    expect(await run.outer).toEqual({ outcome: "interrupted", content: "Execution was interrupted by the user.\n\nLogs:\ncalling\nCalls still running when the program ended, whose effects may have completed: loop.pending. Check their effects before you run them again." });
    await fixture.mcp.pendingAbandoned(1);
    await fixture.service.dispose();
    const idleAt = performance.now();
    const settledAt = run.settledAt() ?? -Infinity;
    expect(fixture.workerClosedAt[0] ?? Infinity).toBeLessThanOrEqual(settledAt);
    expect(fixture.terminals.map(({ name, outcome }) => ({ name, outcome }))).toEqual([{ name: "loop.pending", outcome: "interrupted" }]);
    expect(fixture.terminals[0]?.at ?? Infinity).toBeLessThanOrEqual(settledAt);
    expect(idleAt - dispatchedAt).toBeLessThanOrEqual(INTERRUPT_CEILING_MS);
  }, 30_000);

  it("holds the outer call until a host call that ignores its abort really settles", async () => {
    const started = Promise.withResolvers<void>();
    let hostSettledAt: number | undefined;
    const stubborn = hostTool("stubborn", async () => {
      started.resolve();
      // Ignores its signal on purpose: only its own timer ends it.
      await Bun.sleep(400);
      hostSettledAt = performance.now();
      return { outcome: "ok", content: "finished anyway" };
    });
    const fixture = await liveFixture({ hostTools: [stubborn] });
    const run = interruptible(fixture, "stubborn", `console.log("calling"); return await tools.stubborn({})`, "calling");
    await Promise.all([run.ready, started.promise]);
    run.interrupt();
    expect(await run.outer).toEqual({ outcome: "interrupted", content: "Execution was interrupted by the user.\n\nLogs:\ncalling\nCalls still running when the program ended, whose effects may have completed: stubborn. Check their effects before you run them again." });
    const settledAt = run.settledAt() ?? -Infinity;
    expect(hostSettledAt ?? Infinity).toBeLessThanOrEqual(settledAt);
    expect(fixture.terminals.map(({ name }) => name)).toEqual(["stubborn"]);
    expect(fixture.terminals[0]?.at ?? Infinity).toBeLessThanOrEqual(settledAt);
    expect(fixture.workerClosedAt[0] ?? Infinity).toBeLessThanOrEqual(settledAt);
  }, 30_000);
});
