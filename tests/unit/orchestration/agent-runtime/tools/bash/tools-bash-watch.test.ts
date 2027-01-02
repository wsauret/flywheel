import { afterEach, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js";
import { loadBashParser } from "../../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-parser.js";
import { createBashDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { bashToolSurface } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash-guidance.js";
import { startManagedCommand } from "../../../../../../src/orchestration/agent-runtime/tools/bash/execution/managed-command.js";
import type { BackgroundCommandRecord } from "../../../../../../src/infra/substrate/runtime-facts/runtime-fact-types.js";
import { asRecord } from "../../../../../../src/infra/guards/record.js";
import { watchNoticeRow } from "../../../../../../src/infra/substrate/events/watch-notices.js";
import { WATCH_LIMITS } from "../../../../../../src/orchestration/agent-runtime/tools/bash/execution/watch-stream.js";
import { backgroundLogPath } from "../../../../../helpers/background-log-path.js";
import { bashExecution, makeMockOps, makeMockOwnedProcess, ownedSpawnProbe, type OwnedExit } from "./_bash-fixtures.js";
import { capabilityAccessHolding, makeContext } from "../_fixtures.js";

beforeAll(async () => {
  await loadBashParser();
});

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(10);
  }
}

function deferred<T>() {
  let resolve = (_value: T): void => {};
  const promise = new Promise<T>((res) => { resolve = res; });
  return { promise, resolve };
}

interface Delivered { readonly text: string; readonly key: string | undefined }

/** One watch launched through the bash tool, with a log the test writes and a
 *  container the test ends. */
async function launchWatch(input: { readonly timeout?: number; readonly holds?: () => boolean; readonly command?: string; readonly summary?: unknown } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-watch-"));
  directories.push(directory);
  const delivered: Delivered[] = [];
  const records: BackgroundCommandRecord[] = [];
  const registry = createBackgroundWorkRegistry({
    kind: "chat",
    enqueueNotification: (text, key) => { delivered.push({ text, key }); },
    onCommandRecorded: (record) => { records.push(record); },
    ...(input.holds ? { holdsWatchEvents: input.holds } : {}),
  });
  const exit = deferred<OwnedExit>();
  let logPath = "";
  const def = createBashDefinition({
    ...bashExecution(registry),
    tmpDir: directory,
    executionOutputThrottleMs: 10,
    postExitDrainGraceMs: 0,
    operations: makeMockOps({
      writeScript: async (_scriptPath, content) => {
        logPath = backgroundLogPath(content) ?? "";
        await Bun.write(logPath, "");
        return content.length;
      },
    }),
  });
  const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({
    pid: 4242,
    exited: exit.promise,
    terminate: async () => {
      const settled: OwnedExit = { code: null, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" };
      exit.resolve(settled);
      return settled;
    },
  }));
  const result = await def.execute(
    { ...(input.summary === undefined ? {} : { summary: input.summary }), command: input.command ?? "tail -f app.log | grep --line-buffered ERROR", watch: true, ...(input.timeout === undefined ? {} : { timeout: input.timeout }) },
    makeContext({ capabilityAccess: capabilityAccessHolding(["background-commands"]), executionCwd: directory, toolUseId: "toolu_watch", spawnOwned: spawn.spawnOwned }),
  );
  const processId = registry.processRecords()[0]?.id ?? "";
  const write = (text: string): void => { fs.appendFileSync(logPath, text); };
  return { registry, delivered, records, result, processId, write, exit, spawn, events: () => delivered.filter(({ key }) => key?.endsWith(":end") === false && key.startsWith("watch:")) };
}

