import { beforeAll, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { createNestedToolDispatchBatch } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js";
import { createToolConcurrencyGate } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js";
import { executePreparedTool, prepareToolCall } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-dispatch.js";
import { admitEveryTool } from "../../../../helpers/request-tool-surface.js";
import { createBashDefinition } from "../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { loadBashParser } from "../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-parser.js";
import { boundedStringCodeModeOutput, type RuntimeTool, type ToolContext } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import type { HostMessage } from "../../../../../src/orchestration/modules/code-mode/invocation/invocation-protocol.js";
import type { InvocationWorker } from "../../../../../src/orchestration/modules/code-mode/invocation/worker-pool.js";
import type { CodeModeLimits } from "../../../../../src/orchestration/modules/code-mode/limits.js";
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js";
import { createForegroundBashHoldController } from "../../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js";
import { codeModeServices, codeToolOver, InProcessInvocationWorker, scriptedWorker, workerLog, type FakeWorker } from "../../../../helpers/code-mode-worker.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";
import { dispatchedToolContext } from "../../../../helpers/dispatched-tool-context.js";
import { capabilityAccessHolding } from "../../agent-runtime/tools/_fixtures.js";
import { bashExecution, makeMockOps, makeMockOwnedProcess, ownedSpawnProbe, type OwnedExit } from "../../agent-runtime/tools/bash/_bash-fixtures.js";

const codeModeService = codeModeServices();
const temporaryDirectory = temporaryDirectories();
beforeAll(loadBashParser);

interface InterruptionOptions {
  readonly signal?: AbortSignal;
  readonly limits?: Partial<CodeModeLimits>;
  readonly openWorker?: () => InvocationWorker;
  /** Makes every batch close die after its join, as a failed terminal publication does. */
  readonly failClose?: boolean;
  /** Whether the calling agent may run shell commands (its agent check holds `bash`). */
  readonly bash?: boolean;
  /** Tools the script can call besides `slow`. */
  readonly tools?: readonly RuntimeTool[];
  readonly context?: Partial<Pick<ToolContext, "spawnOwned" | "scratchDir" | "backgroundTasks" | "capabilityAccess">>;
}

function interruptionFixture(execute: RuntimeTool["execute"], options: InterruptionOptions = {}) {
  const nested: RuntimeTool = {
    name: "slow",
    action: "file_read",
    description: "slow fixture",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    codeMode: "exclusive",
    codeModeOutput: boundedStringCodeModeOutput,
    isConcurrencySafe: true,
    execute,
  };
  const eligibleTools = new Map([nested, ...options.tools ?? []].map((tool) => [tool.name, tool]));
  const outputs: string[] = [];
  const context = dispatchedToolContext({
    executionCwd: process.cwd(), userDataRoot: "/scratch/test-account", projectRoot: process.cwd(), artifactScopeId: "session", sessionId: "session", toolUseId: "outer",
    retrievalSessionId: "session",
    capabilities: (term) => term === "bash" && options.bash !== false,
    ...(options.signal ? { signal: options.signal } : {}),
    onExecutionOutput: (output) => { outputs.push(output); },
    ...options.context,
  });
  const terminals: string[] = [];
  const batches = { opened: 0, closed: 0 };
  context.createNestedToolDispatchBatch = (batchOptions) => {
    batches.opened++;
    const batch = createNestedToolDispatchBatch({
      ...batchOptions, context, gate: createToolConcurrencyGate(10),
      executionAdmission: () => ({ ok: true }),
      publisher: {
        input: () => {}, validation: () => {}, output: () => {},
        result: (_call, result) => { terminals.push(result.outcome); },
      },
    });
    return {
      ...batch,
      close: (closing) => batch.close(closing).pipe(
        Effect.tap(() => Effect.sync(() => { batches.closed++; })),
        Effect.andThen(options.failClose ? Effect.die(new Error("terminal publication failed")) : Effect.void),
      ),
    };
  };
  const service = codeModeService({ limits: { activeMs: 1_000, ...options.limits }, ...(options.openWorker ? { openWorker: options.openWorker } : {}) });
  return { tool: codeToolOver(eligibleTools, service), service, context, terminals, outputs, batches };
}

function untilAborted(context: ToolContext): Promise<void> {
  return new Promise<void>((resolve) => {
    if (context.signal?.aborted) resolve();
    else context.signal?.addEventListener("abort", () => resolve(), { once: true });
  });
}

/** A script over the real Bash tool and hold controller, whose commands run until the test ends them. */
function heldCommandFixture(options: Pick<InterruptionOptions, "openWorker"> & { readonly slow?: RuntimeTool["execute"]; readonly backgroundScripts?: true } = {}) {
  const exit = Promise.withResolvers<OwnedExit>();
  const held = Promise.withResolvers<string>();
  const controller = new AbortController();
  const hold = createForegroundBashHoldController(([toolUseId]) => { if (toolUseId !== undefined) held.resolve(toolUseId); });
  const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({ exited: exit.promise }));
  const notices: string[] = [];
  const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => { notices.push(text); } });
  const run = interruptionFixture(options.slow ?? (async () => ({ content: "unused", outcome: "ok" })), {
    signal: controller.signal,
    limits: { activeMs: 60_000, stopGraceMs: 100 },
    ...(options.openWorker ? { openWorker: options.openWorker } : {}),
    tools: [createBashDefinition({ ...bashExecution(registry, hold), operations: makeMockOps(), totalYieldMs: 60_000 })],
    context: {
      spawnOwned: spawn.spawnOwned, scratchDir: temporaryDirectory("flywheel-code-replacement-"),
      ...(options.backgroundScripts ? { backgroundTasks: registry, capabilityAccess: capabilityAccessHolding(["background-commands"]) } : {}),
    },
  });
  return {
    ...run, controller, hold, registry, notices, held: held.promise, launches: spawn.launches,
    /** The two first steps of a planned replacement: the scripts stop, and then the held commands move. `stopping` runs
     *  between the start of the stop and its end. */
    async replace(stopping: () => void = () => {}): Promise<void> {
      const stopped = run.service.stopForReplacement?.();
      stopping();
      await stopped;
      const settled = run.terminals.length;
      await hold.transferForReplacement();
      while (run.terminals.length === settled) await Bun.sleep(1);
    },
    async [Symbol.asyncDispose]() {
      exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
      while (registry.activeTaskCount() > 0) await Bun.sleep(1);
    },
  };
}

