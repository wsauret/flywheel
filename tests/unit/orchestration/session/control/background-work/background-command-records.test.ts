import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { BackgroundCommandRecord } from "../../../../../../src/infra/substrate/runtime-facts/runtime-fact-types.js";
import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js";
import type { BackgroundWorkResult, NoticedEnd } from "../../../../../../src/orchestration/session/control/background-work/background-work-types.js";
import { startManagedCommand } from "../../../../../../src/orchestration/agent-runtime/tools/bash/execution/managed-command.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { makeMockOwnedProcess, type OwnedExit } from "../../../agent-runtime/tools/bash/_bash-fixtures.js";

const temporaryDirectory = temporaryDirectories();

describe("createBackgroundWorkRegistry (background index records)", () => {
  it("retries a recovered command's rejected output write and deduplicates only after acknowledgement", async () => {
    let write = Promise.withResolvers<void>();
    let attempts = 0;
    const registry = createBackgroundWorkRegistry({
      kind: "chat",
      enqueueNotification: () => {},
      onExecutionOutputRecorded: () => { attempts++; return write.promise; },
    });
    const meta = { id: "recovered", type: "background_command", description: "build", toolUseId: "tool-recovered" };
    const result: BackgroundWorkResult = { status: "completed", content: "done", executionOutputTail: "final tail\n" };
    const timing = { startedAtMs: 1, settledAtMs: 2 };
    const failed = Promise.resolve(registry.recordSettlement(meta, result, timing));
    write.reject(new Error("output write refused"));
    await expect(failed).rejects.toThrow("output write refused");

    write = Promise.withResolvers<void>();
    const retry = registry.recordSettlement(meta, result, timing);
    expect(attempts).toBe(2);
    write.resolve();
    await retry;
    await registry.recordSettlement(meta, result, timing);
    expect(attempts).toBe(2);
  });

  function recordingRegistry() {
    const records: BackgroundCommandRecord[] = [];
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: () => {}, onCommandRecorded: (record) => { records.push(record); } });
    return { registry, records };
  }

  it("publishes the running and settled records before each command change", async () => {
    const records: BackgroundCommandRecord[] = [];
    const statesAtChange: string[][] = [];
    const registry = createBackgroundWorkRegistry({
      kind: "chat",
      enqueueNotification: () => {},
      onCommandRecorded: (record) => { records.push(record); },
      onChange: () => { statesAtChange.push(records.map((record) => record.state)); },
    });
    const done = Promise.withResolvers<BackgroundWorkResult>();
    registry.track({
      done: done.promise,
      meta: { id: "bash-bg-1", type: "background_command", description: "bun test", toolUseId: "toolu_bg", modelRequestId: "req-1" },
      startedAtMs: 1_000,
      kill: { run: () => {} },
    });
    expect(records).toEqual([{ toolUseId: "toolu_bg", processId: "bash-bg-1", description: "bun test", startedAtMs: 1_000, modelRequestId: "req-1", state: "running" }]);

    const before = Date.now();
    done.resolve({ status: "failed", content: "exited with code 2", exit: { code: 2 } });
    await done.promise;
    expect(statesAtChange).toEqual([["running"], ["running", "settled"]]);
    expect(records[1]).toMatchObject({ toolUseId: "toolu_bg", startedAtMs: 1_000, state: "settled", status: "failed", exitCode: 2 });
    expect(records[1]?.state === "settled" ? records[1].settledAtMs : 0).toBeGreaterThanOrEqual(before);
  });

  it("records a person's Stop as stopped, and an agent's or its interrupt's as cancelled", async () => {
    const { registry, records } = recordingRegistry();
    const byPerson = Promise.withResolvers<BackgroundWorkResult>();
    const byAgent = Promise.withResolvers<BackgroundWorkResult>();
    const byPause = Promise.withResolvers<BackgroundWorkResult>();
    registry.track({ done: byPerson.promise, meta: { id: "p", type: "background_command", description: "server", toolUseId: "toolu_p" }, kill: { run: () => {} } });
    registry.track({ done: byAgent.promise, meta: { id: "a", type: "benchmark", description: "bench", toolUseId: "toolu_a" }, kill: { run: () => {} } });

    registry.terminate("toolu_p");
    registry.terminateProcess("a", "agent");
    registry.track({ done: byPause.promise, meta: { id: "i", type: "background_command", description: "tests", toolUseId: "toolu_i" }, kill: { run: () => {} } });
    registry.pause();
    byPerson.resolve({ status: "failed", content: "terminated", exit: { code: 143 } });
    byAgent.resolve({ status: "failed", content: "terminated" });
    // A command that ends cleanly on the signal was stopped all the same.
    byPause.resolve({ status: "completed", content: "terminated", exit: { code: 0 } });
    await Promise.all([byPerson.promise, byAgent.promise, byPause.promise]);

    expect(records.filter((record) => record.state === "settled").map((record) => [record.toolUseId, record.state === "settled" ? record.status : undefined])).toEqual([["toolu_p", "stopped"], ["toolu_a", "cancelled"], ["toolu_i", "cancelled"]]);
  });

  it("records a command that a person stops by a signal as stopped, with no exit code, and names the signal to the model", async () => {
    const { registry, records } = recordingRegistry();
    const exit = Promise.withResolvers<OwnedExit>();
    const owned = makeMockOwnedProcess({
      stderr: undefined,
      exited: exit.promise,
      terminate: async () => {
        const ended: OwnedExit = { code: null, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" };
        exit.resolve(ended);
        return ended;
      },
    });
    const command = startManagedCommand({
      source: { owned }, processId: "bash-bg-stop", description: "tail -f /dev/null", logPath: join(temporaryDirectory("fw-stopped-command-"), "stop.log"),
      startedAtMs: 1_000, identity: { toolUseId: "toolu_stop" }, registry, executionOutputThrottleMs: 0, postExitDrainGraceMs: 0,
    });
    await command.track();

    expect(registry.terminate("toolu_stop")).toBe(true);
    const result = await command.done;

    const settled = records.at(-1);
    expect(settled).toMatchObject({ toolUseId: "toolu_stop", state: "settled", status: "stopped" });
    expect(settled !== undefined && "exitCode" in settled).toBe(false);
    expect(result.content).toContain("ended by signal SIGTERM");
    expect(result.content).not.toContain("exit code");
  });

  it("records the outcome of a command the host tears down and publishes its completion", async () => {
    const notes: string[] = [];
    const records: BackgroundCommandRecord[] = [];
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => notes.push(text), onCommandRecorded: (record) => { records.push(record); } });
    const done = Promise.withResolvers<BackgroundWorkResult>();
    registry.track({ done: done.promise, meta: { id: "bg", type: "background_command", description: "server", toolUseId: "toolu_bg" }, kill: { run: () => { done.resolve({ status: "failed", content: "killed", exit: { code: 143 } }); } } });

    await registry.terminateAll();

    expect(notes).toEqual([expect.stringContaining("<status>failed</status>")]);
    expect(notes[0]).toContain("killed");
    expect(records.at(-1)).toMatchObject({ toolUseId: "toolu_bg", state: "settled", status: "failed", exitCode: 143 });
  });

  it.each([{ watch: false }, { watch: true }])("hands a command's end to the write that holds its notice, and keeps the command live until then (watch: $watch)", async ({ watch }) => {
    const records: BackgroundCommandRecord[] = [];
    const ends = new Map<string | undefined, NoticedEnd>();
    const outputs: number[] = [];
    const registry = createBackgroundWorkRegistry({
      kind: "chat", onCommandRecorded: (record) => { records.push(record); },
      onExecutionOutputRecorded: () => { outputs.push(ends.size); },
      enqueueNotification: (_text, key, _runtimeNotice, end) => { if (end) ends.set(key, end); return new Promise<void>(() => {}); },
    });
    const exit = Promise.withResolvers<OwnedExit>();
    const command = startManagedCommand({
      source: { owned: makeMockOwnedProcess({ stderr: undefined, exited: exit.promise }) }, processId: "bash-bg-held", description: "make", logPath: join(temporaryDirectory("fw-held-end-"), "make.log"),
      startedAtMs: 1_000, identity: { toolUseId: "toolu_make" }, registry, executionOutputThrottleMs: 0, postExitDrainGraceMs: 0, ...(watch ? { watch: { position: 0, events: 0 } } : {}),
    });
    await command.track();
    writeFileSync(command.logPath, "built\n");
    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
    await command.done;
    await Promise.resolve();

    const settled = { toolUseId: "toolu_make", processId: "bash-bg-held", state: "settled", status: "completed", exitCode: 0 };
    const end = ends.get(watch ? "watch:bash-bg-held:end" : "command:bash-bg-held");
    expect(end?.record).toMatchObject(settled);
    // The output is stored before the end, so a crash between the two loses neither.
    expect(outputs).toEqual([0]);
    expect(records.map(({ state }) => state)).toEqual(["running"]);
    expect(registry.liveCommands().has("bash-bg-held")).toBe(true);

    end?.recorded();
    end?.recorded();
    expect(records.slice(1)).toMatchObject([settled]);
    expect(registry.liveCommands().size).toBe(0);
    expect(registry.awaitedTaskCount()).toBe(1);
  });

  it("settles a command whose exit no one observed at its start, which states no time that nothing ran", async () => {
    const { registry, records } = recordingRegistry();
    const observed = Promise.withResolvers<BackgroundWorkResult>();
    registry.track({ done: observed.promise, meta: { id: "adopted", type: "background_command", description: "dev server", toolUseId: "toolu_adopted" }, startedAtMs: 1_000 });
    observed.resolve({ status: "failed", content: "ended with the previous runtime" });
    await registry.recordSettlement({ id: "settled-elsewhere", type: "background_command", description: "build", toolUseId: "toolu_elsewhere" }, { status: "failed", content: "its supervisor kept no outcome" }, { startedAtMs: 1_000, settledAtMs: 9_000_000 });
    await observed.promise;

    const unseen = { state: "settled", status: "failed", startedAtMs: 1_000, settledAtMs: 1_000 };
    expect(records).toMatchObject([
      { toolUseId: "toolu_adopted", state: "running" },
      { toolUseId: "toolu_elsewhere", ...unseen },
      { toolUseId: "toolu_adopted", ...unseen },
    ]);
  });

  it("records no subagent, no command without a tool call, and nothing for a command it handed over", async () => {
    const { registry, records } = recordingRegistry();
    const handed = Promise.withResolvers<BackgroundWorkResult>();
    registry.track({ done: new Promise<BackgroundWorkResult>(() => {}), meta: { id: "sub", type: "subagent", description: "worker", toolUseId: "toolu_sub" } });
    registry.track({ done: new Promise<BackgroundWorkResult>(() => {}), meta: { id: "bare", type: "background_command", description: "no call" } });
    registry.track({ done: handed.promise, meta: { id: "handed", type: "background_command", description: "dev server", toolUseId: "toolu_handed" } });

    registry.detach("handed");
    handed.resolve({ status: "completed", content: "ended elsewhere", exit: { code: 0 } });
    await handed.promise;

    expect(records.map((record) => [record.toolUseId, record.state])).toEqual([["toolu_handed", "running"]]);
  });
});