describe("settled display output", () => {
  // The row of a watch counts the lines before its tail itself.
  it.each([
    ["counts the omitted lines of a command once, also when its landing report takes room", undefined, "[... 502 lines omitted ...]\nline-503\n"],
    ["states no count for a watch", { position: 0, events: 0 }, "line-503\n"],
  ] as const)("%s", async (_name, watch, start) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-display-"));
    directories.push(directory);
    const logPath = path.join(directory, "command.log");
    await Bun.write(logPath, Array.from({ length: 1500 }, (_, index) => `line-${index + 1}\n`).join(""));
    const { settlement } = startManagedCommand({
      source: { observed: Promise.resolve({ kind: "exited", code: 0, signal: null }) },
      processId: "bash-bg-display", description: "print", logPath, startedAtMs: Date.now(), identity: {},
      executionOutputThrottleMs: 0, postExitDrainGraceMs: 0, ...(watch ? { watch } : {}),
      privateCopy: { home: directory, land: async () => ({ report: "No project files changed." }) },
    });

    const { displayOutput } = await settlement;
    expect(displayOutput).toStartWith(start);
    expect(displayOutput).toEndWith("line-1500\n\nNo project files changed.");
    expect(displayOutput.match(/omitted/g)?.length ?? 0).toBe(watch ? 0 : 1);
  });
});

