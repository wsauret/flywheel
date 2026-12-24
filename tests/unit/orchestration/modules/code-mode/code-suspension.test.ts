import { afterEach, describe, expect, it, jest, spyOn } from "bun:test";
import { Effect } from "effect";
import { Log } from "../../../../../src/infra/diagnostics/log.js";
import { asRecord } from "../../../../../src/infra/guards/record.js";
import type { ToolResult } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import type { GuestMessage, HostMessage } from "../../../../../src/orchestration/modules/code-mode/invocation/invocation-protocol.js";
import { CODE_MODE_LIMITS, type CodeModeLimits } from "../../../../../src/orchestration/modules/code-mode/limits.js";
import { makeScriptRuntime, type RetainedView, type ScriptProgram, type ScriptRuntimeOptions, type SuspendScript } from "../../../../../src/orchestration/modules/code-mode/script/runtime.js";
import { InProcessInvocationWorker, workerLog } from "../../../../helpers/code-mode-worker.js";
import { codeToolFixtures, sharedTool } from "./_code-tool-fixtures.js";

/** Holds the spies and the polls of the current test. The hook ends them, because a test that times out never leaves its
 *  body, so a `using` or a `finally` there never runs. The hook comes before the one that disposes the services, which
 *  needs the real timers. */
let cleanup = new DisposableStack();
afterEach(() => {
  jest.useRealTimers();
  cleanup.dispose();
  cleanup = new DisposableStack();
});

const { codeModeService, fixture } = codeToolFixtures();

/** Settles once `condition` holds, which it checks on every turn of the event loop. */
function reached(condition: () => boolean): Promise<void> {
  let over = false;
  cleanup.defer(() => { over = true; });
  return new Promise((resolve) => {
    const look = (): void => {
      if (condition()) resolve();
      else if (!over) setImmediate(look);
    };
    look();
  });
}

/** A wait that the guest reported and the host has not heard of. `call` is the last call that the guest made. */
interface HeldWait {
  readonly call: unknown;
  /** Lets the host hear of it. */
  readonly report: () => void;
}

/** A guest that shows the test each host message right after it was sent, and can hold back its reports of a wait. A
 *  held report proves that the program waits, so the guest accepts a request to suspend it. */
class ObservedWorker extends InProcessInvocationWorker {
  onHostMessage: (message: HostMessage) => void = () => {};
  heldWait: HeldWait | undefined;
  constructor(private readonly holdsWaits: boolean) {
    super();
  }
  protected override deliver(message: GuestMessage): void {
    if (!this.holdsWaits || message.type !== "waiting") return super.deliver(message);
    const call = this.guestMessages.findLast(({ type }) => type === "call");
    this.heldWait = {
      call: call?.type === "call" ? asRecord(call.input)?.name : undefined,
      report: () => {
        this.heldWait = undefined;
        super.deliver(message);
      },
    };
  }
  override postMessage(message: HostMessage, options?: Transferable[] | StructuredSerializeOptions): void {
    super.postMessage(message, options);
    this.onHostMessage(message);
  }
}

/** Scripts whose `slow` call answers with the name it was given, once the test releases that name. The guests report
 *  their waits by timers of their own, so their order is random. With `holdsWaits`, the host hears of a wait only when
 *  the test reports it. */
