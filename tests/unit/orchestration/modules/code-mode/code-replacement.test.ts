import { describe, expect, it, setSystemTime } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolStateSnapshot } from "../../../../../src/infra/substrate/session-content-schema.js";
import { writeFileDefinition } from "../../../../../src/orchestration/agent-runtime/tools/edit/write-file.js";
import { FileReadLedger } from "../../../../../src/orchestration/agent-runtime/tools/files/file-read-ledger.js";
import { readFileDefinition } from "../../../../../src/orchestration/agent-runtime/tools/read/read-file.js";
import type { RuntimeTool, ToolStateBatch } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { fetchDefinition } from "../../../../../src/orchestration/agent-runtime/tools/bash/fetch.js";
import { MAGIC } from "../../../../../src/orchestration/modules/code-mode/invocation/script-snapshot.js";
import { SAVED_WORK_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/control/saved-work.js";
import { scriptedWorker } from "../../../../helpers/code-mode-worker.js";
import { sharedTool } from "./_code-tool-fixtures.js";
import { answering, heldTool, reached, REJECT, replacementFixtures, resultOf, runningAgent } from "./_replacement-fixtures.js";

const { conversation, cleanups } = replacementFixtures();

describe("a script at a planned replacement", () => {
  it("leaves each open call for the next build as its kind decides, and no finished call runs again", async () => {
    const chat = conversation();
    const read = heldTool("read");
    const submit = heldTool("submit");
    const quick = heldTool("quick");
    const agent = runningAgent();
    const first = chat.build({ tools: [answering("before", "one"), read.tool, submit.tool, quick.tool, answering("later", "unused")], functions: agent.functions });
    const call = first.run(`${REJECT}
      const one = await tools.before({});
      const quick = tools.quick({}).then((value) => outcome(tools.later({})).then((later) => value + " " + later));
      const open = [tools.bash({ command: "bun server.ts" }).then(({ exit_code }) => exit_code), tools.read({}), tools.submit({}), agent("work")].map(outcome);
      return JSON.stringify([one, await quick, ...await Promise.all(open)])`);
    await Promise.all([first.held(), read.started, submit.started, quick.started, agent.started]);

    await first.replace(() => {
      quick.finish("quick");
      return reached(() => chat.facts.some((fact) => fact.startsWith("outer#2 ok")));
    });

    expect(await call).toMatchObject({ outcome: "ok", details: { background: true, releaseReason: "replacement" } });
    expect(first.notices).toEqual([]);
    const [saved] = await chat.saved();
    const command = chat.commandRows()[0]?.key;
    expect(saved?.waiting.map(({ state }) => state)).toEqual([
      { kind: "answered", reply: { kind: "value", content: "quick", json: false } }, { kind: "command", processId: command ?? "" }, { kind: "repeat" }, { kind: "cut" }, { kind: "child", sessionId: "child-1", toolUseId: expect.any(String) },
    ]);
    expect(chat.rows()[0]?.payload).toMatchObject({ commands: [{ processId: command }], children: [{ sessionId: "child-1" }] });
    // The next build waits for the child under the id of the open call, so that call alone has no result.
    const childCall = saved?.waiting.flatMap(({ state }) => state.kind === "child" ? [state.toolUseId] : [])[0];
    expect(chat.facts.filter((fact) => fact.startsWith(`${childCall} `))).toEqual([`${childCall} input subagent`]);

    const calls: string[] = [];
    const again: RuntimeTool = { ...sharedTool("subagent", async (_input, { script }) => ({ outcome: "ok", content: `child ${script?.reconnects}` })), inputSchema: { type: "object" } };
    const second = chat.build({ tools: ["before", "read", "submit", "quick", "later"].map((name) => answering(name, `${name} again`, calls)), functions: new Map([["agent", { tool: again, registrationId: "subagent.script" }]]) });
    await second.takeUp();
    await reached(() => calls.length >= 2);
    expect(second.script()?.status).toBe("running");
    chat.endCommand(3);

    expect(resultOf(await second.notice())).toStartWith(JSON.stringify([
      "one", "quick later again", 3, "read again", "rejected: Tool 'submit' was cut by a restart of the runtime. Its effect may have completed. Check it before you call it again.", "child child-1",
    ]));
    expect(resultOf(await second.notice())).toContain("were not saved, because it ended in the background");
    expect(calls.toSorted()).toEqual(["later", "read"]);
    expect(chat.commands).toHaveLength(1);
    // The command's end went to the script, and the ids of new calls go on from the saved number.
    expect([second.notices.length, second.delivered]).toEqual([1, []]);
    expect(chat.facts.filter((fact) => fact.includes(" input ")).map((fact) => fact.split(" ")[0])).toEqual(Array.from({ length: 8 }, (_, index) => `outer#${index + 1}`));
    expect(chat.rows()).toEqual([]);
    // No part of a script that goes on waits for the removal of its file.
    await reached(() => chat.files().length === 0);
  });

  it("starts a call that still waited for its message on the next build only", async () => {
    const chat = conversation();
    const calls: string[] = [];
    const control: RuntimeTool = { ...answering("control", "ran", calls), deferUntilAssistantCommitted: true };
    // The replacement comes before the message that holds the script is stored.
    const first = chat.build({ tools: [control], committed: new Promise(() => {}) });
    void first.run("return await tools.control({})");
    await reached(() => chat.facts.includes("outer#1 input control"));
    await first.replace();
    expect((await chat.saved())[0]?.waiting.map(({ state }) => state.kind)).toEqual(["start"]);
    expect(calls).toEqual([]);

    const second = chat.build({ tools: [control] });
    await second.takeUp();
    expect(resultOf(await second.notice())).toStartWith("ran\n");
    expect(calls).toEqual(["control"]);
  });

  it("goes on in its launch directory with its own tools: one that is off now refuses, and a new one is no tool of it", async () => {
    const chat = conversation();
    const wait = heldTool("wait");
    const where = (name: string): RuntimeTool => sharedTool(name, async (_input, { executionCwd }) => ({ outcome: "ok", content: executionCwd }));
    const first = chat.build({ tools: [wait.tool, where("where"), answering("off", "on")] });
    void first.run(`${REJECT} await outcome(tools.wait({})); return JSON.stringify([await tools.where({}), await outcome(tools.off({})), await outcome(tools.added({}))])`);
    await wait.started;
    await first.replace();

    const second = chat.build({ cwd: join(chat.dir, "moved"), tools: [wait.tool, where("where"), answering("added", "new")] });
    await second.takeUp();
    expect(JSON.parse(resultOf(await second.notice()).split("\n")[0] ?? "")).toEqual([
      chat.dir, "rejected: The off tool is not available to this agent any more. Do not call off again.", expect.stringContaining("rejected: Unknown tool 'added'"),
    ]);
  });

  it("crosses a second replacement, also before its conversation has a loop, and takes the end of a command that came meanwhile", async () => {
    const chat = conversation();
    const first = chat.build();
    void first.run("return (await tools.bash({ command: \"bun server.ts\" })).exit_code");
    await first.held();
    await first.replace();

    // A subagent's host adopts before its first request, and the script waits for that.
    const second = chat.build();
    await second.adopt();
    expect(second.script()?.status).toBe("running");
    expect(chat.rows()).toHaveLength(1);
    await second.replace();
    expect([second.notices, second.delivered]).toEqual([[], []]);

    const third = chat.build();
    await third.takeUp();
    // The script runs once its file is gone, and its row stands until it ends.
    await reached(() => chat.files().length === 0);
    expect(chat.rows()[0]?.payload.claimed).toBe(true);
    await third.replace();
    expect(chat.rows()[0]?.payload.claimed).toBeUndefined();
    expect((await chat.saved())[0]?.waiting.map(({ state }) => state.kind)).toEqual(["command"]);

    const fourth = chat.build();
    await fourth.adopt();
    chat.endCommand(7);
    await reached(() => chat.rows().some(({ raw }) => raw.includes("\"end\"")));
    await fourth.replace();

    const fifth = chat.build();
    await fifth.takeUp();
    expect(resultOf(await fifth.notice())).toStartWith("7\n");
    expect([fifth.notices.length, fifth.delivered]).toEqual([1, []]);
    expect(chat.commands).toHaveLength(1);
  });

  it("stops in the middle of a computation or of a loop of quick calls, and goes on from there", async () => {
    const chat = conversation();
    const calls: string[] = [];
    const begins: string[] = [];
    const tools = [answering("quick", "x", calls), answering("begin", "", begins)];
    const first = chat.build({ tools, runsOut: [] });
    // It computes for an hour, which passes only between the two builds.
    void first.run("const until = Date.now() + 3_600_000; await tools.begin({}); let turns = 0; while (Date.now() < until) turns += 1; return turns > 0 ? \"computed\" : \"skipped\"", "computes");
    void first.run("let got = \"\"; for (let turn = 0; turn < 300; turn += 1) got += await tools.quick({}); return got.length", "loops");
    await reached(() => calls.length > 5 && begins.length === 1);
    await first.replace();
    expect(calls.length).toBeLessThan(300);
    expect((await chat.saved()).map(({ toolUseId }) => String(toolUseId)).toSorted()).toEqual(["computes", "loops"]);

    try {
      setSystemTime(Date.now() + 7_200_000);
      const second = chat.build({ tools });
      await second.takeUp();
      await reached(() => second.notices.length === 2);
      expect(second.notices.map((notice) => resultOf(notice).split("\n")[0]).toSorted()).toEqual(["300", "computed"]);
      expect([calls.length, begins.length]).toEqual([300, 1]);
    } finally {
      setSystemTime();
    }
  });

  it("ends with a report when it can still read a web response, because no state can hold that", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode("first")); } })) });
    cleanups.push(async () => { await server.stop(true); });
    const chat = conversation();
    const wait = heldTool("wait");
    const first = chat.build({ tools: [wait.tool], functions: new Map([["fetch", { tool: fetchDefinition, registrationId: "fetch.script" }]]), runsOut: ["state", "calls"] });
    void first.run(`const response = await fetch("http://127.0.0.1:${server.port}/"); await tools.wait({}); return await response.text()`);
    await wait.started;
    await first.replace();
    expect(chat.rows()).toEqual([]);
    expect(resultOf(first.notices[0] ?? "")).toContain("its state could not be saved: it did not stop in time, as a script that reads a web response does not.");
  });

  it("ends with a report when its Worker does not give its state, and its command becomes a command of the conversation", async () => {
    const chat = conversation();
    const first = chat.build({ runsOut: ["state", "calls"], service: { openWorker: () => scriptedWorker((message, worker) => {
      if (message.type === "start") worker.send({ type: "call", key: "call:0", name: "bash", input: { command: "bun server.ts" } });
    }) } });
    const call = first.run("unused by the scripted guest");
    await first.held();
    await first.replace();
    expect(await call).toMatchObject({ details: { releaseReason: "replacement" } });
    expect(chat.rows()).toEqual([]);
    expect(first.notices).toHaveLength(1);
    expect(resultOf(first.notices[0] ?? "")).toContain("its state could not be saved: it did not stop in time");
    expect(resultOf(first.notices[0] ?? "")).toContain("- bash({\"command\":\"bun server.ts\"}) (moved to the background)");
    expect(chat.commandRows()).toHaveLength(1);

    const second = chat.build();
    await second.takeUp();
    chat.endCommand(0);
    expect(await second.notice()).toContain("Background command exited with code 0");
  });

  /** Makes the bytes after the header no state of an engine, under a header and a hash that hold. */
  const refusedState = (path: string, chat: ReturnType<typeof conversation>): void => {
    const content = new Uint8Array(readFileSync(path));
    content.fill(0x78, MAGIC.length + 5 + new DataView(content.buffer).getUint32(MAGIC.length + 1, true));
    writeFileSync(path, content);
    const [row] = chat.rows();
    chat.store.putInFlight("session", SAVED_WORK_IN_FLIGHT_KIND, row?.key ?? "", { ...row?.payload, payload: { sha256: new Bun.CryptoHasher("sha256").update(content).digest("hex"), bytes: content.length } });
  };
  it.each([
    { reason: "its saved state is damaged", next: {}, damage: (path: string) => { writeFileSync(path, "damaged"); } },
    { reason: "its saved state is gone", next: {}, damage: (path: string) => { rmSync(path); } },
    { reason: "this release cannot read its saved state", next: {}, damage: refusedState },
    { reason: "the tool that started it is not available to this agent now", next: { noCode: true as const } },
  ])("ends with one report when $reason, and gives its command back to the conversation", async ({ reason, next, damage }) => {
    const chat = conversation();
    const agent = runningAgent();
    const first = chat.build({ tools: [answering("before", "one")], functions: agent.functions });
    void first.run("await tools.before({}); await Promise.all([agent(\"work\"), tools.bash({ command: \"bun server.ts\" })]); return 1");
    await Promise.all([first.held(), agent.started]);
    await first.replace();
    const [saved] = await chat.saved();
    const file = join(chat.dir, chat.files()[0] ?? "");
    damage?.(file, chat);

    const second = chat.build({ tools: [answering("before", "one")], ...next });
    await second.takeUp();
    const report = resultOf(await second.notice());
    expect(report).toStartWith(`Script ${saved?.processId} could not continue after the restart because ${reason}. Its remaining steps did not run. It saved no variables and no store() values.`);
    expect(report).toContain("- before({})");
    // Nobody waits for the child any more, so its call ends and the child reports by itself.
    expect(report).toContain("Subagents that the script started, each of which reports by itself: session child-1.");
    const childCall = saved?.waiting.flatMap(({ state }) => state.kind === "child" ? [state.toolUseId] : [])[0];
    expect(chat.store.read({ aggregateId: "session:session", types: ["tool.result.recorded"] }).map(({ payload }) => [payload.toolUseId, payload.outcome])).toEqual([[childCall, "interrupted"]]);
    const [command] = second.registry.activeBackgroundCommands();
    expect(report).toContain(`Commands still running, each of which reports when it ends: ${command?.id} (bun server.ts).`);
    expect([chat.rows(), chat.files()]).toEqual([[], []]);

    chat.endCommand(0);
    await reached(() => second.notices.length === 2);
    expect(second.notices[1]).toContain("Background command exited with code 0");
    expect(chat.commands).toHaveLength(1);
  });

  it("replaces a file that it read before the restart, and none that it did not read or that changed meanwhile", async () => {
    const chat = conversation();
    const wait = heldTool("wait");
    const functions = new Map([
      ["Bun.file", { tool: readFileDefinition, registrationId: "read_file", recordsWhenTaken: true as const }],
      ["Bun.write", { tool: writeFileDefinition, registrationId: "write_file" }],
    ]);
    const at = (name: string): string => join(chat.dir, name);
    for (const name of ["read", "changed", "unread"]) writeFileSync(at(name), `${name} before`);
    const first = chat.build({ tools: [wait.tool], functions, readLedger: new FileReadLedger() });
    void first.run(`${REJECT}
      const before = await Bun.file("read").text(); await Bun.file("changed").text();
      await outcome(tools.wait({}));
      return JSON.stringify([await outcome(Bun.write("read", before + ", after")), await outcome(Bun.write("changed", "x")), await outcome(Bun.write("unread", "x"))])`);
    await wait.started;
    await first.replace();
    writeFileSync(at("changed"), "changed meanwhile");
    const second = chat.build({ tools: [wait.tool], functions, readLedger: new FileReadLedger() });
    await second.takeUp();
    expect(JSON.parse(resultOf(await second.notice()).split("\n")[0] ?? "")).toEqual(["read before, after".length, expect.stringContaining("rejected: "), expect.stringContaining("rejected: ")]);
    expect(["read", "changed", "unread"].map((name) => readFileSync(at(name), "utf8"))).toEqual(["read before, after", "changed meanwhile", "unread before"]);
  });

  it("goes on with the variables and the store() values that it saw, and saves neither at its end", async () => {
    const chat = conversation();
    const wait = heldTool("wait");
    let kept: ToolStateSnapshot = [];
    const openToolState = async (): Promise<ToolStateBatch> => ({
      values: () => kept,
      reserve: (changes) => {
        const next = new Map(kept);
        for (const [key, value] of changes) if (value === undefined) next.delete(key); else next.set(key, value);
        kept = [...next];
        return { owner: "code", changes };
      },
    });
    const first = chat.build({ tools: [wait.tool], openToolState });
    (await first.run('let total = 41; store("key", "old")', "earlier")).reserveToolState?.();
    void first.run(`${REJECT} total += 1; store("made", "new"); await outcome(tools.wait({})); total += 1; store("key", "later"); return JSON.stringify([total, load("key"), load("made")])`);
    await wait.started;
    await first.replace();
    const second = chat.build({ tools: [wait.tool], openToolState });
    await second.takeUp();
    expect(resultOf(await second.notice())).toStartWith('[43,"later","new"]\n');
    expect(resultOf(await second.notice())).toContain("were not saved, because it ended in the background");
    expect((await second.run('return JSON.stringify([total, load("key"), load("made") ?? null])', "next")).content).toBe('[41,"old",null]');
  });

  it("reports once when it is stopped before it continued", async () => {
    const chat = conversation();
    const wait = heldTool("wait");
    const first = chat.build({ tools: [wait.tool] });
    void first.run("return await tools.wait({})");
    await wait.started;
    await first.replace();
    const second = chat.build({ tools: [wait.tool] });
    await second.adopt();
    second.registry.terminateProcess(second.script()?.id ?? "", "agent");
    expect(await second.notice()).toContain("was stopped after a restart, before it continued.");
    second.lend();
    await second.replace();
    expect(second.notices).toHaveLength(1);
    expect([chat.rows(), chat.files(), wait.calls()]).toEqual([[], [], 1]);
  });
});