describe("bash watch", () => {
  it("falls back to the command for a non-text summary and delivers position-keyed batches only to its own registry", async () => {
    const other: string[] = [];
    createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => { other.push(text); } });
    const watch = await launchWatch({ summary: 42 });
    expect(watch.result.outcome).toBe("ok");
    expect(watch.result.content).toContain(`Running in background as watch ${watch.processId}. Each line`);
    expect(watch.records[0]).toMatchObject({ state: "running", watch: true });
    expect(watch.records[0]).not.toHaveProperty("summary");

    watch.write("ERROR one <tag>\nERROR two\n");
    await waitUntil(() => watch.events().length === 1);
    const first = watch.events()[0]!;
    expect(first.key).toBe(`watch:${watch.processId}:26`);
    expect(first.text).toContain("<watch_event>");
    expect(first.text).toContain("ERROR one &lt;tag&gt;");
    expect(watchNoticeRow([first.key!], first.text)).toEqual({ watch: { processId: watch.processId, description: "tail -f app.log | grep --line-buffered ERROR", kind: "event" }, text: "ERROR one <tag>\nERROR two" });

    watch.write("ERROR three\nunfinished");
    await waitUntil(() => watch.events().length === 2);
    expect(watch.events()[1]?.key).toBe(`watch:${watch.processId}:38`);

    watch.write(" tail\nlast complete\npartial");
    await Bun.sleep(5);
    watch.exit.resolve({ code: 3, signal: null, statusOf: "payload", ownership: "surrendered" });
    await waitUntil(() => watch.delivered.some(({ key }) => key === `watch:${watch.processId}:end`));
    const end = watch.delivered.find(({ key }) => key === `watch:${watch.processId}:end`)!;
    const row = watchNoticeRow([end.key!], end.text);
    expect(row?.text.split("\n")[0]).toMatch(/^The watched command exited with code 3 after .+\. It delivered \d events\.$/);
    expect(row?.text).toContain("partial");
    expect(other).toEqual([]);
  });

  it("reads nothing while its owner holds events, and continues from the same place afterwards", async () => {
    let held = true;
    const watch = await launchWatch({ holds: () => held });
    watch.write("ERROR during hold\n");
    await Bun.sleep(300);
    expect(watch.events()).toEqual([]);
    held = false;
    await waitUntil(() => watch.events().length === 1);
    expect(watch.events()[0]?.key).toBe(`watch:${watch.processId}:18`);
    expect(watch.events()[0]?.text).toContain("ERROR during hold");
    watch.registry.terminate("toolu_watch");
    await waitUntil(() => watch.delivered.some(({ key }) => key?.endsWith(":end") === true));
  });

  it("ends a hold at the deadline and names where the output that reached no event starts", async () => {
    const watch = await launchWatch({ timeout: 0.1, holds: () => true });
    watch.write("ERROR during hold\n");
    await waitUntil(() => watch.delivered.some(({ key }) => key?.endsWith(":end") === true));
    expect(watch.events()).toEqual([]);
    expect(watch.registry.processRecords()[0]?.status).not.toBe("running");
    const end = watch.delivered.at(-1)!;
    expect(watchNoticeRow([end.key!], end.text)?.text).toMatch(/^The watch reached its 0s deadline after .+ and was stopped\. It delivered 0 events\. The output after byte 0 of the log reached no event; read it at log_path\.$/);
  });

  it("keeps the lines of a watch that ends during a hold for events after it, in batches of at most 3,000 characters, before its last notice", async () => {
    let held = true;
    const watch = await launchWatch({ holds: () => held });
    const lines = Array.from({ length: 60 }, (_, index) => `ERROR ${String(index).padStart(2, "0")} ${"x".repeat(90)}`);
    watch.write(`${lines.join("\n")}\nunfinished`);
    watch.exit.resolve({ code: 1, signal: null, statusOf: "payload", ownership: "surrendered" });
    await Bun.sleep(100);
    expect(watch.delivered).toEqual([]);
    held = false;
    await waitUntil(() => watch.delivered.some(({ key }) => key?.endsWith(":end") === true));
    const texts = watch.events().map(({ key, text }) => watchNoticeRow([key!], text)?.text ?? "");
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.every((text) => text.length <= 3_000)).toBe(true);
    expect(texts.join("\n")).toBe(lines.join("\n"));
    const end = watch.delivered.at(-1)!;
    expect(watchNoticeRow([end.key!], end.text)?.text).toBe(`The watched command exited with code 1 after ${/after (.+)\. It/.exec(end.text)?.[1]}. It delivered ${texts.length} events.\nunfinished`);
  });

  it("names the deadline, five minutes by default, and a stop by a person or a pause as the way it ended", async () => {
    const defaulted = await launchWatch();
    const command = defaulted.registry.processCommand(defaulted.processId);
    expect((command?.deadlineAtMs ?? 0) - (command?.startedAtMs ?? 0)).toBe(300_000);
    defaulted.registry.terminate("toolu_watch");
    await waitUntil(() => defaulted.delivered.some(({ key }) => key?.endsWith(":end") === true));
    // The person's Stop is stated inside the watch's notice, so its row survives.
    const stopped = defaulted.delivered.at(-1)!;
    expect(stopped.text).toStartWith("<watch_ended>");
    expect(stopped.text).toContain("Do not redo the stopped work.");
    expect(watchNoticeRow([stopped.key!], stopped.text)).toEqual({
      watch: { processId: defaulted.processId, description: "tail -f app.log | grep --line-buffered ERROR", kind: "end" },
      text: expect.stringMatching(/^The watch was stopped by the person after .+\. It delivered 0 events\.$/),
    });

    // So is the interrupt that paused the agent.
    const paused = await launchWatch();
    paused.registry.pause();
    await waitUntil(() => paused.delivered.some(({ key }) => key?.endsWith(":end") === true));
    const pausedEnd = paused.delivered.at(-1)!;
    expect(pausedEnd.text).toStartWith("<watch_ended>");
    expect(watchNoticeRow([pausedEnd.key!], pausedEnd.text)?.text).toMatch(/^The watch was stopped by the interrupt of this agent after .+\. It delivered 0 events\.$/);

    // Lines that a stop leaves in an open batch reach no event, and the
    // notice says where they start.
    const batched = await launchWatch();
    batched.write("ERROR first\n");
    await waitUntil(() => batched.events().length === 1);
    batched.write("ERROR just before stop\n");
    await Bun.sleep(40);
    batched.registry.terminate("toolu_watch");
    await waitUntil(() => batched.delivered.some(({ key }) => key?.endsWith(":end") === true));
    expect(batched.events()).toHaveLength(1);
    const batchedEnd = batched.delivered.at(-1)!;
    expect(watchNoticeRow([batchedEnd.key!], batchedEnd.text)?.text).toMatch(/^The watch was stopped by the person after .+\. It delivered 1 event\. The output after byte 12 of the log reached no event; read it at log_path\.$/);

    const expiring = await launchWatch({ timeout: 0.05 });
    expiring.write("unfinished at the deadline");
    await waitUntil(() => expiring.delivered.some(({ key }) => key?.endsWith(":end") === true));
    const row = watchNoticeRow([expiring.delivered.at(-1)!.key!], expiring.delivered.at(-1)!.text);
    expect(row?.text).toMatch(/^The watch reached its 0s deadline after .+ and was stopped\. It delivered 0 events\.\nunfinished at the deadline$/);
  });

  it("refuses a watch in the foreground or with persist_after_exit", async () => {
    const def = createBashDefinition({ ...bashExecution(), operations: makeMockOps() });
    const context = makeContext({ capabilityAccess: capabilityAccessHolding(["background-commands"]) });
    for (const input of [{ background: false }, { persist_after_exit: true }]) {
      const result = await def.execute({ command: "tail -f log", watch: true, ...input }, context);
      expect(result.outcome).toBe("error");
      expect(result.content).toContain("watch=true");
    }
  });
});