function waitingScripts(limits: Partial<CodeModeLimits> = {}, { holdMs, holdsWaits = false }: { readonly holdMs?: number; readonly holdsWaits?: boolean } = {}) {
  const workers = workerLog(() => new ObservedWorker(holdsWaits));
  const answers = new Map<string, PromiseWithResolvers<ToolResult>>();
  const started: string[] = [];
  const cut: string[] = [];
  const answerOf = (name: string): PromiseWithResolvers<ToolResult> => {
    const answer = answers.get(name) ?? Promise.withResolvers<ToolResult>();
    answers.set(name, answer);
    return answer;
  };
  const slow = sharedTool("slow", async ({ name }, { signal }) => {
    started.push(String(name));
    const aborted = Promise.withResolvers<ToolResult>();
    signal?.addEventListener("abort", () => {
      cut.push(String(name));
      aborted.resolve({ outcome: "interrupted", content: "cut" });
    }, { once: true });
    return await Promise.race([answerOf(String(name)).promise, aborted.promise]);
  });
  slow.inputSchema = { type: "object", properties: { name: { type: "string" } }, required: ["name"] };
  slow.unboundedDuration = true;
  // No test here is about a slow reset, and a busy machine can stall this thread for longer than the shipped second.
  const service = codeModeService({ openWorker: workers.openWorker, limits: { suspendAfterMs: 5, ...limits }, pool: { resetTimeoutMs: 600_000 } });
  const run = fixture([slow], {}, service, holdMs);
  const count = (type: "suspended" | "kept" | "waiting"): number => workers.opened.reduce((sum, worker) => sum + worker.guestMessages.filter((message) => message.type === type).length, 0);
  const until = (type: "suspended" | "kept", times = 1): Promise<void> => reached(() => count(type) >= times);
  /** The held wait on the call of this name, and the Worker where the script waits. */
  const waitOn = async (name: string): Promise<{ readonly worker: ObservedWorker; readonly report: () => void }> => {
    const waits = () => workers.opened.flatMap((worker) => worker.heldWait?.call === name ? [{ worker, report: worker.heldWait.report }] : []);
    await reached(() => waits().length > 0);
    const [wait] = waits();
    if (!wait) throw new Error(`no script waits on '${name}'`);
    return wait;
  };
  return {
    workers, started, cut, service, count, until, waitOn,
    /** How often a script got a Worker. */
    starts: () => workers.opened.reduce((sum, worker) => sum + worker.hostMessages.filter(({ type }) => type === "start").length, 0),
    /** The size of the state that a script left last, before it continues. */
    stateBytes: () => workers.opened.flatMap(({ guestMessages }) => guestMessages).flatMap((message) => message.type === "suspended" ? [message.state.byteLength] : []).findLast((bytes) => bytes > 0) ?? 0,
    release: (name: string) => answerOf(name).resolve({ outcome: "ok", content: name }),
    run: (source: string, more: Partial<typeof run.context> = {}) => run.tool.execute({ source }, { ...run.context, ...more }),
    /** Reports the held wait on the call of this name, and waits for the guest's answer to the request that follows. */
    async report(name: string, answer: "suspended" | "kept"): Promise<void> {
      const { report } = await waitOn(name);
      const before = count(answer);
      report();
      await until(answer, before + 1);
    },
    /** Takes every slot with a script that waits for a timer of its own, so it keeps its Worker until its name is released. */
    async holdSlots(): Promise<{ readonly names: readonly string[]; readonly done: Promise<ToolResult[]> }> {
      const names = ["slot 1", "slot 2", "slot 3", "slot 4"];
      const done = Promise.all(names.map((name) => run.tool.execute({ source: `
        const timer = new Promise((resolve) => AbortSignal.timeout(600_000).addEventListener("abort", resolve));
        return await Promise.race([tools.slow({ name: "${name}" }), timer])` }, run.context)));
      await reached(() => names.every((name) => started.includes(name)));
      return { names, done };
    },
  };
}

/** Lets the messages and promises that are on their way arrive. */
async function arrivals(): Promise<void> {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
}

