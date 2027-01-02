import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import { Effect } from "effect";
import * as fs from "node:fs";
import * as path from "node:path";
import { backgroundLogPath } from "../../../../../helpers/background-log-path.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";

import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js";
import { createBashDefinition, parseBashResultDetails } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { createForegroundBashHoldController, type ForegroundBashHoldController } from "../../../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js";
import { loadBashParser } from "../../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-parser.js";
import { createNestedToolDispatchBatch } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js";
import { createToolConcurrencyGate } from "../../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js";
import { RequestToolMap } from "../../../../../helpers/request-tool-surface.js";
import { eventPublisher } from "../dispatch/_nested-tool-dispatch-fixtures.js";
import { bashExecution, commandOutputOps, makeMockOps, makeMockOwnedProcess, ownedSpawnProbe, type OwnedExit } from "./_bash-fixtures.js";
import { capabilityAccessHolding, makeContext } from "../_fixtures.js";

beforeAll(loadBashParser);
const temporaryDirectory = temporaryDirectories();

// A background command writes its log into the session scratch directory, so
// each case gets one that its afterEach removes.
function backgroundContext(overrides?: Parameters<typeof makeContext>[0]): ReturnType<typeof makeContext> {
  return makeContext({
    capabilityAccess: capabilityAccessHolding(["background-commands"]),
    scratchDir: temporaryDirectory("flywheel-bash-auto-yield-"),
    ...overrides,
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(10);
  }
}

describe("bash result details", () => {
  it("accepts foreground and background results", () => {
    expect(parseBashResultDetails({ background: false, exitCode: 0, durationMs: 1 })).toEqual({ background: false, exitCode: 0, durationMs: 1 });
    expect(parseBashResultDetails({ background: true, releaseReason: "runtime_cap", durationMs: 2 })).toEqual({ background: true, releaseReason: "runtime_cap", durationMs: 2 });
    expect(parseBashResultDetails({ background: true, releaseReason: "user_detach", durationMs: 3 })).toEqual({ background: true, releaseReason: "user_detach", durationMs: 3 });
    expect(parseBashResultDetails({ background: true, releaseReason: "replacement", durationMs: 5 })).toEqual({ background: true, releaseReason: "replacement", durationMs: 5 });
    expect(parseBashResultDetails({ background: true })).toEqual({ background: true });
    expect(parseBashResultDetails({})).toEqual({});
  });

  it("rejects impossible release evidence", () => {
    expect(() => parseBashResultDetails({ releaseReason: "runtime_cap", durationMs: 1 })).toThrow();
    expect(() => parseBashResultDetails({ background: false, exitCode: 0, durationMs: 1, releaseReason: "user_detach" })).toThrow();
    expect(() => parseBashResultDetails({ background: true, releaseReason: "runtime_cap" })).toThrow();
  });
});

describe("bash automatic yield", () => {
  it("transfers a foreground command at the runtime cap and ignores turn abort after transfer", async () => {
    const exit = Promise.withResolvers<OwnedExit>();
    const turn = new AbortController();
    const notifications: string[] = [];
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => notifications.push(text) });
    const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({ pid: 8080, exited: exit.promise }));
    const def = createBashDefinition({
      ...bashExecution(registry),
      operations: commandOutputOps("step 1\nstep 2\n"),
      totalYieldMs: 5,
    });

    const result = await def.execute({ command: "bun slow-task.ts" }, backgroundContext({
      executionCwd: "/mock",
      signal: turn.signal,
      toolUseId: "toolu_yield",
      spawnOwned: spawn.spawnOwned,
    }));

    expect(result).toMatchObject({ details: { background: true, releaseReason: "runtime_cap" } });
    expect(result.content).toContain("reached the runtime cap");
    expect(result.content).toMatch(/<latest_output>\nLines 1-2 of 2:\nstep 1\nstep 2\n<\/latest_output>\n<\/running_command>\nDo you expect it to take this long\? [^\n]+$/);
    expect(spawn.launches[0]).toMatchObject({ stdin: "ignore", handover: true });
    expect(registry.activeTaskCount()).toBe(1);
    // A finite command that outran its call still owes its result: a bounded
    // run waits for it before it completes.
    expect(registry.awaitedTaskCount()).toBe(1);
    turn.abort();
    await Promise.resolve();
    expect(spawn.terminated).toEqual([]);
    expect(registry.activeTaskCount()).toBe(1);
    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
    await waitUntil(() => registry.activeTaskCount() === 0);
  });

  it("gives a command inside a script no cap of its own", async () => {
    const exit = Promise.withResolvers<OwnedExit>();
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {} });
    const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({ exited: exit.promise }));
    const def = createBashDefinition({ ...bashExecution(registry), operations: makeMockOps(), totalYieldMs: 5 });
    const running = def.execute({ command: "bun slow-task.ts" }, backgroundContext({ executionCwd: "/mock", toolUseId: "outer#1", parentToolUseId: "outer", spawnOwned: spawn.spawnOwned }));
    await waitUntil(() => spawn.launches.length > 0);
    // Several times the cap.
    await Bun.sleep(25);
    expect(registry.activeTaskCount()).toBe(0);
    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
    expect(await running).toMatchObject({ outcome: "ok", details: { background: false, exitCode: 0 } });
  });

  it("shows Detach from the start of its call, and moves a command detached before its launch to the background once it runs", async () => {
    const exit = Promise.withResolvers<OwnedExit>();
    const prepared = Promise.withResolvers<void>();
    const activeIds: (readonly string[])[] = [];
    const foregroundBashHold = createForegroundBashHoldController((ids) => activeIds.push(ids));
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification() {} });
    // The command's environment is the first thing its call prepares.
    const def = createBashDefinition({ ...bashExecution(registry, foregroundBashHold), execPath: "/scratch/flywheel", operations: makeMockOps({ writeExecutable: () => prepared.promise }), totalYieldMs: 60_000 });
    const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({ exited: exit.promise }));

    const execution = def.execute({ command: "bun dev-server.ts" }, backgroundContext({ toolUseId: "toolu_queued", spawnOwned: spawn.spawnOwned }));
    expect(activeIds).toEqual([["toolu_queued"]]);

    // Pressed while the call still prepares: the command transfers as it starts.
    expect(foregroundBashHold.release("toolu_queued")).toBe(true);
    expect(spawn.launches).toEqual([]);
    prepared.resolve();
    const result = await execution;

    expect(result.details).toMatchObject({ background: true, releaseReason: "user_detach" });
    expect(registry.activeTaskCount()).toBe(1);
    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
  });

  it("shows Detach until its call returns, and a Detach after the command's exit moves nothing", async () => {
    const reading = Promise.withResolvers<void>();
    const removed = Promise.withResolvers<void>();
    const activeIds: (readonly string[])[] = [];
    const foregroundBashHold = createForegroundBashHoldController((ids) => activeIds.push(ids));
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification() {} });
    // The call removes its script after the command settled, while it prepares the result.
    const operations = makeMockOps({ deleteScript: () => { reading.resolve(); return removed.promise; } });
    const def = createBashDefinition({ ...bashExecution(registry, foregroundBashHold), operations, totalYieldMs: 60_000 });

    const execution = def.execute({ command: "true" }, backgroundContext({ toolUseId: "toolu_exited", spawnOwned: ownedSpawnProbe().spawnOwned }));
    await reading.promise;
    expect(activeIds).toEqual([["toolu_exited"]]);

    expect(foregroundBashHold.release("toolu_exited")).toBe(true);
    expect(activeIds.at(-1)).toEqual([]);
    removed.resolve();

    expect(await execution).toMatchObject({ outcome: "ok", details: { background: false, exitCode: 0 } });
    expect(registry.activeTaskCount()).toBe(0);
    foregroundBashHold.dispose();
  });

  it("shows Detach on a script's call until the record of its result is stored, which is when its row stops running", async () => {
    const recorded = Promise.withResolvers<"ok">();
    const activeIds: (readonly string[])[] = [];
    const foregroundBashHold = createForegroundBashHoldController((ids) => activeIds.push(ids));
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification() {} });
    const def = createBashDefinition({ ...bashExecution(registry, foregroundBashHold), operations: makeMockOps(), totalYieldMs: 60_000 });

    const result = await def.execute({ command: "true" }, backgroundContext({
      toolUseId: "toolu_script#1",
      spawnOwned: ownedSpawnProbe().spawnOwned,
      script: { recorded: recorded.promise, outlives() {} },
    }));

    // The call returned, and the script's dispatcher still writes its record.
    expect(result).toMatchObject({ outcome: "ok", details: { background: false, exitCode: 0 } });
    expect(activeIds).toEqual([["toolu_script#1"]]);

    recorded.resolve("ok");
    await foregroundBashHold.awaitSettlement();
    expect(activeIds).toEqual([["toolu_script#1"], []]);
    foregroundBashHold.dispose();
  });

  // The close of a session waits for every hold and then disposes the controller, which refuses a live one.
  it.each(["runs", "waits for its record"] as const)("settles the hold of a script's command when the session closes while the call %s", async (moment) => {
    const exit = Promise.withResolvers<OwnedExit>();
    const stored = Promise.withResolvers<void>();
    const activeIds: (readonly string[])[] = [];
    const outcomes: string[] = [];
    const foregroundBashHold = createForegroundBashHoldController((ids) => activeIds.push(ids));
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification() {} });
    const killed: OwnedExit = { code: 143, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" };
    const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({ exited: exit.promise, terminate: async () => { exit.resolve(killed); return killed; } }));
    const def = createBashDefinition({ ...bashExecution(registry, foregroundBashHold), operations: makeMockOps(), totalYieldMs: 60_000 });
    const batch = createNestedToolDispatchBatch({
      executionAdmission: () => ({ ok: true }), tools: new RequestToolMap([["bash", def]]),
      context: backgroundContext({ spawnOwned: spawn.spawnOwned }), gate: createToolConcurrencyGate(10), parentToolUseId: "script",
      publisher: { ...eventPublisher([]), result: (_call, { outcome }) => { outcomes.push(outcome); return stored.promise; } },
    });

    const call = Effect.runPromise(batch.execute("bash", { command: "bun slow-task.ts" }));
    await waitUntil(() => spawn.launches.length === 1);
    if (moment === "waits for its record") {
      exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
      await waitUntil(() => outcomes.length === 1);
      expect(activeIds).toEqual([["script#1"]]);
    }
    const closed = Effect.runPromise(batch.close());
    stored.resolve();
    await Promise.all([closed, call, foregroundBashHold.awaitSettlement()]);
    foregroundBashHold.dispose();
    expect(outcomes).toEqual([moment === "runs" ? "interrupted" : "ok"]);
    expect(activeIds).toEqual([["script#1"], []]);
  });

  it("moves a held command to the background for a replacement and settles the move once the registry tracks it", async () => {
    const exit = Promise.withResolvers<OwnedExit>();
    const activeIds: (readonly string[])[] = [];
    const backgroundToolUseIds: (readonly (string | undefined)[])[] = [];
    const registry = createBackgroundWorkRegistry({
      kind: "chat",
      enqueueNotification() {},
      onChange: (commands) => backgroundToolUseIds.push(commands.map((command) => command.toolUseId)),
    });
    // The hold's cleanup is the command's report that the move is complete,
    // so the registry must track the command by then.
    const trackedAtReport: number[] = [];
    const controller = createForegroundBashHoldController((ids) => activeIds.push(ids));
    const foregroundBashHold: ForegroundBashHoldController = {
      ...controller,
      register: (toolUseId) => {
        const hold = controller.register(toolUseId);
        return { ...hold, cleanup: () => { trackedAtReport.push(registry.activeTaskCount()); hold.cleanup(); } };
      },
    };
    const def = createBashDefinition({ ...bashExecution(registry, foregroundBashHold), operations: makeMockOps(), totalYieldMs: 60_000 });

    const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({ exited: exit.promise }));
    const execution = def.execute({ command: "bun dev-server.ts" }, backgroundContext({ toolUseId: "toolu_replaced", spawnOwned: spawn.spawnOwned }));
    // The call is held from its start. A replacement moves a command that runs.
    await waitUntil(() => spawn.launches.length === 1);

    await foregroundBashHold.transferForReplacement();
    expect(trackedAtReport[0]).toBe(1);
    const result = await execution;

    expect(result.content).toMatch(/^Command is still running and transferred to managed process bash-bg-\w+ because the runtime was replaced\.\nA background_command_notification/);
    expect(result.details).toMatchObject({ background: true, releaseReason: "replacement", durationMs: expect.any(Number) });
    expect(activeIds).toEqual([["toolu_replaced"], []]);
    expect(backgroundToolUseIds.at(-1)).toEqual(["toolu_replaced"]);
    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
  });

  it("keeps an explicit deadline after user Detach transfer", async () => {
    const exit = Promise.withResolvers<OwnedExit>();
    const activeIds: (readonly string[])[] = [];
    const notifications: string[] = [];
    const foregroundBashHold = createForegroundBashHoldController((ids) => activeIds.push(ids));
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => notifications.push(text) });
    const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({
      pid: 8085,
      exited: exit.promise,
      terminate: async () => {
        const settled: OwnedExit = { code: 143, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" };
        exit.resolve(settled);
        return settled;
      },
    }));
    const def = createBashDefinition({ ...bashExecution(registry, foregroundBashHold), operations: makeMockOps(), totalYieldMs: 60_000 });

    const execution = def.execute({ command: "bun slow-task.ts", timeout: 0.2 }, backgroundContext({
      toolUseId: "toolu_detach_deadline",
      spawnOwned: spawn.spawnOwned,
    }));
    await waitUntil(() => activeIds.length === 1);
    expect(foregroundBashHold.release("toolu_detach_deadline")).toBe(true);

    const result = await execution;
    expect(result.details).toMatchObject({ background: true, releaseReason: "user_detach" });
    expect(registry.activeTaskCount()).toBe(1);
    await waitUntil(() => notifications.length === 1);
    expect(spawn.terminated).toEqual([8085]);
    expect(notifications[0]).toContain("exited with code 143");
    expect(registry.activeTaskCount()).toBe(0);
  });

  it.each([false, true])("settles an aborted candidate before background transfer (memory stop already in progress: %p)", async (memoryStop) => {
    const exit = Promise.withResolvers<OwnedExit>();
    const launched = Promise.withResolvers<void>();
    const turn = new AbortController();
    const notifications: string[] = [];
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => notifications.push(text) });
    const spawn = ownedSpawnProbe(() => {
      launched.resolve();
      return makeMockOwnedProcess({ pid: 8082, exited: exit.promise, terminate: async () => exit.promise });
    });
    const def = createBashDefinition({ ...bashExecution(registry), operations: makeMockOps(), totalYieldMs: 60_000 });

    const execution = def.execute({ command: "bun slow-task.ts" }, backgroundContext({
      signal: turn.signal,
      toolUseId: "toolu_pre_transfer_abort",
      spawnOwned: spawn.spawnOwned,
    }));
    await launched.promise;
    turn.abort();
    expect(registry.activeTaskCount()).toBe(0);
    expect(notifications).toEqual([]);

    await waitUntil(() => spawn.terminated.length === 1);
    exit.resolve(memoryStop
      ? { code: null, signal: "SIGKILL", statusOf: "payload", ownership: "surrendered", memoryStop: { bytes: 8192, limitBytes: 4096 } }
      : { code: 143, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" });
    if (memoryStop) await expect(execution).resolves.toMatchObject({ outcome: "error", content: expect.stringContaining("Stopped: memory limit") });
    else await expect(execution).resolves.toMatchObject({ outcome: "interrupted" });
    expect(spawn.terminated).toEqual([8082]);
    expect(registry.activeTaskCount()).toBe(0);
    expect(notifications).toEqual([]);
  });

  it.each([
    ["short", "step 1\nstep 2\n"],
    ["bounded", Array.from({ length: 200_000 }, (_, index) => `step ${index + 1}\n`).join("")],
  ] as const)("keeps the %s output of an interrupted command for the person and the agent, and says that it ran", async (size, output) => {
    const exit = Promise.withResolvers<OwnedExit>();
    const turn = new AbortController();
    const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({
      exited: exit.promise,
      terminate: async () => {
        const killed: OwnedExit = { code: 143, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" };
        exit.resolve(killed);
        return killed;
      },
    }));
    const def = createBashDefinition({ ...bashExecution(), operations: commandOutputOps(output), totalYieldMs: 60_000 });

    const execution = def.execute({ command: "bun slow-task.ts" }, backgroundContext({ signal: turn.signal, toolUseId: "toolu_interrupted", spawnOwned: spawn.spawnOwned }));
    await waitUntil(() => spawn.launches.length === 1);
    turn.abort();
    const result = await execution;

    const last = output.trimEnd().split("\n").at(-1);
    expect(result.outcome).toBe("interrupted");
    expect(result.content).toStartWith("step 1\nstep 2\n");
    expect(result.content).toEndWith(`${last}\n[The command was interrupted while it ran. It may have partly completed.]`);
    expect(result.executionOutputTail).toStartWith(size === "bounded" ? "[... 199000 lines omitted ...]\nstep 199001\n" : "step 1\n");
    expect(result.executionOutputTail).toEndWith(`${last}\n`);
    expect(result.executionOutputTail).not.toContain("interrupted");
    const retained = result.retainedFullContent?.path;
    expect(retained === undefined ? undefined : fs.readFileSync(retained, "utf8")).toBe(size === "bounded" ? output : undefined);
  });

  it("settles a natural exit observed with an abort as the exit, with no termination and no transfer", async () => {
    const exit = Promise.withResolvers<OwnedExit>();
    const launched = Promise.withResolvers<void>();
    const turn = new AbortController();
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification() {} });
    const spawn = ownedSpawnProbe(() => {
      launched.resolve();
      return makeMockOwnedProcess({ pid: 8084, exited: exit.promise, terminate: async () => exit.promise });
    });
    const def = createBashDefinition({ ...bashExecution(registry), operations: makeMockOps(), totalYieldMs: 60_000 });

    const execution = def.execute({ command: "bun quick-task.ts" }, backgroundContext({
      signal: turn.signal,
      spawnOwned: spawn.spawnOwned,
    }));
    await launched.promise;
    turn.abort();
    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });

    await expect(execution).resolves.toMatchObject({ outcome: "ok", details: { background: false, exitCode: 0 } });
    expect(spawn.terminated).toEqual([]);
    expect(registry.activeTaskCount()).toBe(0);
  });

  it("keeps an explicit deadline after automatic transfer", async () => {
    const exit = Promise.withResolvers<OwnedExit>();
    const notifications: string[] = [];
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => notifications.push(text) });
    const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({
      pid: 8081,
      exited: exit.promise,
      terminate: async () => {
        const settled: OwnedExit = { code: 143, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" };
        exit.resolve(settled);
        return settled;
      },
    }));
    const def = createBashDefinition({ ...bashExecution(registry, createForegroundBashHoldController(() => {})), operations: makeMockOps(), totalYieldMs: 5 });

    using timers = spyOn(globalThis, "setTimeout");
    const result = await def.execute({ command: "bun slow-task.ts", timeout: 3_600 }, backgroundContext({
      toolUseId: "toolu_deadline",
      spawnOwned: spawn.spawnOwned,
    }));

    expect(result.content).toContain("reached the runtime cap");
    expect(registry.activeTaskCount()).toBe(1);
    // The deadline arrives now: the clock passes it, and the test runs the callback of its timer.
    const late = Date.now() + 3_600_000;
    using _clock = spyOn(Date, "now").mockReturnValue(late);
    for (const [onTime, delay = 0] of timers.mock.calls) if (delay > 3_000_000) onTime();
    await waitUntil(() => notifications.length === 1);
    expect(spawn.terminated).toEqual([8081]);
    expect(notifications[0]).toContain("exited with code 143");
    expect(registry.activeTaskCount()).toBe(0);
  });

  // A command whose deadline is inside the hold window holds for its whole
  // run, never transferring at the cap.
  it("holds a command whose deadline is inside the hold window for its whole run", async () => {
    const exit = Promise.withResolvers<OwnedExit>();
    const activeIds: (readonly string[])[] = [];
    const foregroundBashHold = createForegroundBashHoldController((ids) => activeIds.push(ids));
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification() {} });
    const def = createBashDefinition({ ...bashExecution(registry, foregroundBashHold), operations: makeMockOps(), totalYieldMs: 60_000 });

    const execution = def.execute({ command: "sleep 15; echo step-1", timeout: 30 }, backgroundContext({
      handoff: { onContent() {}, readCommandEvidence: async () => [] },
      toolUseId: "toolu_short_deadline",
      spawnOwned: ownedSpawnProbe(() => makeMockOwnedProcess({ exited: exit.promise })).spawnOwned,
    }));
    await waitUntil(() => activeIds.length === 1);
    expect(activeIds).toEqual([["toolu_short_deadline"]]);

    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
    const result = await execution;
    expect(activeIds).toEqual([["toolu_short_deadline"], []]);
    expect(result.details).toMatchObject({ background: false, exitCode: 0 });
    expect(result.content).toContain("[exit code: 0]");
    expect(result.content).toContain("[toolUseId: toolu_short_deadline]");
    // A script reads the command's output without the exit line or the citation, which follow it.
    const value = JSON.parse(def.codeModeOutput!.encode(result).content); // SAFETY: bash carries its script transport.
    expect(value).toMatchObject({ exit_code: 0, truncated: false });
    expect(value.output).not.toContain("[exit code:");
    expect(value.output).not.toContain("[toolUseId:");
    expect(registry.activeTaskCount()).toBe(0);
  });

  it("transfers a held command whose deadline is inside the hold window when the user releases it", async () => {
    const exit = Promise.withResolvers<OwnedExit>();
    const activeIds: (readonly string[])[] = [];
    const foregroundBashHold = createForegroundBashHoldController((ids) => activeIds.push(ids));
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification() {} });
    const def = createBashDefinition({ ...bashExecution(registry, foregroundBashHold), operations: makeMockOps(), totalYieldMs: 60_000 });

    const execution = def.execute({ command: "bun slow-task.ts", timeout: 30 }, backgroundContext({
      toolUseId: "toolu_short_detach",
      spawnOwned: ownedSpawnProbe(() => makeMockOwnedProcess({ exited: exit.promise })).spawnOwned,
    }));
    await waitUntil(() => activeIds.length === 1);
    expect(activeIds).toEqual([["toolu_short_detach"]]);
    expect(foregroundBashHold.release("toolu_short_detach")).toBe(true);

    const result = await execution;
    expect(activeIds).toEqual([["toolu_short_detach"], []]);
    expect(result.details).toMatchObject({ background: true, releaseReason: "user_detach", durationMs: expect.any(Number) });
    expect(registry.activeTaskCount()).toBe(1);
    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
  });

  it("omits the command citation when the handoff has no command-evidence reader", async () => {
    // A subagent handoff has no reader, so no check would ever read the id.
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification() {} });
    const def = createBashDefinition({ ...bashExecution(registry), operations: makeMockOps(), totalYieldMs: 10_000 });

    const result = await def.execute({ command: "bun quick.ts", timeout: 2 }, backgroundContext({
      handoff: { onContent() {} },
      spawnOwned: ownedSpawnProbe().spawnOwned,
      toolUseId: "toolu_unread",
    }));

    expect(result.content).toContain("[exit code: 0]");
    expect(result.content).not.toContain("[toolUseId:");
  });

  it.each([
    [true, false],
    [undefined, true],
  ] as const)("uses raw_output=%s for a managed foreground natural exit", async (rawOutput, compressed) => {
    const output = Array.from({ length: 4_000 }, (_, index) => `line ${index + 1}`).join("\n");
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification() {} });
    const def = createBashDefinition({
      ...bashExecution(registry),
      operations: commandOutputOps(output),
      totalYieldMs: 25,
    });

    const result = await def.execute(
      { command: "print-lines", ...(rawOutput === undefined ? {} : { raw_output: rawOutput }) },
      backgroundContext({
        spawnOwned: ownedSpawnProbe().spawnOwned,
        toolUseId: `toolu_raw_${String(rawOutput)}`,
      }),
    );

    if (typeof result.content !== "string") throw new TypeError("bash answers with text");
    expect(result.content.includes("lines omitted")).toBe(compressed);
    expect(result.content.includes("line 2000\n")).toBe(!compressed);
    if (rawOutput) expect(result.content).toBe(`${output}\n[exit code: 0]`);
    else expect(result.fullContent).toBe(output);
    expect(registry.activeTaskCount()).toBe(0);
  });
});

