import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DebugLog, type DebugLogRecordInput } from "../../../../../src/infra/diagnostics/debug-log.js";
import { isRecord } from "../../../../../src/infra/guards/record.js";
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js";
import type { ArtifactToolCall } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/artifact/artifact-results.js";
import { createArtifactTool } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/artifact/artifact-tool.js";
import { watchComments, WATCH_DEADLINE_MS, type WatchClock } from "../../../../../src/orchestration/modules/provider-claude-agent-sdk/artifact/artifact-watch.js";
import { makeContext } from "../../agent-runtime/tools/_fixtures.js";
import { watchNoticeRow } from "../../../../../src/infra/substrate/events/watch-notices.js";
import { launcherConfig } from "./_launcher-harness.js";
import fixtures from "../../../../fixtures/claude-artifact/engine-results.json";

const URL_A = "https://claude.ai/code/artifact/00000000-0000-4000-8000-000000000001";

const records: DebugLogRecordInput[] = [];
beforeEach(async () => {
  records.length = 0;
  await DebugLog.forward((record) => { records.push(record); });
});
afterEach(async () => { await DebugLog.close(); });

const call = (name: string, input: ArtifactToolCall["input"], result: ArtifactToolCall["result"]): ArtifactToolCall => ({ name, input, result, text: "" });

/** A clock whose sleeps end when the test advances it. */
function manualClock() {
  let now = 0;
  const sleepers: { readonly until: number; readonly wake: () => void }[] = [];
  const clock: WatchClock = {
    now: () => now,
    sleep: (ms, signal) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => { reject(signal.reason); }, { once: true });
      sleepers.push({ until: now + ms, wake: resolve });
    }),
  };
  const advance = async (ms: number): Promise<void> => {
    now += ms;
    for (const sleeper of sleepers.splice(0)) {
      if (sleeper.until <= now) sleeper.wake();
      else sleepers.push(sleeper);
    }
    for (let tick = 0; tick < 5; tick += 1) await Bun.sleep(0);
  };
  return { clock, advance };
}

const thread = (id: string, comments: readonly { readonly id: string; readonly role?: string }[]) => ({
  id, resolved: false, activated: true, comments: comments.map((comment) => ({ ...comment, author: "Dana", text: "x", sentToClaude: false, awaitingReply: false })),
});