describe("a script that only waits on its calls", () => {
  it("leaves its Worker and its slot to other scripts, and continues with everything it held", async () => {
    const scripts = waitingScripts();
    const names = ["a", "b", "c", "d"];
    const waiting = names.map((name) => scripts.run(`
      class Counter { constructor() { this.n = 1 } add() { return ++this.n } }
      const counter = new Counter(), seen = new Map([["${name}", counter]]);
      text("${name} text"); console.log("${name} before");
      const [first, second] = await Promise.all([tools.slow({ name: "${name}1" }), tools.slow({ name: "${name}2" })]);
      console.log("${name} after");
      return [first, second, seen.get("${name}") === counter, counter.add(), await tools.slow({ name: "${name}3" })].join()`));
    await scripts.until("suspended", 4);
    // The four slots are free, so a fifth script does not wait for the calls of the four.
    expect(await scripts.run("return 'fifth'")).toEqual({ outcome: "ok", content: "fifth" });
    for (const name of names) for (const call of [1, 2, 3]) scripts.release(`${name}${call}`);
    expect(await Promise.all(waiting)).toEqual(names.map((name) => ({
      outcome: "ok",
      content: `==> text 1/2 <==\n${name} text\n==> text 2/2 <==\n${name}1,${name}2,true,2,${name}3\n\nLogs:\n${name} before\n${name} after`,
    })));
    expect(scripts.started.toSorted()).toEqual(names.flatMap((name) => [`${name}1`, `${name}2`, `${name}3`]));
    expect(scripts.workers.opened.length).toBeLessThanOrEqual(4);
    expect(scripts.workers.opened.some(({ terminated }) => terminated)).toBe(false);
  });

  it("gets a reply that crosses the request to suspend it, and the next script on that Worker gets none of it", async () => {
    const scripts = waitingScripts({}, { holdsWaits: true });
    const result = scripts.run('return await tools.slow({ name: "late" })');
    const { worker, report } = await scripts.waitOn("late");
    // The reply takes only microtasks to the Worker, so it is sent before any answer of the guest can arrive.
    worker.onHostMessage = ({ type }) => { if (type === "suspend") scripts.release("late"); };
    report();
    expect(await result).toEqual({ outcome: "ok", content: "late" });
    expect([scripts.started, scripts.count("suspended")]).toEqual([["late"], 1]);
    // The Worker had the reply in its queue after the script had left it, and drops it there.
    expect(worker.hostMessages.map(({ type }) => type)).toEqual(["start", "suspend", "call-result", "reset", "start", "call-result", "reset"]);
    expect(await scripts.run("return 1")).toEqual({ outcome: "ok", content: "1" });
    expect(worker.terminated).toBe(false);
  });

  it("uses none of its Worker time while it is suspended, but its own deadline goes on", async () => {
    jest.useFakeTimers();
    // The limits that ship, with 300 s on a Worker.
    const scripts = waitingScripts(CODE_MODE_LIMITS, { holdMs: 10_000_000 });
    const suspend = async (times: number): Promise<void> => {
      await reached(() => scripts.started.length >= times);
      await reached(() => {
        if (scripts.count("suspended") >= times) return true;
        jest.advanceTimersByTime(10);
        return false;
      });
    };
    const long = scripts.run('await tools.slow({ name: "long" }); return await tools.slow({ name: "longer" })');
    await suspend(1);
    jest.advanceTimersByTime(3_600_000);
    scripts.release("long");
    // The script waits on a Worker again, whose clock would end it now if the hour counted.
    await suspend(2);
    scripts.release("longer");
    expect(await long).toEqual({ outcome: "ok", content: "longer" });

    const late = scripts.run('// @options: {"timeout_ms": 400000}\nconsole.log("began"); return await tools.slow({ name: "never" })');
    let settled = false;
    void late.then(() => { settled = true; });
    await suspend(3);
    jest.advanceTimersByTime(390_000);
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    jest.advanceTimersByTime(10_000);
    expect(await late).toEqual({
      outcome: "error",
      content: "Execution timed out after 400000ms.\n\nLogs:\nbegan\nCalls still running when the program ended, whose effects may have completed: slow. Check their effects before you run them again.",
    });
  });

  it("adds up its time on every Worker", async () => {
    jest.useFakeTimers();
    const scripts = waitingScripts({ suspendAfterMs: 1_000, activeMs: 2_500 }, { holdMs: 10_000_000 });
    const ended: ToolResult[] = [];
    void scripts.run("for (let i = 0; ; i++) await tools.slow({ name: String(i) })").then((result) => { ended.push(result); });
    // Each wait takes 1,000 ms on a Worker, so the third one reaches the limit. The clock moves 1 ms in each turn, so
    // the few turns that the messages take do not count.
    let next = 0;
    await reached(() => {
      if (ended.length > 0) return true;
      if (scripts.count("suspended") > next) scripts.release(String(next++));
      jest.advanceTimersByTime(1);
      return false;
    });
    expect(ended[0]?.content).toStartWith("Execution timed out after 2500ms of running time.");
    expect([scripts.count("suspended"), scripts.started]).toEqual([2, ["0", "1", "2"]]);
  });

  it("ends at once when it is stopped or the service closes, with the account of its calls", async () => {
    const scripts = waitingScripts({}, { holdsWaits: true });
    const turn = new AbortController();
    const source = 'const first = await tools.slow({ name: "done" }); return first + await tools.slow({ name: "open" })';
    scripts.release("done");
    const stopped = scripts.run(source, { signal: turn.signal });
    await scripts.report("open", "suspended");
    turn.abort();
    const account = 'Tool calls that already ran; they are not undone:\n- slow({"name":"done"})\nCalls still running when the program ended, whose effects may have completed: slow. Check their effects before you run them again.';
    expect(await stopped).toEqual({ outcome: "interrupted", content: `Execution was interrupted by the user.\n\n${account}` });

    const closed = scripts.run(source);
    await scripts.report("open", "suspended");
    expect(scripts.workers.opened.map(({ terminated }) => terminated)).toEqual([false]);
    await scripts.service.dispose();
    expect(await closed).toEqual({ outcome: "interrupted", content: `Code Mode is shutting down\n\n${account}` });
  });

  it("takes no Worker again when it is stopped as a slot comes free", async () => {
    // The slot reaches the script some promise steps after the other Worker is ready.
    for (let steps = 0; steps < 12; steps++) {
      const scripts = waitingScripts();
      const turn = new AbortController();
      const stopped = scripts.run('return await tools.slow({ name: "reply" })', { signal: turn.signal });
      await scripts.until("suspended");
      const slots = await scripts.holdSlots();
      scripts.release("reply");
      await arrivals();
      const atStop = Promise.withResolvers<number>();
      for (const worker of scripts.workers.opened) worker.addEventListener("message", async (event) => {
        if (!(event instanceof MessageEvent) || event.data.type !== "ready" || turn.signal.aborted) return;
        for (let step = 0; step < steps; step++) await Promise.resolve();
        atStop.resolve(scripts.starts());
        turn.abort();
      });
      scripts.release("slot 1");
      const starts = await atStop.promise;
      expect(await stopped).toMatchObject({ outcome: "interrupted" });
      expect({ steps, starts: scripts.starts() }).toEqual({ steps, starts });
      if (starts === 5) expect(scripts.workers.opened.some(({ terminated }) => terminated)).toBe(false);
      for (const name of slots.names) scripts.release(name);
      expect((await slots.done).map(({ content }) => content)).toEqual([...slots.names]);
    }
  });

  it("ends without a Worker when its time on one ran out before its suspension arrived", async () => {
    const scripts = waitingScripts({ activeMs: 60_000 }, { holdsWaits: true });
    let late = 0;
    const now = performance.now.bind(performance);
    cleanup.use(spyOn(performance, "now").mockImplementation(() => now() + late));
    const result = scripts.run('text("before"); return await tools.slow({ name: "a" })');
    const { worker, report } = await scripts.waitOn("a");
    worker.onHostMessage = ({ type }) => { if (type === "suspend") late = 60_000; };
    report();
    await scripts.until("suspended");
    scripts.release("a");
    expect((await result).content).toStartWith("before\n\nScript error:\nExecution timed out after 60000ms of running time.");
    expect([scripts.starts(), worker.terminated]).toEqual([1, false]);
  });

  it("gets every reply that came while it waited for a slot, once and in order", async () => {
    const scripts = waitingScripts();
    const result = scripts.run(`
      const order = [], note = (reply) => { order.push(reply) };
      await Promise.all([tools.slow({ name: "a" }).then(note), tools.slow({ name: "b" }).then(note)]);
      return order.join()`);
    await scripts.until("suspended");
    const slots = await scripts.holdSlots();
    scripts.release("b");
    await arrivals();
    scripts.release("a");
    await arrivals();
    expect(scripts.starts()).toBe(5);
    scripts.release("slot 1");
    expect(await result).toEqual({ outcome: "ok", content: "b,a" });
    expect(scripts.started.filter((name) => name === "a" || name === "b")).toEqual(["a", "b"]);
    const worker = scripts.workers.opened.find(({ guestMessages }) => guestMessages.some((message) => message.type === "call" && asRecord(message.input)?.name === "slot 1"));
    expect(worker?.hostMessages.slice(-4).map(({ type }) => type)).toEqual(["start", "call-result", "call-result", "reset"]);
    for (const name of slots.names) scripts.release(name);
    await slots.done;
  });

  it("ends with the account of its calls when its Worker dies on the request to suspend it, and frees its slot", async () => {
    const scripts = waitingScripts({}, { holdsWaits: true });
    // One lost slot for each of the four would stop the last script.
    for (const name of ["a", "b", "c", "d"]) {
      const result = scripts.run(`return await tools.slow({ name: "${name}" })`);
      const { worker, report } = await scripts.waitOn(name);
      worker.onHostMessage = ({ type }) => { if (type === "suspend") worker.terminate(); };
      report();
      expect(await result).toEqual({
        outcome: "error",
        content: "Code runtime failed: its Worker ended before it answered.\nCalls still running when the program ended, whose effects may have completed: slow. Check their effects before you run them again.",
      });
    }
    expect(scripts.cut).toEqual(["a", "b", "c", "d"]);
    expect(await scripts.run("return 1")).toEqual({ outcome: "ok", content: "1" });
  });

  it("leaves its output with the host, which gives all of it in order at every ending", async () => {
    const source = (items: number, end: string): string => `
      for (let i = 0; i < ${items}; i++) text(i + " " + "x".repeat(1_000));
      console.log("logged"); await tools.slow({ name: "a" }); text("last"); ${end}`;
    const output = [...Array.from({ length: 60 }, (_, index) => `${index} ${"x".repeat(1_000)}`), "last"];
    const shown = (items: readonly string[]): string => items.map((item, index) => `==> text ${index + 1}/${items.length} <==\n${item}`).join("\n");
    const run = async (items: number, end: string) => {
      const scripts = waitingScripts();
      const result = scripts.run(`// @options: {"max_output_tokens": 25000}${source(items, end)}`);
      await scripts.until("suspended");
      const bytes = scripts.stateBytes();
      scripts.release("a");
      return { bytes, content: (await result).content };
    };
    const small = await run(10, "return 1");
    const returned = await run(60, "return 1");
    expect(returned.content).toBe(`${shown([...output, "1"])}\n\nLogs:\nlogged`);
    expect((await run(60, "throw new Error('late')")).content).toStartWith(`${shown(output)}\n\nScript error:\nError: late\n`);
    expect(Math.abs(returned.bytes - small.bytes)).toBeLessThan(100);
  });

  it("keeps its Worker while the states of other scripts take the shared bytes", async () => {
    const info = cleanup.use(spyOn(Log.create({ service: "code-mode" }), "info"));
    const scripts = waitingScripts({ maxTotalSuspendedBytes: 100_000 }, { holdsWaits: true });
    const source = (name: string): string => `
      const big = "x".repeat(60_000);
      await tools.slow({ name: "${name}1" }); await tools.slow({ name: "${name}2" });
      return big.length + await tools.slow({ name: "${name}3" })`;
    const turn = new AbortController();
    const first = scripts.run(source("a"), { signal: turn.signal, toolUseId: "first" });
    const second = scripts.run(source("b"), { toolUseId: "second" });
    const [one, other] = [await scripts.waitOn("a1"), await scripts.waitOn("b1")];
    // The host hears of the other wait before the first guest answers, so the same bytes are still free.
    one.worker.onHostMessage = ({ type }) => { if (type === "suspend") other.report(); };
    one.report();
    expect(other.worker.hostMessages.map(({ type }) => type)).toEqual(["start"]);
    await scripts.until("suspended");
    await arrivals();
    expect(scripts.count("suspended")).toBe(1);
    expect(info.mock.calls).toEqual([["script kept its Worker, because its state is too large to suspend", { toolUseId: "second", maxBytes: 0, limit: "service" }]]);

    // What is left is less than this state takes. The same script is not recorded again.
    scripts.release("b1");
    await scripts.report("b2", "kept");
    const kept = scripts.run(source("d"), { toolUseId: "third" });
    await scripts.report("d1", "kept");
    for (const name of ["d1", "d2", "d3"]) scripts.release(name);
    expect(await kept).toEqual({ outcome: "ok", content: "60000d3" });
    expect(info.mock.calls.slice(1)).toEqual([["script kept its Worker, because its state is too large to suspend", { toolUseId: "third", bytes: expect.any(Number), maxBytes: expect.any(Number), limit: "service" }]]);

    // A script that ends gives its bytes back, and so does one that continues.
    turn.abort();
    expect(await first).toMatchObject({ outcome: "interrupted" });
    scripts.release("b2");
    await scripts.report("b3", "suspended");
    scripts.release("b3");
    expect(await second).toEqual({ outcome: "ok", content: "60000b3" });
    const third = scripts.run(source("c"));
    await scripts.report("c1", "suspended");
    for (const name of ["c1", "c2", "c3"]) scripts.release(name);
    expect(await third).toEqual({ outcome: "ok", content: "60000c3" });
  });

  it("keeps its Worker when its state is too large, and is recorded for that once", async () => {
    const info = cleanup.use(spyOn(Log.create({ service: "code-mode" }), "info"));
    const scripts = waitingScripts({ maxSuspendedBytes: 50_000 });
    const result = scripts.run('const big = "x".repeat(60_000); await tools.slow({ name: "a" }); await tools.slow({ name: "b" }); return big.length');
    await scripts.until("kept");
    scripts.release("a");
    await scripts.until("kept", 2);
    scripts.release("b");
    expect(await result).toEqual({ outcome: "ok", content: "60000" });
    expect(scripts.count("suspended")).toBe(0);
    expect(info.mock.calls).toEqual([["script kept its Worker, because its state is too large to suspend", { toolUseId: "outer", bytes: expect.any(Number), maxBytes: 50_000, limit: "script" }]]);
  });

  it("counts its calls over every Worker", async () => {
    const scripts = waitingScripts({ maxToolCalls: 2 });
    const result = scripts.run('await tools.slow({ name: "a" }); await tools.slow({ name: "b" }); await tools.slow({ name: "c" })');
    await scripts.until("suspended");
    scripts.release("a");
    await scripts.until("suspended", 2);
    scripts.release("b");
    expect((await result).content).toStartWith("Execution exceeded its tool-call limit of 2.");
    expect(scripts.started).toEqual(["a", "b"]);
  });
});

