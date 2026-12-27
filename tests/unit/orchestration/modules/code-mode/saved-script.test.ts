import { describe, expect, it, setSystemTime } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readDefinition } from "../../../../../src/orchestration/agent-runtime/tools/read/read.js";
import { editDefinition } from "../../../../../src/orchestration/agent-runtime/tools/edit/edit.js";
import { FileReadLedger } from "../../../../../src/orchestration/agent-runtime/tools/files/file-read-ledger.js";
import { fetchDefinition } from "../../../../../src/orchestration/agent-runtime/tools/bash/fetch.js";
import { SAVED_WORK_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/control/saved-work.js";
import { scriptedWorker } from "../../../../helpers/code-mode-worker.js";
import { mcpPortsOver } from "../../../../helpers/mcp.js";
import { createMcpNestedTool } from "../../../../../src/orchestration/modules/mcp/nested-tool.js";
import { serverBinding } from "../../../../../src/orchestration/modules/mcp/manager/registry-owner.js";
import { answering, heldTool, reached, REJECT, replacementFixtures, resultOf, runningAgent } from "./_replacement-fixtures.js";

const { conversation, cleanups } = replacementFixtures();
const FETCH = new Map([["fetch", { tool: fetchDefinition, registrationId: "fetch.script" }]]);
const CUT = (tool: string): string => `rejected: Tool '${tool}' was cut by a restart of the runtime. Its effect may have completed. Check it before you call it again.`;
const SECRET = `ghp_${"a1B2".repeat(9)}`;

/** A server that answers each request once the test lets it. */
function heldServer() {
  const requests: string[] = [];
  const arrived = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: async ({ method }) => {
    requests.push(method);
    arrived.resolve();
    await answer.promise;
    return new Response(null, { status: 204, headers: { "x-mark": "kept" } });
  } });
  cleanups.push(async () => { answer.resolve(); await server.stop(true); });
  return { url: `http://127.0.0.1:${server.port}/`, requests, arrived: arrived.promise, answer: answer.resolve };
}