describe("watch summary", () => {
  // PI-AGENT-159: the agent reads its own name for the watch in the launch result and every notice, and the rows,
  // the background index, and the end notice carry it.
  it("names a watch by its summary in the launch result, every notice, its rows, and its index record", async () => {
    const watch = await launchWatch({ summary: "  Watch app\nerrors  " });
    expect(watch.result.content).toContain(`Running in background as watch ${watch.processId}, shown to the person as "Watch app errors".`);
    expect(watch.records[0]).toMatchObject({ state: "running", watch: true, summary: "Watch app errors" });
    watch.write("ERROR one\n");
    await waitUntil(() => watch.events().length === 1);
    const event = watch.events()[0]!;
    expect(event.text).toContain("<command_summary>Watch app errors</command_summary>");
    expect(watchNoticeRow([event.key!], event.text)?.watch).toEqual({ processId: watch.processId, description: "tail -f app.log | grep --line-buffered ERROR", summary: "Watch app errors", kind: "event" });
    watch.exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
    await waitUntil(() => watch.delivered.some(({ key }) => key === `watch:${watch.processId}:end`));
    const end = watch.delivered.find(({ key }) => key === `watch:${watch.processId}:end`)!;
    expect(end.text).toContain("Start it again with bash watch=true and the same summary if you still need it.");
    expect(end.text).toContain("<command_summary>Watch app errors</command_summary>");
    const row = watchNoticeRow([end.key!], end.text);
    expect(row?.watch.summary).toBe("Watch app errors");
    expect(row?.text).toMatch(/^The watched command exited with code 0 after /);
  });

});

describe("live tail", () => {
  it("shows the current frame of a running progress line and settles on its last", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-live-tail-"));
    directories.push(directory);
    const logPath = path.join(directory, "progress.log");
    fs.writeFileSync(logPath, "start\n 10%\r 50%");
    const tails: string[] = [];
    const exit = deferred<OwnedExit>();
    const command = startManagedCommand({
      source: { owned: makeMockOwnedProcess({ exited: exit.promise }) },
      processId: "bash-bg-progress",
      description: "progress",
      logPath,
      startedAtMs: Date.now(),
      identity: { toolUseId: "toolu_progress" },
      executionOutputThrottleMs: 5,
      postExitDrainGraceMs: 0,
      emitLiveTail: (tail) => { tails.push(tail); },
    });
    await waitUntil(() => tails.length > 0);
    expect(tails).toEqual(["start\n 50%"]);
    fs.appendFileSync(logPath, "\r100%\n");
    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
    const { output } = await command.settlement;
    expect(tails.at(-1)).toBe("start\n100%\n");
    expect(output.foreground).toEqual({ kind: "complete", text: "start\n100%\n" });
  });
});