/** The script runtime with calls that the test answers by the engine's own keys, as a guest does. */
function guest(options: Partial<ScriptRuntimeOptions> = {}) {
  const calls = new Map<string, { readonly name: string; readonly line: number; readonly answer: PromiseWithResolvers<string> }>();
  const runtime = makeScriptRuntime({
    descriptors: [{ name: "slow", path: ["slow"], description: "slow", inputSchema: { type: "object" } }],
    calls: {
      start: ({ key, name, line }) => { calls.set(key, { name, line, answer: Promise.withResolvers() }); },
      wait: (key) => Effect.promise(async () => ({ value: await calls.get(key)?.answer.promise })),
      pull: () => Effect.die("no call of this guest streams its reply"),
      cancel: () => {},
    },
    maxLogBytes: 10, maxTextBytes: 10,
    ...options,
  });
  return { calls, execute: (program: ScriptProgram, snapshot: [string, string][] = []) => Effect.runPromise(runtime.execute(program, { cwd: "/scratch", snapshot })) };
}

describe("the state of a suspended script", () => {
  it("holds its store() changes, output budgets and dropped lines, and no saved variable keeps it", async () => {
    const snapshot: [string, string][] = [["kept", "1"], ["gone", "2"]];
    let suspend: SuspendScript | undefined;
    const first = guest({ onRun: (take) => { suspend = take; }, onWait: () => { if (suspend) void Effect.runPromise(suspend(1_000_000)); } });
    const source = `
      let total = 1; const add = (n) => { total += n; return total };
      store("gone", undefined); store("made", 3);
      console.log("12345678"); console.log("dropped 1"); text("12345678"); text("dropped 1");
      const reply = await tools.slow({});
      console.log("9"); text("9"); store("later", load("made") + 1);
      return [reply, add(1), load("kept"), typeof load("gone"), load("later")]`;
    const left = await first.execute({ source }, snapshot);
    if (!("suspended" in left)) throw new Error("the script did not wait");
    const state = left.suspended;

    const views: { readonly kept: number; readonly marker: string; readonly tail: string }[] = [];
    const see = (_entry: string, view: RetainedView) => views.push({ kept: view.retainedLineCount, marker: view.marker(), tail: view.droppedTail() });
    const second = guest({ onLog: see, onText: see });
    for (const [key, call] of first.calls) second.calls.set(key, call);
    first.calls.values().next().value?.answer.resolve("reply");
    const result = await second.execute({ state }, snapshot);
    if ("suspended" in result) throw new Error("the script waited again");
    expect(result).toMatchObject({ ok: true, value: ["reply", 2, 1, "undefined", 4] });
    expect(views).toEqual([
      { kept: 1, marker: "[2 more console lines dropped after the 10-byte retention budget]", tail: "dropped 1\n9" },
      { kept: 1, marker: "[2 more text() items dropped after the 10-byte retention budget]", tail: "dropped 1\n9" },
    ]);
    // The one call ran in the first guest.
    expect([first.calls.size, second.calls.size]).toEqual([1, 1]);
    const changes = result.writes ?? [];
    expect(changes.filter(([key]) => !key.startsWith("flywheel:"))).toEqual([["gone"], ["made", "3"], ["later", "4"]]);
    const root = changes.find(([key]) => key === "flywheel:variables/root")?.[1] ?? "";
    expect(JSON.parse(Bun.zstdDecompressSync(Buffer.from(root, "base64")).toString()).header.metadata).toBeNull();

    const later = await guest().execute({ source: "return add(1)" }, changes.flatMap(([key, value]) => value === undefined ? [] : [[key, value]]));
    expect(later).toMatchObject({ ok: true, value: 3 });
  });

  /** The engine has no public signal for a wait, so this fails when a new engine changes the one that
   *  `scripts/patch-deps.ts` adds. */
  it("is asked for only in a wait on calls, never while the script computes or waits for a timer of its own", async () => {
    const events: string[] = [];
    const run = guest({
      maxLogBytes: 1_000,
      onLog: (line) => events.push(line),
      onWait: ({ settled }) => {
        events.push("waits");
        void settled.then(() => events.push("goes on"));
        for (const { answer } of run.calls.values()) answer.resolve("reply");
      },
    });
    const result = await run.execute({ source: `
      const open = tools.slow({});
      const until = Date.now() + 20; while (Date.now() < until);
      console.log("computed");
      await new Promise((resolve) => AbortSignal.timeout(5).addEventListener("abort", resolve));
      console.log("timer passed");
      return await open` });
    expect(result).toMatchObject({ ok: true, value: "reply" });
    expect(events).toEqual(["computed", "timer passed", "waits", "goes on"]);
  });

  it("never holds back a call that the program does not await, which counts from the line that made it", async () => {
    const lines: string[] = [];
    const run = guest({ maxLogBytes: 1_000, onLog: (line) => lines.push(line) });
    expect(await run.execute({ source: 'console.log("a"); tools.slow({}); console.log("b"); return 1' })).toEqual({ ok: true, value: 1 });
    expect(lines).toEqual(["a", "b"]);
    expect([...run.calls.values()].map(({ name, line }) => [name, line])).toEqual([["slow", 1]]);
  });
});