describe("the comment watch", () => {
  test("the first poll sets what the chat knows, a later viewer comment wakes the chat once, an agent reply wakes nothing, and a held wake is offered again", async () => {
    const { clock, advance } = manualClock();
    const polls = [
      [thread("t1", [{ id: "c1" }])],
      [thread("t1", [{ id: "c1" }, { id: "c2" }]), thread("t2", [{ id: "c3" }])],
      [thread("t1", [{ id: "c1" }, { id: "c2" }, { id: "r1", role: "agent" }]), thread("t2", [{ id: "c3" }])],
      [thread("t1", [{ id: "c1" }, { id: "c2" }]), thread("t2", [{ id: "c3" }, { id: "c4" }])],
      [thread("t1", [{ id: "c1" }, { id: "c2" }]), thread("t2", [{ id: "c3" }, { id: "c4" }])],
    ];
    const offered: unknown[] = [];
    let accept = true;
    const controller = new AbortController();
    const watched = watchComments({
      poll: async () => polls.shift() ?? [],
      deliver: (news, poll) => { offered.push({ ...news, poll }); return accept; },
      signal: controller.signal,
      clock,
    });
    await advance(0);
    await advance(120_000);
    await advance(120_000);
    accept = false;
    await advance(120_000);
    accept = true;
    await advance(120_000);
    controller.abort("stopped");

    expect(await watched).toEqual({ end: "stopped", polls: 5, wakes: 2 });
    expect(offered).toEqual([{ comments: 2, threads: 2, poll: 2 }, { comments: 1, threads: 1, poll: 4 }, { comments: 1, threads: 1, poll: 5 }]);
  });

  test("a watch ends on its session's close, at its deadline, and after three failed polls in a row", async () => {
    const closed = new AbortController();
    const closing = watchComments({ poll: async () => [], deliver: () => true, signal: closed.signal, clock: manualClock().clock });
    await Bun.sleep(0);
    closed.abort("closed");
    expect(await closing).toMatchObject({ end: "closed" });

    const late = manualClock();
    const ending = watchComments({ poll: async () => [], deliver: () => true, signal: new AbortController().signal, clock: late.clock });
    await late.advance(0);
    for (let elapsed = 0; elapsed <= WATCH_DEADLINE_MS; elapsed += 120_000) await late.advance(120_000);
    expect(await ending).toEqual({ end: "deadline", polls: WATCH_DEADLINE_MS / 120_000, wakes: 0 });

    const failing = manualClock();
    const results = [false, false, true, false, false, false];
    const failed = watchComments({
      poll: async () => { if (results.shift() === false) throw new Error("engine failed"); return []; },
      deliver: () => true,
      signal: new AbortController().signal,
      clock: failing.clock,
    });
    for (let poll = 0; poll < 6; poll += 1) await failing.advance(120_000);
    expect(await failed).toEqual({ end: "failures", polls: 6, wakes: 0, failure: "engine failed" });
  });

  test("a poll that settles after a stop or after the deadline wakes nothing, and the deadline aborts it", async () => {
    /** Polls whose first one answers at once and whose second one waits until the test settles it. */
    const pending = () => {
      const settle = Promise.withResolvers<readonly ReturnType<typeof thread>[]>();
      let signal: AbortSignal | undefined;
      let polls = 0;
      const poll = async (pollSignal: AbortSignal) => {
        polls += 1;
        if (polls === 1) return [thread("t1", [{ id: "c1" }])];
        signal = pollSignal;
        return settle.promise;
      };
      return { settle, poll, aborted: () => signal?.aborted };
    };
    const offered: unknown[] = [];

    const stopped = manualClock();
    const stopping = pending();
    const controller = new AbortController();
    const stoppedWatch = watchComments({
      poll: stopping.poll,
      deliver: (news) => { offered.push(news); return true; },
      signal: controller.signal,
      clock: stopped.clock,
    });
    await stopped.advance(0);
    await stopped.advance(120_000);
    controller.abort("stopped");
    stopping.settle.resolve([thread("t1", [{ id: "c1" }, { id: "c2" }])]);
    expect(await stoppedWatch).toMatchObject({ end: "stopped", wakes: 0 });

    const late = manualClock();
    const lagging = pending();
    const lateWatch = watchComments({
      poll: lagging.poll,
      deliver: (news) => { offered.push(news); return true; },
      signal: new AbortController().signal,
      clock: late.clock,
    });
    await late.advance(0);
    await late.advance(WATCH_DEADLINE_MS - 60_000);
    await late.advance(60_000);
    expect(lagging.aborted()).toBe(true);
    lagging.settle.resolve([thread("t1", [{ id: "c1" }, { id: "c2" }])]);
    expect(await lateWatch).toMatchObject({ end: "deadline", polls: 2, wakes: 0 });
    expect(offered).toEqual([]);
  });

  const watchEnds = async (count: number) => {
    const ended = () => records.filter((entry) => entry.type === "provider.claude_sdk.artifact.watch" && isRecord(entry.payload) && entry.payload["event"] === "ended");
    for (let tick = 0; tick < 50 && ended().length < count; tick += 1) await Bun.sleep(1);
    return records.filter((entry) => entry.type === "provider.claude_sdk.artifact.watch").map((entry) => entry.payload);
  };

  test("the tool runs one watch per url as standing work, which holds no turn open but blocks a handoff, and which its off or a process stop ends without waking the chat", async () => {
    const notices: string[] = [];
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => { notices.push(text); } });
    const tool = createArtifactTool({ logins: [{ accountId: "a", config: launcherConfig() }], owners: new Map(), run: async () => [call("ArtifactComments", { action: "read" }, fixtures.readEmpty)], clock: manualClock().clock });
    const context = makeContext({ backgroundTasks: tasks, toolUseId: "use-1" });

    expect((await tool.execute({ action: "watch", url: URL_A, on: true }, context)).outcome).toBe("ok");
    expect(String((await tool.execute({ action: "watch", url: URL_A, on: true }, context)).content)).toContain("already runs");
    expect(tasks.processRecords()).toMatchObject([{ kind: "artifact_watch", status: "running" }]);
    expect([tasks.awaitedTaskCount(), tasks.assertHandoffReady()?.active]).toEqual([0, 1]);
    expect((await tool.execute({ action: "watch", url: URL_A, on: false }, context)).outcome).toBe("ok");

    const watchRecords = await watchEnds(1);
    expect(watchRecords).toMatchObject([{ event: "started" }, { event: "ended", end: "stopped", polls: 1 }]);
    expect(JSON.stringify(watchRecords)).not.toContain("00000000-0000-4000-8000-000000000001");
    expect(tasks.processRecords()).toMatchObject([{ kind: "artifact_watch", status: "cancelled" }]);

    expect((await tool.execute({ action: "watch", url: URL_A, on: true }, context)).outcome).toBe("ok");
    const second = tasks.processRecords().find((record) => record.status === "running");
    tasks.terminateProcess(second?.id ?? "", "agent");
    expect(await watchEnds(2)).toMatchObject([{ event: "started" }, { event: "ended", end: "stopped" }, { event: "started" }, { event: "ended", end: "stopped" }]);
    for (let tick = 0; tick < 5; tick += 1) await Bun.sleep(1);
    expect(notices).toEqual([]);
    await tasks.terminateAll();
  });

  // PI-AGENT-159: the watch names its rows by its own summary, and its last row says how it ended.
  test("a watch names each event and its end by its summary, and its end at the deadline gives the reason", async () => {
    const notices: { readonly text: string; readonly key: string | undefined }[] = [];
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text, key) => { notices.push({ text, key }); } });
    const { clock, advance } = manualClock();
    let reads = 0;
    const comments = () => reads++ === 0 ? fixtures.readEmpty : fixtures.commentsRead.result;
    const tool = createArtifactTool({ logins: [{ accountId: "a", config: launcherConfig() }], owners: new Map(), run: async () => [call("ArtifactComments", { action: "read" }, comments())], clock });
    await tool.execute({ action: "watch", url: URL_A, on: true }, makeContext({ backgroundTasks: tasks, toolUseId: "use-3" }));
    for (let elapsed = 0; elapsed <= WATCH_DEADLINE_MS; elapsed += 120_000) await advance(120_000);

    expect(await watchEnds(1)).toMatchObject([{ event: "started" }, { event: "ended", end: "deadline" }]);
    for (let tick = 0; tick < 20 && notices.length < 2; tick += 1) await Bun.sleep(1);
    const rows = notices.map((notice) => watchNoticeRow(notice.key === undefined ? undefined : [notice.key], notice.text));
    const summary = "Watch the artifact for new comments";
    expect(notices[0]?.text).toContain(`<command_summary>${summary}</command_summary>`);
    expect(rows[0]).toMatchObject({ watch: { summary, kind: "event" } });
    expect(rows.at(-1)).toMatchObject({ watch: { summary, kind: "end" }, text: "The comment watch reached its limit of 2 hours." });
    expect(notices.at(-1)?.text).toContain("Tell the person that comment watching stopped");
    await tasks.terminateAll();
  });

  test("a watch whose reads come back incomplete ends by itself and gives the chat its last notice with the reason", async () => {
    const notices: string[] = [];
    const tasks = createBackgroundWorkRegistry({ kind: "chat", enqueueNotification: (text) => { notices.push(text); } });
    const { clock, advance } = manualClock();
    const tool = createArtifactTool({ logins: [{ accountId: "a", config: launcherConfig() }], owners: new Map(), run: async () => [call("ArtifactComments", { action: "read" }, { threads: [], threads_dropped: true })], clock });
    await tool.execute({ action: "watch", url: URL_A, on: true }, makeContext({ backgroundTasks: tasks, toolUseId: "use-2" }));
    for (let poll = 0; poll < 3; poll += 1) await advance(120_000);

    expect(await watchEnds(1)).toMatchObject([{ event: "started" }, { event: "ended", end: "failures", polls: 3 }]);
    for (let tick = 0; tick < 20 && notices.length === 0; tick += 1) await Bun.sleep(1);
    expect(notices.join("\n")).toContain("<watch_ended>");
    expect(notices.join("\n")).toContain("three reads of the comments in a row failed, the last with: The read of the comments was incomplete.");
    expect(notices.join("\n")).toContain("Tell the person that comment watching stopped, and offer to start it again");
    await tasks.terminateAll();
  });
});