describe("watch ending", () => {
  it("stops a source that stays over the rate limit for more than 30 seconds and names too much output and the delivered count in its last row", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-watch-noisy-"));
    directories.push(directory);
    const logPath = path.join(directory, "watch.log");
    fs.writeFileSync(logPath, "");
    const delivered: Delivered[] = [];
    const outcome = deferred<Delivered>();
    const exit = deferred<OwnedExit>();
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text, key) => {
      delivered.push({ text, key });
      if (key === "watch:bash-bg-noisy:end") outcome.resolve({ text, key });
    } });
    // The watch reads the clock through Date.now, so the test moves it 1 s
    // each time the tailer has read the last line, then writes the next one:
    // one event every second is over the limit of one every 2 s.
    // The ten-event burst runs out by 20 s. A watch still running at 60 s
    // gets a normal exit, so a missing cutoff reports the wrong end reason.
    const maxLines = 60;
    let written = 0;
    let now = Date.now();
    const writeLine = (): void => {
      fs.appendFileSync(logPath, `ERROR ${written}\n`);
      written += 1;
    };
    const emitLiveTail = (tail: string): void => {
      if (!tail.split("\n").includes(`ERROR ${written - 1}`)) return;
      if (written >= maxLines) {
        exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
        return;
      }
      now += 1_000;
      setSystemTime(new Date(now));
      writeLine();
    };
    const command = startManagedCommand({
      source: { owned: makeMockOwnedProcess({ exited: exit.promise, terminate: async () => {
        const settled: OwnedExit = { code: null, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" };
        exit.resolve(settled);
        return settled;
      } }) },
      processId: "bash-bg-noisy",
      description: "yes ERROR",
      logPath,
      startedAtMs: Date.now(),
      identity: { toolUseId: "toolu_noisy" },
      registry,
      executionOutputThrottleMs: 5,
      postExitDrainGraceMs: 0,
      watch: { position: 0, events: 0 },
      emitLiveTail,
    });
    let last: Delivered;
    try {
      await command.track();
      writeLine();
      last = await outcome.promise;
    } finally {
      setSystemTime();
    }
    const events = delivered.filter(({ key }) => key !== "watch:bash-bg-noisy:end");
    expect(events.length).toBeGreaterThanOrEqual(10);
    expect(events.some(({ text }) => text.includes("<dropped_events>"))).toBe(true);
    const row = watchNoticeRow([last.key!], last.text);
    expect(row?.watch.kind).toBe("end");
    expect(row?.text).toMatch(new RegExp(`^The watch was stopped because the command wrote too much output: \\d+ events dropped over 3\\ds\\. It delivered ${events.length} events\\.`));
  });
});

describe("watch handover", () => {
  it("lets a successor continue from the place the predecessor handed over, with no line repeated or lost", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-watch-handover-"));
    directories.push(directory);
    const logPath = path.join(directory, "watch.log");
    fs.writeFileSync(logPath, "");
    const delivered: Delivered[] = [];
    const registry = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text, key) => { delivered.push({ text, key }); } });
    const exit = deferred<OwnedExit>();
    const start = (watch: { position: number; events: number }) => startManagedCommand({
      source: { owned: makeMockOwnedProcess({ exited: exit.promise }) },
      processId: "bash-bg-handover",
      description: "watch",
      logPath,
      startedAtMs: Date.now(),
      identity: { toolUseId: "toolu_handover" },
      registry,
      executionOutputThrottleMs: 10,
      postExitDrainGraceMs: 0,
      watch,
    });
    const predecessor = start({ position: 0, events: 0 });
    await predecessor.track();
    fs.appendFileSync(logPath, "a1\na2\n");
    await waitUntil(() => delivered.length === 1);
    // Read but not yet sent when the handover comes: the successor reads it again.
    fs.appendFileSync(logPath, "b1\n");
    await Bun.sleep(30);
    const place = predecessor.watchForHandover();
    expect(place).toMatchObject({ position: 6, events: 1, limiter: expect.objectContaining({ tokens: WATCH_LIMITS.burst - 1 }) });
    predecessor.release();

    const successor = start(place!);
    await successor.track();
    fs.appendFileSync(logPath, "c1\n");
    await waitUntil(() => delivered.length === 2);
    exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
    await waitUntil(() => delivered.length === 3);

    const texts = delivered.slice(0, 2).map(({ key, text }) => watchNoticeRow([key!], text)?.text);
    expect(texts).toEqual(["a1\na2", "b1\nc1"]);
    expect(delivered.map(({ key }) => key)).toEqual(["watch:bash-bg-handover:6", "watch:bash-bg-handover:12", "watch:bash-bg-handover:end"]);
    expect(watchNoticeRow([delivered[2]!.key!], delivered[2]!.text)?.text).toContain("It delivered 2 events.");
  });
});