describe("bash live output in the foreground hold", () => {
  it("streams a held command's tail live before it exits and records only its settled output", async () => {
    const exit = Promise.withResolvers<OwnedExit>();
    const streamed: string[] = [];
    const recorded: string[] = [];
    let logPath = "";
    const registry = createBackgroundWorkRegistry({
      kind: "chat",
      enqueueNotification() {},
      onExecutionOutput: (_toolUseId, output) => streamed.push(output),
      onExecutionOutputRecorded: (_toolUseId, output) => { recorded.push(output); },
    });
    const def = createBashDefinition({
      ...bashExecution(registry, createForegroundBashHoldController(() => {})),
      executionOutputThrottleMs: 5,
      totalYieldMs: 10_000,
      operations: makeMockOps({
        writeScript: async (_path, content) => {
          logPath = backgroundLogPath(content) ?? "";
          if (logPath) await Bun.write(logPath, "");
          return content.length;
        },
      }),
    });
    const execution = def.execute({ command: "make test" }, backgroundContext({
      spawnOwned: ownedSpawnProbe(() => makeMockOwnedProcess({ exited: exit.promise })).spawnOwned,
      toolUseId: "toolu_held",
    }));

    await waitUntil(() => logPath !== "");
    await Bun.write(logPath, "tick 1\n");
    await waitUntil(() => streamed.at(-1) === "tick 1\n");
    await Bun.write(logPath, "tick 1\ntick 2\n");
    await waitUntil(() => streamed.at(-1) === "tick 1\ntick 2\n");
    // Nothing a running command prints becomes history.
    expect(recorded).toEqual([]);

    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
    const result = await execution;
    expect(result.content).toContain("tick 2");
    expect(result.executionOutputTail).toBe("tick 1\ntick 2\n");
    expect(recorded).toEqual([]);
  });
});