/** A guest that logs one line, calls `slow`, and then never sends again. */
function unresponsiveGuest(): FakeWorker {
  return scriptedWorker((message: HostMessage, worker) => {
    if (message.type !== "start") return;
    worker.send({ type: "log", lines: ["before the call"] });
    worker.send({ type: "call", key: "call:0", name: "slow", input: {} });
  });
}

describe("code tool interruption", () => {
  it("flushes the final dirty console prefix once on pure interruption", async () => {
    const controller = new AbortController();
    const workers = workerLog(() => new InProcessInvocationWorker());
    const run = interruptionFixture(async () => ({ content: "unused", outcome: "ok" }), { signal: controller.signal, openWorker: workers.openWorker });
    const outer = run.tool.execute({
      source: `console.log("dirty-tail"); while (true) {}`,
    }, run.context);
    while (workers.opened.length === 0) await Bun.sleep(0);
    await workers.opened[0]?.posted("log");
    controller.abort();
    expect((await outer).outcome).toBe("interrupted");
    expect(run.outputs).toEqual(["dirty-tail"]);
    expect(run.terminals).toEqual([]);
    expect(workers.opened[0]?.terminated).toBe(true);
  });

  it("waits for an aborted child Promise to settle before the outer call answers, and names it in the answer", async () => {
    const started = Promise.withResolvers<void>();
    const observedAbort = Promise.withResolvers<void>();
    const releaseSettlement = Promise.withResolvers<void>();
    const controller = new AbortController();
    const run = interruptionFixture(async (_input, context) => {
      started.resolve();
      await untilAborted(context);
      observedAbort.resolve();
      await releaseSettlement.promise;
      return { content: "child finalizer", outcome: "interrupted" };
    }, { signal: controller.signal });

    let outerSettled = false;
    const outer = run.tool.execute({ source: "return await tools.slow({})" }, run.context).finally(() => { outerSettled = true; });
    await started.promise;
    controller.abort();
    await observedAbort.promise;
    await Promise.resolve();
    expect(outerSettled).toBe(false);
    expect(run.terminals).toEqual([]);

    releaseSettlement.resolve();
    const result = await outer;
    expect(outerSettled).toBe(true);
    expect(run.terminals).toEqual(["interrupted"]);
    // The interrupt is an ending like any other: the result names the call it left running.
    expect(result.outcome).toBe("interrupted");
    expect(result.content).toContain("Execution was interrupted by the user.");
    expect(result.content).toEndWith("\nCalls still running when the program ended, whose effects may have completed: slow. Check their effects before you run them again.");
  });

  it("aborts and joins the actual batch when the Worker can no longer send, before the outer call settles", async () => {
    const started = Promise.withResolvers<void>();
    const releaseSettlement = Promise.withResolvers<void>();
    const controller = new AbortController();
    const workers = workerLog(unresponsiveGuest);
    const run = interruptionFixture(async (_input, context) => {
      started.resolve();
      await untilAborted(context);
      await releaseSettlement.promise;
      return { content: "child finalizer", outcome: "interrupted" };
    }, { signal: controller.signal, openWorker: workers.openWorker });

    let outerSettled = false;
    const outer = run.tool.execute({ source: "unused by the scripted guest" }, run.context).finally(() => { outerSettled = true; });
    await started.promise;
    controller.abort();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const worker = workers.opened[0];
    expect(worker?.terminated).toBe(true);
    expect(worker?.listeners("message")).toBe(0);
    expect(outerSettled).toBe(false);
    expect(run.terminals).toEqual([]);

    releaseSettlement.resolve();
    expect((await outer).outcome).toBe("interrupted");
    expect(run.terminals).toEqual(["interrupted"]);
    expect(run.batches).toEqual({ opened: 1, closed: 1 });
    expect(run.outputs).toEqual(["before the call\n-> tools.slow {}"]);
    worker?.dispatchEvent(new MessageEvent("message", { data: { type: "log", lines: ["after settlement"] } }));
    expect(run.outputs).toEqual(["before the call\n-> tools.slow {}"]);
  });

  it("closes the batch exactly once and retires the Worker on timeout, guest failure, and outer abort, even when publication fails", async () => {
    const triggers = {
      timeout: { openWorker: () => scriptedWorker(), limits: { activeMs: 5 } },
      "guest failure": {
        openWorker: () => scriptedWorker((message, worker) => {
          if (message.type === "start") worker.send({ type: "result", outcome: "error", sections: { failure: "Execution exceeded the 8-byte heap growth budget." }, ending: "heap-limit" });
        }),
        limits: {},
      },
      abort: { openWorker: () => scriptedWorker(), limits: {} },
    } as const;
    for (const [name, trigger] of Object.entries(triggers)) {
      const controller = new AbortController();
      const workers = workerLog(trigger.openWorker);
      const run = interruptionFixture(async () => ({ content: "unused", outcome: "ok" }), { signal: controller.signal, failClose: true, limits: trigger.limits, openWorker: workers.openWorker });
      const outer = run.tool.execute({ source: "unused by the scripted guest" }, run.context);
      if (name === "abort") {
        await new Promise<void>((resolve) => setImmediate(resolve));
        controller.abort();
      }
      await expect(outer, name).rejects.toThrow("terminal publication failed");
      expect(run.batches, name).toEqual({ opened: 1, closed: 1 });
      // None of these endings leaves a guest a reset may clear.
      expect(workers.opened.map((worker) => ({ terminated: worker.terminated, reset: worker.hostMessages.some(({ type }) => type === "reset") })), name).toEqual([{ terminated: true, reset: false }]);
    }
  });

  it("reports a Worker that cannot start, spends no second spawn, and still closes the batch", async () => {
    const workers = workerLog((): InvocationWorker => { throw new Error("native allocation failed"); });
    const run = interruptionFixture(async () => ({ content: "unused", outcome: "ok" }), { openWorker: workers.openWorker });
    let attempts = 0;
    const result = await run.tool.execute({ source: "return 1" }, { ...run.context, createNestedToolDispatchBatch: (options) => {
      attempts++;
      // SAFETY: the fixture always installs a batch factory.
      return run.context.createNestedToolDispatchBatch(options);
    } });
    expect(result).toEqual({ outcome: "error", content: "Code runtime could not start: native allocation failed" });
    expect(attempts).toBe(1);
    expect(run.batches).toEqual({ opened: 1, closed: 1 });
  });

  it("fails the invocation when its Worker errors or ends before it answers", async () => {
    const errored = interruptionFixture(async () => ({ content: "unused", outcome: "ok" }), {
      openWorker: () => scriptedWorker((message, worker) => {
        if (message.type === "start") setImmediate(() => worker.dispatchEvent(new ErrorEvent("error", { message: "guest crashed" })));
      }),
    });
    expect(await errored.tool.execute({ source: "unused" }, errored.context)).toEqual({ outcome: "error", content: "Code runtime failed: guest crashed" });

    const ended = interruptionFixture(async () => ({ content: "unused", outcome: "ok" }), {
      openWorker: () => scriptedWorker((message, worker) => {
        if (message.type === "start") setImmediate(() => worker.terminate());
      }),
    });
    expect(await ended.tool.execute({ source: "unused" }, ended.context)).toEqual({ outcome: "error", content: "Code runtime failed: its Worker ended before it answered." });
  });

  it.each([
    { bash: true, advice: "Keep heavy computation in Bash scratch scripts." },
    { bash: false, advice: "Move heavy computation outside Code Mode." },
  ])("interrupts and settles nested work when heap growth exceeds the budget, and advises within the agent's tools (bash: $bash)", async ({ bash, advice }) => {
    const started = Promise.withResolvers<void>();
    const observedAbort = Promise.withResolvers<void>();
    const run = interruptionFixture(async (_input, context) => {
      started.resolve();
      await untilAborted(context);
      observedAbort.resolve();
      return { content: "child finalizer", outcome: "interrupted" };
    }, {
      bash,
      // The reported heap can lag the allocations for longer than a waiting script keeps its Worker.
      limits: { activeMs: 10_000, maxHeapDeltaBytes: 8 * 1024 * 1024, heapSampleMs: 5, suspendAfterMs: 60_000 },
      // The in-process guest shares this test process's heap, and it takes
      // its baseline when it starts. Garbage that earlier tests left would sit
      // in that baseline, and a collection during the guest's allocations
      // would then hide its growth. A real Worker starts on an empty heap of
      // its own, so collect first to give the guest the same baseline.
      openWorker: () => {
        Bun.gc(true);
        return new InProcessInvocationWorker();
      },
    });

    // The guest awaits the never-settling child after allocating past the
    // budget, so the heap watchdog deterministically wins the race instead of
    // depending on sample timing against a finishing program. The allocations
    // hold the event loop for hundreds of milliseconds on a loaded host, so the
    // execution timeout sits far beyond them: this test measures the watchdog,
    // never the timeout.
    const outer = run.tool.execute({
      source: `text("kept item"); console.log("kept line"); const child = tools.slow({}); await Promise.resolve(); const held = []; for (let index = 0; index < 6; index++) { held.push(JSON.stringify("x".repeat(10 * 1024 * 1024))); await Promise.resolve(); } await child; return held.length`,
    }, run.context);
    await started.promise;
    const result = await outer;
    await observedAbort.promise;
    expect(result.outcome).toBe("error");
    // The output and logs written before the overrun are the ones the host retained.
    expect(result.content).toBe(`kept item\n\nScript error:\nExecution exceeded the 8388608-byte heap growth budget. ${advice}\n\nLogs:\nkept line\nCalls still running when the program ended, whose effects may have completed: slow. Check their effects before you run them again.`);
    expect(run.terminals).toEqual(["interrupted"]);
  });

  it("opens no batch and no Worker for an already aborted signal", async () => {
    let calls = 0;
    const controller = new AbortController();
    controller.abort();
    const workers = workerLog(() => new InProcessInvocationWorker());
    const run = interruptionFixture(async () => {
      calls += 1;
      return { content: "unexpected", outcome: "ok" };
    }, { signal: controller.signal, openWorker: workers.openWorker });

    await expect(run.tool.execute({ source: "return await tools.slow({})" }, run.context)).rejects.toBeDefined();
    expect(calls).toBe(0);
    expect(run.terminals).toEqual([]);
    expect(run.batches).toEqual({ opened: 0, closed: 0 });
    expect(workers.opened).toEqual([]);
  });

  it("leaves the program to its own deadline while a nested call reports progress past the dispatcher watchdog", async () => {
    const run = interruptionFixture(async (_input, context) => {
      for (let tick = 0; tick < 8; tick++) {
        await Bun.sleep(10);
        context.onExecutionOutput?.(`tick ${tick}`);
      }
      return { content: "finished", outcome: "ok" };
    });
    // As in the agent loop, the batch publishes nested progress through the
    // context the dispatcher received, not the one it wraps for the program.
    const prepared = prepareToolCall({ id: "outer", name: "code", input: { source: "return (await tools.slow({})).content" } }, new Map([["code", run.tool]]), admitEveryTool);
    const result = await executePreparedTool(prepared, run.context, { watchdogMs: 30 });
    expect(result).toEqual({ outcome: "ok", content: "finished" });
  });

  it("times out a script whose call still waits for its message, and names no call that may have run", async () => {
    let ran = 0;
    const control: RuntimeTool = {
      name: "control", action: "ui_meta", description: "control", inputSchema: { type: "object" }, isConcurrencySafe: true,
      deferUntilAssistantCommitted: true, execute: async () => { ran++; return { content: "ran", outcome: "ok" }; },
    };
    const run = interruptionFixture(async () => ({ content: "unused", outcome: "ok" }), { tools: [control], limits: { activeMs: 20 } });
    run.context.assistantCommitted = () => new Promise(() => {});
    expect(await run.tool.execute({ source: "return await tools.control({})" }, run.context)).toEqual({ outcome: "error", content: "Execution timed out after 20ms of running time. Move heavy computation to a shell command." });
    expect(run.terminals).toEqual(["interrupted"]);
    expect(ran).toBe(0);
  });

  it("answers a script nothing more once a planned replacement stopped it, also when no registry can own it", async () => {
    await using run = heldCommandFixture();
    const outer = run.tool.execute({
      source: `await tools.bash({ command: "bun first.ts" }); return await tools.bash({ command: "bun second.ts" })`,
    }, run.context);
    await run.held;
    await run.replace();
    run.controller.abort();
    const result = await outer;
    expect(run.launches).toHaveLength(1);
    expect(run.terminals).toEqual(["ok"]);
    expect(result.outcome).toBe("interrupted");
    // The command still runs, so the account never calls it finished.
    expect(result.content).toEndWith("Execution was interrupted by the user.\n\nTool calls that already ran; they are not undone:\n- bash({\"command\":\"bun first.ts\"}) (moved to the background)");
  });

  it("withholds the answer of a parallel call that finishes while a planned replacement stops the script", async () => {
    const slowStarted = Promise.withResolvers<void>();
    const releaseSlow = Promise.withResolvers<void>();
    await using run = heldCommandFixture({ slow: async () => {
      slowStarted.resolve();
      await releaseSlow.promise;
      return { content: "slow finished", outcome: "ok" };
    } });
    const outer = run.tool.execute({
      source: `const next = async () => { await tools.slow({}); return await tools.bash({ command: "bun second.ts" }) }; return await Promise.all([tools.bash({ command: "bun first.ts" }), next()])`,
    }, run.context);
    await Promise.all([run.held, slowStarted.promise]);
    await run.replace(releaseSlow.resolve);
    run.controller.abort();
    const result = await outer;
    expect(run.launches).toHaveLength(1);
    expect(result.outcome).toBe("interrupted");
    expect(result.content).toEndWith("they are not undone:\n- bash({\"command\":\"bun first.ts\"}) (moved to the background)\n- slow({})");
  });

  it("takes the Worker of a script that does not stop for a planned replacement, and dispatches no call that it makes meanwhile", async () => {
    const workers = workerLog(() => scriptedWorker((message, worker) => {
      if (message.type === "start") worker.send({ type: "call", key: "call:0", name: "bash", input: { command: "bun first.ts" } });
    }));
    await using run = heldCommandFixture({ openWorker: workers.openWorker });
    const outer = run.tool.execute({ source: "unused by the scripted guest" }, run.context);
    await run.held;
    await run.replace(() => workers.opened[0]?.send({ type: "call", key: "call:1", name: "bash", input: { command: "bun second.ts" } }));
    expect(workers.opened[0]?.terminated).toBe(true);
    run.controller.abort();
    expect((await outer).outcome).toBe("interrupted");
    expect(run.launches).toHaveLength(1);
    expect(workers.opened[0]?.hostMessages.map(({ type }) => type)).toEqual(["start", "suspend"]);
  });

  it("does not hold a planned replacement for an ended script whose call never ends", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const controller = new AbortController();
    const run = interruptionFixture(async () => {
      started.resolve();
      await release.promise;
      return { content: "late", outcome: "ok" };
    }, { signal: controller.signal, limits: { stopGraceMs: 10 } });
    let answered = false;
    const outer = run.tool.execute({ source: "return await tools.slow({})" }, run.context).finally(() => { answered = true; });
    await started.promise;
    controller.abort();
    await run.service.stopForReplacement?.();
    expect(answered).toBe(false);
    release.resolve();
    expect((await outer).outcome).toBe("interrupted");
  });

  it.each([
    { place: "its call", options: "" },
    { place: "the background", options: '// @options: {"background": true}\n' },
  ])("leaves a script in $place with its session beside its command at a planned replacement, and starts nothing after it", async ({ options }) => {
    await using run = heldCommandFixture({ backgroundScripts: true });
    const outer = run.tool.execute({ source: `${options}await tools.bash({ command: "bun first.ts" }); return await tools.bash({ command: "bun second.ts" })` }, run.context);
    await run.held;
    await run.replace();
    const [script] = run.registry.processRecords().filter(({ kind }) => kind === "code_script");
    expect(script?.status).toBe("running");
    const result = await outer;
    expect(result.outcome).toBe("ok");
    if (options === "") {
      expect(result.content).toBe(`The script is still running and moved to managed process ${script?.id} because the runtime was replaced. A code_script_notification with its result will arrive. Do not run it again.`);
    }
    // The command continues with the registry, which the next build takes over. The script holds no command itself.
    expect([...run.registry.liveCommands().values()].map(({ meta }) => meta.toolUseId)).toEqual(["outer#1"]);
    run.registry.terminateProcess(script?.id ?? "", "agent");
    while (run.notices.length === 0) await Bun.sleep(1);
    expect(run.notices[0]).toContain("(moved to the background)");
    expect(run.launches).toHaveLength(1);
    expect(run.registry.liveCommands().size).toBe(1);
  });

  it("lets a script go on when the person detaches the command it awaits", async () => {
    await using run = heldCommandFixture();
    const outer = run.tool.execute({ source: `return (await tools.bash({ command: "bun first.ts" })).background` }, run.context);
    expect(run.hold.release(await run.held)).toBe(true);
    expect(await outer).toMatchObject({ outcome: "ok", content: "true" });
  });

  it("keeps a child interruption branchable when the outer program is live", async () => {
    const run = interruptionFixture(async () => ({ content: "stopped", outcome: "interrupted" }));
    const result = await run.tool.execute({ source: "const child = await tools.slow({}); return child.outcome === 'interrupted' ? 'handled' : 'missed'" }, run.context);
    expect(result.outcome).toBe("ok");
    expect(result.content).toBe("handled");
    expect(run.terminals).toEqual(["interrupted"]);
  });
});