describe("watch guidance", () => {
  // An agent reads the rules for writing a watch command before the call, on the field that every request carries,
  // and the rules of a running watch only in the result that starts one (ARCH-CONTEXT-035).
  it("states the rules for writing a watch on its field and the rules of a running watch in the result that starts one", async () => {
    const surface = bashToolSurface();
    const watchGuidance = asRecord(asRecord(surface.inputSchema.properties)?.watch)?.description;
    if (typeof watchGuidance !== "string") throw new TypeError("watch field has no description");
    expect(surface.description).not.toContain("Each line of stdout and stderr is an event");
    const guidance = [surface.description, ...(surface.promptGuidelines ?? []), watchGuidance].join("\n");
    // The cross-tool output-preservation exception lives in promptGuidelines (ARCH-CONTEXT-035).
    expect(surface.promptGuidelines?.join("\n")).toMatch(/A watch is the exception: its redirects and filtering pipes choose its events/);
    const beforeTheCall = [
      // Stdout and stderr both form the event stream, and stderr redirects or merges into a filter.
      /Each line of stdout and stderr is an event/,
      /Stderr also triggers notifications: redirect an unneeded stream to a file/,
      // One notice means an ordinary background run (background: true without watch); per-occurrence means watch: true.
      /`bash` with `background: true` without `watch` and a command that exits/,
      /`bash` with `watch: true` and an unbounded command/,
      /`bash` with `watch: true` and a command that emits lines and then exits/,
      // The person sees a watch by its summary, which says what the watch follows (PI-AGENT-159).
      /`summary` of what the watch follows/,
      // Flush each pipe stage per line.
      /flush per line/, /--line-buffered/, /fflush\(\)/,
      // Match failure states and terminal states, not only success.
      /silence is not success/, /every terminal state/, /elapsed_steps=\|Traceback\|Error\|FAILED/,
      // Emit only new items in a poll loop, handle transient failures, and poll remote APIs slowly.
      /emit one line per status change/, /"\$now" = "\$last"/, /curl \.\.\. \|\| true/, /Poll intervals: 30s\+ for remote APIs/,
      // The timeout field in seconds holds the deadline, and an unexpected empty expiry widens the filter.
      /`timeout` \(default 300 seconds, at most 3600 seconds\)/,
      /widen the filter if an expiry with no events was unexpected/,
    ];
    const onceItRuns = [
      /a watch_ended notification says how it ended and how many events it delivered; start it again to continue/,
      // Batching, caps, and rate limits are behavior stated once the watch runs.
      /within 200 ms .* into one event/,
      /cut at 500 characters and an event at 3,000/,
      /burst of 10 events, one event passes every 2 seconds/,
      /counts the dropped ones/,
      /more than 30 seconds is stopped/,
      // Wait until the deadline with the process tool; never poll or sleep.
      /call process with action wait and a soft_timeout of the time left until the deadline\. Never poll the log or sleep\./,
      /holds its lines and delivers them afterwards/,
    ];
    for (const rule of beforeTheCall) expect(watchGuidance).toMatch(rule);
    for (const rule of onceItRuns) expect(guidance).not.toMatch(rule);

    const watch = await launchWatch();
    for (const rule of onceItRuns) expect(watch.result.content).toMatch(rule);
    watch.exit.resolve({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
    await waitUntil(() => watch.delivered.some(({ key }) => key === `watch:${watch.processId}:end`));
  });
});