/** A held command settles in its tool call through the same result, spool,
 *  and drain rules as any foreground command. */
describe("bash held foreground settlement", () => {
  it("ends a held command at its deadline and reports the timeout", async () => {
    const exit = Promise.withResolvers<OwnedExit>();
    const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({
      pid: 8090,
      exited: exit.promise,
      terminate: async () => {
        const settled = { code: 143, signal: "SIGTERM" as const, statusOf: "payload" as const, ownership: "surrendered" as const };
        exit.resolve(settled);
        return settled;
      },
    }));
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification() {} });
    const def = createBashDefinition({ ...bashExecution(registry), operations: makeMockOps(), totalYieldMs: 60_000 });

    const result = await def.execute({ command: "sleep 15", timeout: 0.02 }, backgroundContext({ toolUseId: "toolu_held_deadline", spawnOwned: spawn.spawnOwned }));

    expect(spawn.terminated).toEqual([8090]);
    expect(result.outcome).toBe("error");
    expect(result.content).toContain("[Command timed out after 0.02s; killed]");
    expect(result.content).toContain("[exit code: 124]");
    expect(result.details).toMatchObject({ background: false, exitCode: 124 });
    expect(registry.activeTaskCount()).toBe(0);
  });

  it("waits for a launch's stderr that arrives after the exit", async () => {
    const encoder = new TextEncoder();
    const stderr = new ReadableStream<Uint8Array>({
      start(controller) {
        setTimeout(() => {
          controller.enqueue(encoder.encode("error: the launch failed\n"));
          controller.close();
        }, 20);
      },
    });
    const def = createBashDefinition({ ...bashExecution(), operations: makeMockOps(), totalYieldMs: 60_000 });

    const result = await def.execute({ command: "failing-launch" }, backgroundContext({
      toolUseId: "toolu_held_stderr",
      spawnOwned: ownedSpawnProbe(() => makeMockOwnedProcess({
        stderr,
        exited: Promise.resolve({ code: 1, signal: null, statusOf: "payload", ownership: "surrendered" }),
      })).spawnOwned,
    }));

    expect(result.content).toContain("[stderr] error: the launch failed");
    expect(result.content).toContain("[exit code: 1]");
  });

  it("settles within the post-exit grace when stderr never ends", async () => {
    const def = createBashDefinition({ ...bashExecution(), operations: makeMockOps(), totalYieldMs: 60_000, postExitDrainGraceMs: 10 });

    const result = await def.execute({ command: "leaves-stderr-open" }, backgroundContext({
      toolUseId: "toolu_held_open_stderr",
      spawnOwned: ownedSpawnProbe(() => makeMockOwnedProcess({ stderr: new ReadableStream<Uint8Array>() })).spawnOwned,
    }));

    expect(result.content).toContain("[exit code: 0]");
  });

  it("removes a settled command's script and small log, and keeps a log its result names", async () => {
    const scratchDir = temporaryDirectory("bash-held-spool-");
    const deleted: string[] = [];
    const run = (output: string, toolUseId: string) => createBashDefinition({
      ...bashExecution(),
      totalYieldMs: 60_000,
      operations: makeMockOps({
        writeScript: async (scriptPath, content) => {
          await Bun.write(scriptPath, content);
          const logPath = backgroundLogPath(content);
          if (logPath) await Bun.write(logPath, output);
          return content.length;
        },
        deleteScript: async (scriptPath) => {
          deleted.push(scriptPath);
          fs.rmSync(scriptPath);
        },
      }),
    }).execute({ command: "print-output", raw_output: true }, backgroundContext({ toolUseId, scratchDir, spawnOwned: ownedSpawnProbe().spawnOwned }));

    const small = await run("small output\n", "toolu_held_small");
    expect(small.content).toContain("small output");
    expect(deleted).toHaveLength(1);
    expect(fs.readdirSync(scratchDir)).toEqual([]);

    const large = await run("x".repeat(2 * 1024 * 1024), "toolu_held_large");
    const named = large.retainedFullContent?.path;
    expect(named?.startsWith(scratchDir)).toBe(true);
    expect(deleted).toHaveLength(2);
    expect(fs.readdirSync(scratchDir)).toEqual([path.basename(named ?? "")]);
  });
});