describe("a saved script", () => {
  it("keeps the answer of a request that ended during the stop, with its headers, and sends it no more", async () => {
    const chat = conversation();
    const server = heldServer();
    const first = chat.build({ functions: FETCH, runsOut: [] });
    void first.run(`const { status, headers } = await fetch("${server.url}", { method: "HEAD" }); return status + " " + headers.get("x-mark")`);
    await server.arrived;
    await first.replace(server.answer);
    const second = chat.build({ functions: FETCH });
    await second.takeUp();
    expect(resultOf(await second.notice())).toStartWith("204 kept\n");
    expect(server.requests).toEqual(["HEAD"]);
  });

  it("does not run a call again whose record the stop could not wait for", async () => {
    const chat = conversation();
    const read = heldTool("read");
    const record = Promise.withResolvers<void>();
    const first = chat.build({ tools: [read.tool], holdRecord: (tool) => tool === "read" ? record.promise : undefined, runsOut: ["calls", "join"] });
    void first.run(`${REJECT} return await outcome(tools.read({}))`);
    await read.started;
    read.finish("done");
    const replaced = first.replace();
    await reached(() => chat.rows().length === 1);
    const calls: string[] = [];
    const second = chat.build({ tools: [answering("read", "again", calls)] });
    await second.takeUp();
    expect(resultOf(await second.notice())).toStartWith(CUT("read"));
    expect(calls).toEqual([]);
    record.resolve();
    await replaced;
  });

  it("repeats a cut read that the script called by another spelling of its name", async () => {
    const chat = conversation();
    const read = heldTool("read");
    const first = chat.build({ tools: [read.tool] });
    void first.run(`${REJECT} return await outcome(tools.READ({}))`);
    await read.started;
    await first.replace();
    const second = chat.build({ tools: [answering("read", "again")] });
    await second.takeUp();
    expect(resultOf(await second.notice())).toStartWith("Note: tool 'READ' was read as 'read'.\nagain\n");
  });

  it.each([
    { what: "a recognized secret", value: `Bearer ${SECRET}`, saved: false },
    { what: "plain values", value: "plain", saved: true },
  ])("that holds $what is on disk: $saved", async ({ value, saved }) => {
    const chat = conversation();
    const server = heldServer();
    const first = chat.build({ functions: FETCH });
    void first.run(`const response = await fetch("${server.url}", { headers: { authorization: "${value}" } }); return response.status`);
    await server.arrived;
    await first.replace();
    expect([chat.rows().length, chat.files().length]).toEqual(saved ? [1, 1] : [0, 0]);
    if (!saved) expect(resultOf(first.notices[0])).toContain("its state could not be saved: it held a recognized secret.");
  });

  it("that holds a recognized credential in a variable ends with one report of its calls, and no file of the project holds the credential", async () => {
    const chat = conversation();
    const wait = heldTool("wait");
    const first = chat.build({ tools: [answering("before", "one"), wait.tool] });
    // The source holds no credential, because the conversation keeps the source.
    void first.run('const held = ["ghp", "a1B2".repeat(9)].join("_"); await tools.before({}); await tools.wait({}); return held.length');
    await wait.started;
    await first.replace();
    expect([chat.rows(), chat.files()]).toEqual([[], []]);
    expect(first.notices).toHaveLength(1);
    expect(resultOf(first.notices[0])).toContain("its state could not be saved: it held a recognized secret.");
    expect(resultOf(first.notices[0])).toContain("Tool calls that already ran; they are not undone:\n- before({})");
    const kept = [...new Bun.Glob("**/*").scanSync({ cwd: chat.dir, dot: true, onlyFiles: true })];
    expect(kept).not.toEqual([]);
    expect(kept.filter((name) => readFileSync(join(chat.dir, name)).includes(SECRET))).toEqual([]);
    const second = chat.build({ tools: [wait.tool] });
    await second.takeUp();
    expect([second.listed(), second.notices]).toEqual([[], []]);
  });

  it("reports its expired deadline as any script does, and stops its command", async () => {
    const chat = conversation();
    const first = chat.build();
    void first.run('// @options: {"timeout_ms": 600000}\nreturn await tools.bash({ command: "bun server.ts" })');
    await first.held();
    await first.replace();
    try {
      setSystemTime(Date.now() + 700_000);
      // Its guest does not start before the deadline ends it.
      const second = chat.build({ service: { openWorker: () => scriptedWorker() } });
      await second.takeUp();
      expect(resultOf(await second.notice())).toStartWith("Execution timed out after 600000ms.");
      await reached(() => second.registry.liveCommands().size === 0);
      expect([second.notices.length, second.delivered]).toEqual([1, []]);
    } finally {
      setSystemTime();
    }
  });

  it("still warns of an edit outside the lines that were read before the restart", async () => {
    const chat = conversation();
    const wait = heldTool("wait");
    writeFileSync(join(chat.dir, "lines.txt"), Array.from({ length: 60 }, (_, line) => `line ${line + 1}\n`).join(""));
    const tools = [wait.tool, readDefinition, editDefinition];
    const first = chat.build({ tools, readLedger: new FileReadLedger() });
    void first.run(`${REJECT} await tools.read({ path: "lines.txt:1-1" }); await outcome(tools.wait({})); return JSON.stringify(await outcome(tools.edit({ path: "lines.txt", edits: [{ old_string: "line 45", new_string: "changed" }] })))`);
    await wait.started;
    await first.replace();
    const second = chat.build({ tools, readLedger: new FileReadLedger() });
    await second.takeUp();
    expect(resultOf(await second.notice())).toContain("the last read of lines.txt did not cover lines 45-45");
  });

  it("gets the end of a command that came between two builds, and no store holds a credential that it printed", async () => {
    const chat = conversation();
    const first = chat.build();
    void first.run('return (await tools.bash({ command: "bun server.ts" })).output');
    await first.held();
    await first.replace();
    const second = chat.build();
    await second.adopt();
    chat.endCommand(0, { output: `token ${SECRET}\n` });
    await reached(() => chat.rows().some(({ raw }) => raw.includes("\"end\"")));
    expect(chat.rows()[0]?.raw).toContain("token [redacted secret]");
    expect(chat.rows()[0]?.raw).not.toContain(SECRET);
    second.lend();
    expect(resultOf(await second.notice())).toStartWith("token [redacted secret]\n");
  });

  it("is the one registered process while it waits for its command, ends with one notice when it is stopped, and the command ends with it unnoticed", async () => {
    const chat = conversation();
    const first = chat.build();
    void first.run('return await tools.bash({ command: "bun server.ts" })');
    await first.held();
    await first.replace();
    const second = chat.build();
    await second.takeUp();
    // The script took up its call once the guest runs it again.
    await reached(() => chat.files().length === 0);
    expect(second.registry.liveCommands().size).toBe(1);
    expect([second.listed(), await chat.indexed()]).toEqual([["outer"], ["outer"]]);
    const commandsEnd = chat.holdStops();
    second.registry.terminateProcess(second.script()?.id ?? "", "agent");
    expect(await second.notice()).toContain("The script was stopped before it ended.");
    const ends = [...second.registry.liveCommands().values()].flatMap((command) => command.owner === "host" ? [command.done] : []);
    expect(ends).toHaveLength(1);
    // The command that still stops is no work of its own.
    await reached(() => second.listed().length === 0);
    commandsEnd();
    await Promise.all(ends);
    await reached(() => second.registry.liveCommands().size === 0);
    await chat.recorded();
    await Bun.sleep(0);
    expect(await chat.indexed()).toEqual(["outer"]);
    expect([second.notices.length, second.delivered]).toEqual([1, []]);
  });

  it("continues once when the loop lends its tools again before the first loan did", async () => {
    const chat = conversation();
    const wait = heldTool("wait");
    const first = chat.build({ tools: [wait.tool] });
    void first.run(`${REJECT} return await outcome(tools.wait({}))`);
    await wait.started;
    await first.replace();
    const second = chat.build({ tools: [wait.tool] });
    await second.takeUp();
    second.lend();
    expect(resultOf(await second.notice())).toStartWith(CUT("wait"));
    expect(second.notices).toHaveLength(1);
    await reached(() => chat.rows().length === 0);
  });

  it("that could not continue leaves its command to the conversation, also after another replacement", async () => {
    const chat = conversation();
    const first = chat.build();
    void first.run('return await tools.bash({ command: "bun server.ts" })');
    await first.held();
    await first.replace();
    expect(chat.commandRows().map(({ payload }) => Object.keys(payload))).toEqual([expect.not.arrayContaining(["awaitedBy"])]);
    const second = chat.build({ noCode: true });
    await second.adopt();
    expect([second.listed(), await chat.indexed()]).toEqual([["outer"], ["outer"]]);
    second.lend();
    await second.notice();
    await reached(() => !second.listed().includes("outer"));
    expect([second.listed(), await chat.indexed()]).toEqual([["outer#1"], ["outer", "outer#1"]]);
    await second.replace();
    expect(chat.rows()).toEqual([]);
    const third = chat.build();
    await third.takeUp();
    chat.endCommand(0);
    expect(await third.notice()).toContain("Background command exited with code 0");
    expect(third.notices).toHaveLength(1);
  });

  it("is reported once after a crash that followed its claim, with each command end that it did not take, and never runs", async () => {
    const chat = conversation();
    const agent = runningAgent();
    const wait = heldTool("wait");
    const first = chat.build({ tools: [wait.tool], functions: agent.functions });
    void first.run(`${REJECT}
      const ends = [tools.bash({ command: "bun one.ts" }), tools.bash({ command: "bun two.ts" })].map((call) => call.then(({ exit_code }) => exit_code));
      const child = agent("work");
      await ends[0]; return await outcome(tools.wait({}));`);
    await Promise.all([first.held(2), agent.started]);
    await first.replace();

    const waits = heldTool("wait");
    let crashes = false;
    // The process dies in the step after the store kept the second end, so the script does not take it.
    const second = chat.build({ tools: [waits.tool], functions: agent.functions, writer: (own) => ({
      swapInFlightBatch: async (sessionId, swaps) => {
        const stored = await own.swapInFlightBatch(sessionId, swaps);
        if (crashes) second.crash();
        return stored;
      },
    }) });
    await second.takeUp();
    chat.endCommand(1, { index: 0 });
    // The script took the first end.
    await waits.started;
    await reached(() => chat.rows()[0]?.raw.includes("\"end\"") === false);
    crashes = true;
    chat.endCommand(2, { index: 1 });
    await reached(() => chat.rows()[0]?.raw.includes("\"end\"") === true);

    const third = chat.build({ tools: [answering("wait", "never")] });
    await third.takeUp();
    const report = resultOf(await third.notice());
    expect(report).toContain("could not continue after the restart because Flywheel ended unexpectedly while the script continued.");
    expect(report).toContain("Subagents that the script started, each of which reports by itself: session child-1.");
    expect(third.delivered.map(({ text }) => text)).toEqual([expect.stringContaining("Background command exited with code 2")]);
    expect([chat.rows(), chat.files()]).toEqual([[], []]);
    await third.owner.reportLostScripts();
    third.crash();

    const fourth = chat.build();
    await fourth.takeUp();
    await fourth.owner.reportLostScripts();
    expect([fourth.notices, fourth.delivered]).toEqual([[], []]);
  });

  it("is reported after a crash that came before its guest started, and keeps its file until then", async () => {
    const chat = conversation();
    const wait = heldTool("wait");
    const first = chat.build({ tools: [wait.tool] });
    void first.run("return await tools.wait({})");
    await wait.started;
    await first.replace();
    const second = chat.build({ tools: [wait.tool], service: { openWorker: () => scriptedWorker() } });
    await second.takeUp();
    await reached(() => chat.rows()[0]?.payload.claimed === true);
    await Bun.sleep(5);
    expect(chat.files()).toHaveLength(1);
    second.crash();
    const third = chat.build({ tools: [wait.tool] });
    await third.takeUp();
    expect(resultOf(await third.notice())).toContain("because Flywheel ended unexpectedly while the script continued.");
    expect([chat.rows(), chat.files(), wait.calls()]).toEqual([[], [], 1]);
  });

  it.each([
    { change: "stays the same", args: ["--root", "/a"], answer: "pong" },
    { change: "is replaced under the same name", args: ["--root", "/b"], answer: "rejected: The loop.ping tool is not available to this agent any more. Do not call loop.ping again." },
  ])("calls an external tool only while its server $change", async ({ args, answer }) => {
    const chat = conversation();
    const wait = heldTool("wait");
    const called: string[] = [];
    const ping = (own: readonly string[]) => createMcpNestedTool({
      ...mcpPortsOver([{ server: "loop", name: "ping", inputSchema: { type: "object" } }], async () => {
        called.push(own.join(" "));
        return { content: [{ type: "text", text: "pong" }], isError: false };
      }),
      binding: () => serverBinding({ command: "server", args: own, env: {}, enabled: true }),
    }, { server: "loop", name: "ping", inputSchema: { type: "object" } });
    const first = chat.build({ tools: [wait.tool, ping(["--root", "/a"])] });
    void first.run(`${REJECT} await outcome(tools.wait({})); return await outcome(tools.loop.ping({}).then(({ content }) => content))`);
    await wait.started;
    await first.replace();
    const second = chat.build({ tools: [wait.tool, ping(args)] });
    await second.takeUp();
    expect(resultOf(await second.notice())).toStartWith(`${answer}\n`);
    expect(called).toEqual(answer === "pong" ? ["--root /a"] : []);
  });
});

/** The time of a stop, which passes only when the test says so. */
function manualClock() {
  let nowMs = 0;
  const timers = new Set<{ readonly atMs: number; readonly run: () => void }>();
  return {
    clock: {
      now: () => nowMs,
      after(ms: number, run: () => void) {
        const timer = { atMs: nowMs + ms, run };
        timers.add(timer);
        return () => { timers.delete(timer); };
      },
    },
    nowMs: () => nowMs,
    waits: () => timers.size,
    pass(ms: number): void {
      nowMs += ms;
      for (const timer of timers) {
        if (timer.atMs > nowMs || !timers.delete(timer)) continue;
        timer.run();
      }
    },
  };
}

describe("the one deadline of a planned stop", () => {
  it("ends a script whose row does not land in time, and the row that lands later goes with its file", async () => {
    const chat = conversation();
    const wait = heldTool("wait");
    const time = manualClock();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const late: string[] = [];
    const first = chat.build({ tools: [wait.tool], service: { clock: time.clock }, writer: (own) => ({
      putInFlight: async (sessionId, kind, key, payload) => {
        if (kind !== SAVED_WORK_IN_FLIGHT_KIND) return await own.putInFlight(sessionId, kind, key, payload);
        entered.resolve();
        await release.promise;
        await own.putInFlight(sessionId, kind, key, payload);
        late.push(key);
      },
    }) });
    void first.run("return await tools.wait({})");
    await wait.started;
    const replaced = first.replace();
    // The deadline, the wait for the state, and the grace of the open call.
    await reached(() => time.waits() === 3);
    time.pass(500);
    await entered.promise;
    time.pass(1_500);
    await replaced;
    expect(resultOf(first.notices[0])).toContain("its state could not be saved: Flywheel had no more time for it.");
    expect([chat.rows(), chat.files(), first.notices.length]).toEqual([[], [], 1]);
    release.resolve();
    await reached(() => late.length === 1);
    await reached(() => chat.rows().length === 0);
    const second = chat.build({ tools: [wait.tool] });
    await second.takeUp();
    expect(second.script()).toBeUndefined();
  });

  it("is one for all scripts, whose waits run together", async () => {
    const chat = conversation();
    const wait = heldTool("wait");
    const time = manualClock();
    const first = chat.build({ tools: [wait.tool], service: { clock: time.clock } });
    for (let script = 0; script < 20; script += 1) void first.run("return await tools.wait({})", `script-${script}`);
    await reached(() => wait.calls() === 20);
    const replaced = first.replace();
    await reached(() => time.waits() === 41);
    time.pass(500);
    await replaced;
    expect([time.nowMs(), chat.rows().length, chat.files().length]).toEqual([500, 20, 20]);
  });
});
