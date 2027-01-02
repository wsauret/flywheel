import { describe, expect, it, spyOn } from "bun:test";
import { join } from "node:path";
import { Log } from "../../../../../src/infra/diagnostics/log.js";
import * as writeFiles from "../../../../../src/infra/platform/files/write-file-under.js";
import { canonicalDirectory } from "../../../../../src/infra/platform/files/directory-authorities.js";
import type { BackgroundCommandRecord } from "../../../../../src/infra/substrate/runtime-facts/runtime-fact-types.js";
import { PersistenceWriteRefused } from "../../../../../src/infra/substrate/store/event-store-types.js";
import { createNestedToolDispatchBatch, type NestedToolFactPublisher } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js";
import { createToolConcurrencyGate } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js";
import { checkedWork, runningWorkFacts } from "../../../../../src/orchestration/agent-runtime/tools/bash/execution/running-work-check.js";
import { NO_CAPABILITY_ACCESS, type RuntimeTool, type ToolContext, type ToolResult } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import type { CodeModeLimits } from "../../../../../src/orchestration/modules/code-mode/limits.js";
import type { CodeModeServiceOptions } from "../../../../../src/orchestration/modules/code-mode/service.js";
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js";
import { codeModeServices, codeToolOver, InProcessInvocationWorker, scriptedWorker, workerLog } from "../../../../helpers/code-mode-worker.js";
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js";
import { dispatchedToolContext } from "../../../../helpers/dispatched-tool-context.js";
import { capabilityAccessHolding } from "../../agent-runtime/tools/_fixtures.js";
import { sharedTool } from "./_code-tool-fixtures.js";

const codeModeService = codeModeServices();
const temporaryDirectory = temporaryDirectories();

interface BackgroundOptions {
  readonly holdMs?: number;
  readonly limits?: Partial<CodeModeLimits>;
  readonly tools?: readonly RuntimeTool[];
  readonly publisher?: Partial<NestedToolFactPublisher>;
  readonly context?: Partial<ToolContext>;
  readonly registry?: false;
  readonly openWorker?: CodeModeServiceOptions["openWorker"];
}

/** The `code` tool over the real guest and session registry, with `read`, which answers at once, and
 *  `slow`, which runs until the test finishes it or its signal aborts. */
function backgroundScripts(options: BackgroundOptions = {}) {
  const turn = new AbortController();
  const notices: { readonly text: string; readonly key: string | undefined }[] = [];
  const records: BackgroundCommandRecord[] = [];
  const live: string[] = [];
  const outputs: string[] = [];
  const slowStarted = Promise.withResolvers<void>();
  const slowDone = Promise.withResolvers<ToolResult>();
  const registry = createBackgroundWorkRegistry({
    kind: "chat",
    enqueueNotification: (text, key) => { notices.push({ text, key }); },
    onCommandRecorded: (record) => { records.push(record); },
    onExecutionOutput: (_toolUseId, output) => { live.push(output); },
    onExecutionOutputRecorded: (_toolUseId, output) => { outputs.push(output); },
  });
  const root = canonicalDirectory(temporaryDirectory("flywheel-code-background-"), "test project root");
  const context = dispatchedToolContext({
    executionCwd: root, userDataRoot: `${root}/.test-account`, ...projectFolders(root), artifactScopeId: "session", sessionId: "session", retrievalSessionId: "session", toolUseId: "outer",
    signal: turn.signal,
    capabilityAccess: capabilityAccessHolding(["background-commands"]),
    ...(options.registry === false ? {} : { backgroundTasks: registry }),
    ...options.context,
  });
  context.createNestedToolDispatchBatch = (batch) => createNestedToolDispatchBatch({
    ...batch, context, gate: createToolConcurrencyGate(10), executionAdmission: () => ({ ok: true }),
    publisher: { input: () => {}, validation: () => {}, output: () => {}, result: () => {}, ...options.publisher },
  });
  const tools = [
    sharedTool("read", async () => ({ outcome: "ok", content: "read" })),
    sharedTool("slow", async (_input, { signal }) => {
      slowStarted.resolve();
      const aborted = Promise.withResolvers<ToolResult>();
      signal?.addEventListener("abort", () => aborted.resolve({ outcome: "interrupted", content: "cut" }), { once: true });
      return await Promise.race([slowDone.promise, aborted.promise]);
    }),
    ...options.tools ?? [],
  ];
  const tool = codeToolOver(new Map(tools.map((each) => [each.name, each])), codeModeService({ limits: { logFlushIntervalMs: 1, ...options.limits }, openWorker: options.openWorker }), undefined, options.holdMs ?? 60_000);
  return {
    turn, registry, notices, records, live, outputs, root,
    slowStarted: slowStarted.promise,
    finishSlow: (content = "slow") => slowDone.resolve({ outcome: "ok", content }),
    run: (source: string, more: Partial<ToolContext> = {}) => tool.execute({ source }, { ...context, ...more }),
    async settled(count = 1): Promise<string> {
      while (notices.length < count || registry.activeTaskCount() > 0) await Bun.sleep(1);
      return notices[count - 1]?.text ?? "";
    },
  };
}

type Scripts = ReturnType<typeof backgroundScripts>;

const PROCESS = /process (code-bg-[0-9a-f]{8})/;
const processIdOf = (result: ToolResult): string => PROCESS.exec(String(result.content))?.[1] ?? "";
/** The result part of one notice, as the model reads it. */
const resultOf = (notice: string): string => /<result>\n([\s\S]*)\n<\/result>/.exec(notice)?.[1] ?? "";

const WAITING = "// one slow call\nconsole.log('waiting'); await tools.read({}); return await tools.slow({})";
const WAITING_TITLE = WAITING.split("\n")[1]!;

describe("background scripts", () => {
  it("leave their call when the hold ends, and report once", async () => {
    using info = spyOn(Log.create({ service: "code-mode" }), "info");
    using timers = spyOn(globalThis, "setTimeout");
    const holdMs = 3_600_000;
    const scripts = backgroundScripts({ holdMs });
    const running = scripts.run(WAITING);
    await scripts.slowStarted;
    // The line was logged before the call of `slow`, so its flush after 1 ms was due before this longer wait, stall or not.
    await Bun.sleep(5);
    // The hold ends now: the test runs the callback of its timer.
    for (const [onTime, delay] of timers.mock.calls) if (delay === holdMs) onTime();
    const receipt = await running;
    const id = processIdOf(receipt);
    expect(receipt.outcome).toBe("ok");
    expect(receipt.details).toMatchObject({ background: true, releaseReason: "runtime_cap" });
    expect(String(receipt.content).replace(/\d+m \d+s/, "5m")).toStartWith([
      `The script reached the foreground limit and continues in the background as process ${id}. It ends as failed after 5m more of running time; a long wait on its calls does not count.`,
      "Its result arrives by itself in a code_script_notification when it ends. Do not poll, sleep, or run it again.",
      "It saves no variables and no store() values.",
      `It keeps this session working until it ends or you stop it with process action stop and process_id ${id}.`,
      "<running_script>", `<process_id>${id}</process_id>`, `<title>${WAITING_TITLE}</title>`,
    ].join("\n"));
    expect(receipt.content).toContain("<latest_output>\nwaiting\n</latest_output>\n</running_script>");
    expect(receipt.content).toEndWith("</running_script>");
    expect(scripts.registry.processRecord(id)).toMatchObject({ kind: "code_script", status: "running", description: WAITING_TITLE });
    expect(scripts.records).toMatchObject([{ toolUseId: "outer", processId: id, state: "running" }]);

    // The turn that launched the script is over, and the script goes on.
    scripts.turn.abort();
    scripts.finishSlow("finished later");
    const notice = await scripts.settled();
    expect(scripts.notices).toHaveLength(1);
    expect(scripts.notices[0]?.key).toBe("code-script:outer");
    expect(notice).toContain("<code_script_notification>");
    expect(resultOf(notice)).toBe("finished later\n\nLogs:\nwaiting");
    expect(scripts.records).toMatchObject([{ state: "running" }, { state: "settled", status: "completed" }]);
    expect(info.mock.calls).toEqual([
      ["script moved to the background", { toolUseId: "outer", processId: id, reason: "runtime_cap", heldMs: expect.any(Number) }],
      ["background script ended", { toolUseId: "outer", processId: id, outcome: "ok", wallMs: expect.any(Number), activeMs: expect.any(Number), calls: 2 }],
    ]);
  });

  it("start there on request, and end in the call for every error that comes before the program starts", async () => {
    const scripts = backgroundScripts();
    const receipt = await scripts.run(`// @options: {"background": true}\n\n${WAITING}`);
    const id = processIdOf(receipt);
    expect(receipt.content).toBe([
      `The script runs in the background as process ${id}.`,
      "Its result arrives by itself in a code_script_notification when it ends. Do not poll, sleep, or run it again.",
      "It saves no variables and no store() values.",
      `It keeps this session working until it ends or you stop it with process action stop and process_id ${id}.`,
    ].join("\n"));
    expect(scripts.registry.processRecord(id)?.description).toBe(WAITING_TITLE);
    scripts.finishSlow();
    await scripts.settled();

    const before = scripts.records.length;
    for (const [source, message] of [
      ['// @options: {"background": 1}\nreturn 1', "@options field `background` must be true or false"],
      ['// @options: {"background": true}\nconst broken = ;', "SyntaxError"],
      ['// @options: {"background": true}\nconst tools = 1; return tools', "tools"],
    ] as const) {
      const refused = await scripts.run(source, { toolUseId: "refused" });
      expect(refused.outcome, source).toBe("error");
      expect(refused.content, source).toContain(message);
    }
    const alone = await backgroundScripts({ registry: false }).run('// @options: {"background": true}\nreturn 1');
    expect(alone).toEqual({ outcome: "error", content: "This agent cannot run a script in the background. Run it without `\"background\": true`.\n\nThe script did not start." });
    const denied = await scripts.run('// @options: {"background": true}\nreturn 1', { capabilityAccess: NO_CAPABILITY_ACCESS });
    expect(denied).toEqual({ outcome: "error", content: "a background script is unavailable: this context holds no capability policy. Run the script without `\"background\": true`.\n\nThe script did not start." });
    expect([scripts.records.length, scripts.notices.length, scripts.registry.activeTaskCount()]).toEqual([before, 1, 0]);
  });

  it("end with the turn only while their call holds them", async () => {
    const scripts = backgroundScripts();
    const held = scripts.run(WAITING);
    await scripts.slowStarted;
    scripts.turn.abort();
    const result = await held;
    expect(result.outcome).toBe("interrupted");
    expect(result.content).toContain("Execution was interrupted by the user.");
    expect([scripts.records, scripts.notices]).toEqual([[], []]);
  });

  it.each([
    { by: "its agent", stop: (scripts: Scripts, id: string) => scripts.registry.terminateProcess(id, "agent"), status: "cancelled", says: undefined, ending: "The script was stopped before it ended." },
    { by: "an interrupt of its agent", stop: (scripts: Scripts) => scripts.registry.pause(), status: "cancelled", says: "This work stopped because your turn was interrupted.", ending: "The script was stopped before it ended." },
    { by: "the close of its session", stop: (scripts: Scripts) => { scripts.registry.stopAdmission(); void scripts.registry.terminateAll(); }, status: "failed", says: undefined, ending: "The script ended because Flywheel closed or restarted its session." },
  ])("are ended by $by, with one notice that names what ran and what still ran", async ({ stop, status, says, ending }) => {
    const scripts = backgroundScripts();
    const id = processIdOf(await scripts.run(`// @options: {"background": true}\n${WAITING}`));
    await scripts.slowStarted;
    stop(scripts, id);
    const notice = await scripts.settled();
    expect(scripts.notices).toHaveLength(1);
    expect(notice).toContain(`<status>${status}</status>`);
    if (says) expect(resultOf(notice)).toStartWith(says);
    expect(resultOf(notice)).toEndWith(`${ending}\n\nLogs:\nwaiting\n\nTool calls that already ran; they are not undone:\n- read({})\nCalls still running when the program ended, whose effects may have completed: slow. Check their effects before you run them again.`);
    expect(scripts.records.at(-1)).toMatchObject({ state: "settled", status });
  });

  it("belong to their call when they end at any step before the move", async () => {
    let moved = false;
    for (let step = 0; !moved; step += 1) {
      const workers = workerLog(() => scriptedWorker());
      const scripts = backgroundScripts({ openWorker: workers.openWorker });
      const launched = scripts.run('// @options: {"background": true}\nunused by the scripted guest');
      while (!workers.opened[0]?.hostMessages.length) await Bun.sleep(0);
      workers.opened[0].dispatchEvent(new MessageEvent("message", { data: { type: "started" } }));
      for (let i = 0; i < step; i++) await Promise.resolve();
      moved = scripts.registry.activeTaskCount() === 1;
      workers.opened[0].dispatchEvent(new MessageEvent("message", { data: { type: "result", outcome: "ok", sections: { value: "the result" }, ending: "returned" } }));
      const { content } = await launched;
      if (moved) expect(await scripts.settled(), `after ${step} steps`).toContain("the result");
      // The end and the move raced, and exactly one of them reported the result.
      expect([String(content).includes("the result"), scripts.notices.length, scripts.records.length], `after ${step} steps`).toEqual(content === "the result" ? [true, 0, 0] : [false, 1, 2]);
    }
  });

  it("belong to their call when an interrupt comes at any step before the move", async () => {
    let moved = false;
    for (let step = 0; !moved; step += 1) {
      const workers = workerLog(() => scriptedWorker());
      const scripts = backgroundScripts({ openWorker: workers.openWorker });
      const launched = scripts.run('// @options: {"background": true}\nunused by the scripted guest');
      while (!workers.opened[0]?.hostMessages.length) await Bun.sleep(0);
      workers.opened[0].dispatchEvent(new MessageEvent("message", { data: { type: "started" } }));
      for (let i = 0; i < step; i++) await Promise.resolve();
      moved = scripts.registry.activeTaskCount() === 1;
      scripts.turn.abort();
      const { outcome } = await launched;
      expect([outcome, scripts.records.length], `after ${step} steps`).toEqual(moved ? ["ok", 1] : ["interrupted", 0]);
      // The interrupt came after the move, so it stopped nothing.
      expect(scripts.registry.activeTaskCount()).toBe(moved ? 1 : 0);
      await scripts.registry.terminateAll();
    }
  });

  it("wait for a Worker inside their call when they start there, past the hold and within their deadline", async () => {
    const reads: string[] = [];
    // The four scripts keep their Workers while they wait.
    const scripts = backgroundScripts({ holdMs: 20, limits: { suspendAfterMs: 60_000 }, tools: [sharedTool("mark", async () => { reads.push("mark"); return { outcome: "ok", content: "" }; })] });
    for (const id of ["a", "b", "c", "d"]) await scripts.run(`// @options: {"background": true}\n${WAITING}`, { toolUseId: id });
    const broken = scripts.run('// @options: {"background": true}\nconst broken = ;', { toolUseId: "broken" });
    expect(await scripts.run('// @options: {"background": true, "timeout_ms": 40}\nawait tools.mark({})', { toolUseId: "late" }))
      .toEqual({ outcome: "error", content: "Execution timed out after 40ms.\n\nThe script did not start." });
    expect(scripts.records).toHaveLength(4);
    scripts.finishSlow();
    expect((await broken).content).toContain("SyntaxError");
    await scripts.settled(4);
    expect([reads, scripts.records.length]).toEqual([[], 8]);

    // The wait for the saved values counts too.
    expect((await scripts.run('// @options: {"timeout_ms": 10}\nawait tools.mark({})', { openToolState: () => new Promise(() => {}) })).content).toStartWith("Execution timed out after 10ms.");
    expect(reads).toEqual([]);
  });

  it("report that they did not start when they are stopped while they wait for a Worker", async () => {
    const reads: string[] = [];
    // The four scripts keep their Workers while they wait.
    const scripts = backgroundScripts({ holdMs: 20, limits: { suspendAfterMs: 60_000 }, tools: [sharedTool("mark", async () => { reads.push("mark"); return { outcome: "ok", content: "" }; })] });
    for (const id of ["a", "b", "c", "d"]) await scripts.run(`// @options: {"background": true}\n${WAITING}`, { toolUseId: id });
    const receipt = await scripts.run("await tools.mark({})", { toolUseId: "waiting" });
    expect(receipt.content).toContain("<worker>It has not started. It waits for a script worker, because other scripts use all of them.</worker>");
    expect(scripts.registry.terminateProcess(processIdOf(receipt), "agent")).toBe("requested");
    while (scripts.notices.length === 0) await Bun.sleep(1);
    expect(scripts.notices[0]?.key).toBe("code-script:waiting");
    expect(resultOf(scripts.notices[0]?.text ?? "")).toEndWith("The script was stopped before it ended.\n\nThe script did not start.");
    expect(scripts.outputs).toEqual(["The script was stopped before it ended.\n\nThe script did not start."]);
    scripts.finishSlow();
    await scripts.settled(5);
    expect(reads).toEqual([]);
  });

  it("give up their Workers while they wait, and are stopped or finished from there", async () => {
    const workers = workerLog(() => new InProcessInvocationWorker());
    const scripts = backgroundScripts({ openWorker: workers.openWorker, limits: { suspendAfterMs: 5 } });
    const ids = ["a", "b", "c", "d", "e"];
    // The fifth starts too, because the others hold no slot.
    const processes = [];
    for (const id of ids) processes.push(processIdOf(await scripts.run(`// @options: {"background": true}\n${WAITING}`, { toolUseId: id })));
    const suspended = (): number => workers.opened.reduce((sum, { guestMessages }) => sum + guestMessages.filter(({ type }) => type === "suspended").length, 0);
    while (suspended() < ids.length) await Bun.sleep(1);
    expect(scripts.registry.terminateProcess(processes[4]!, "agent")).toBe("requested");
    while (scripts.notices.length === 0) await Bun.sleep(1);
    expect(resultOf(scripts.notices[0]?.text ?? "")).toContain("The script was stopped before it ended.\n\nLogs:\nwaiting\n\nTool calls that already ran; they are not undone:\n- read({})\nCalls still running when the program ended, whose effects may have completed: slow.");
    scripts.finishSlow("finished later");
    await scripts.settled(5);
    expect(scripts.notices.slice(1).map(({ text }) => resultOf(text))).toEqual(Array.from({ length: 4 }, () => "finished later\n\nLogs:\nwaiting"));
    expect(workers.opened.some(({ terminated }) => terminated)).toBe(false);
  });

  it("report a fact of a nested call that the store refused", async () => {
    const scripts = backgroundScripts({ publisher: { result: async (call) => { if (call.name === "slow") throw new PersistenceWriteRefused({ kind: "store-fault", code: "SQLITE_FULL", detail: "the disk is full" }); } } });
    await scripts.run(`// @options: {"background": true}\n${WAITING}`);
    scripts.finishSlow();
    const notice = await scripts.settled();
    expect(notice).toContain("<status>failed</status>");
    const refused = "Flywheel could not save this operation: the local store refused the write (SQLITE_FULL: the disk is full).";
    expect(resultOf(notice)).toBe(refused);
    // The registry still records the settled output.
    expect(scripts.outputs).toEqual([refused]);
  });

  it("keep their deadline and their limit of Worker time", async () => {
    const deadline = backgroundScripts();
    await deadline.run(`// @options: {"background": true, "timeout_ms": 40}\n${WAITING}`);
    expect(resultOf(await deadline.settled())).toStartWith("Execution timed out after 40ms.\n");
    // The receipt of a script that held its call names the time that its own deadline leaves.
    const held = backgroundScripts({ holdMs: 25 });
    expect((await held.run(`// @options: {"timeout_ms": 30000}\n${WAITING}`)).content).toMatch(/ Its timeout ends it in (?:[12]\d\.\d|30\.0)s\./);
    await held.registry.terminateAll();
    const limit = backgroundScripts({ limits: { activeMs: 40 } });
    await limit.run(`// @options: {"background": true, "timeout_ms": 60000}\n${WAITING}`);
    expect(resultOf(await limit.settled())).toStartWith("Execution timed out after 40ms of running time. Split the work into shorter scripts.\n");
  });

  it("end at the hold in a loop that has no registry", async () => {
    const scripts = backgroundScripts({ registry: false, holdMs: 30 });
    const result = await scripts.run(WAITING);
    expect(result.outcome).toBe("error");
    expect(result.content).toStartWith("Execution timed out after 30ms.\n");
  });

  it("save their images and their cut output, and name each file", async () => {
    const image: RuntimeTool = sharedTool("shot", async () => ({ outcome: "ok", content: [{ type: "image", mediaType: "image/png", data: "aGk=" }] }));
    const scripts = backgroundScripts({ tools: [image] });
    await scripts.run('// @options: {"background": true, "max_output_tokens": 10}\nawait tools.shot({}); return "x".repeat(4000)');
    const result = resultOf(await scripts.settled());
    const [, saved] = /\[Image saved to (.+\.png)\]/.exec(result) ?? [];
    expect(await Bun.file(saved ?? "").text()).toBe("hi");
    const [, output] = /\[Full output saved to (\S+\.txt)\]/.exec(result) ?? [];
    expect(await Bun.file(join(scripts.root, output ?? "")).text()).toBe("x".repeat(4000));
    expect(result.length).toBeLessThan(1_000);
  });

  it("report their images in order, and an image that was not saved without failing the result", async () => {
    const kinds = ["image/png", "image/x-server-says-anything", "image/jpeg"];
    const shot: RuntimeTool = sharedTool("shot", async () => ({ outcome: "ok", content: kinds.map((mediaType, index) => ({ type: "image" as const, mediaType, data: btoa(`picture ${index}`) })) }));
    const scripts = backgroundScripts({ tools: [shot] });
    const source = '// @options: {"background": true}\nawait tools.shot({}); return "done"';
    await scripts.run(source);
    const saved = await scripts.settled();
    const lines = resultOf(saved).split("\n").filter((line) => /image/i.test(line));
    expect(lines).toEqual([expect.stringMatching(/^\[Image saved to .*\.png\]$/), "[An image could not be saved to disk]", expect.stringMatching(/^\[Image saved to .*\.jpeg\]$/)]);
    const texts = await Promise.all(lines.filter((_, index) => index !== 1).map((line) => Bun.file(line.slice("[Image saved to ".length, -1)).text()));
    expect(texts).toEqual(["picture 0", "picture 2"]);
    expect(saved).toContain("<status>completed</status>");

    using write = spyOn(writeFiles, "writeFileUnder").mockReturnValue(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }));
    await scripts.run(source, { toolUseId: "full" });
    const refused = await scripts.settled(2);
    expect(write).toHaveBeenCalledTimes(2);
    expect(resultOf(refused)).toContain(Array.from({ length: 3 }, () => "[An image could not be saved to disk]").join("\n"));
    expect(refused).toContain("<status>completed</status>");
  });

  it("have one title everywhere, cut only after the whole source is redacted", async () => {
    const scripts = backgroundScripts({ holdMs: 25 });
    const key = `-----BEGIN ${"PRIVATE KEY"}-----${"MIIE".repeat(4)}\n${"body".repeat(4)}\n-----END ${"PRIVATE KEY"}-----`;
    const receipt = await scripts.run(`\n  const key = \`${key}\`, /* \u202ea\u0007 */ rows = "${"r".repeat(200)}";\nawait tools.slow({})`);
    const title = `const key = \`[redacted secret]\`, /* a */ rows = "${"r".repeat(30)}…`;
    expect(title.length).toBe(80);
    expect(receipt.details).toMatchObject({ targetName: title });
    expect(receipt.content).toContain(`<title>${title}</title>`);
    expect(scripts.registry.processRecord(processIdOf(receipt))?.description).toBe(title);
    scripts.finishSlow();
    expect(await scripts.settled()).toContain(title);
    expect(scripts.records.map(({ description }) => description)).toEqual([title, title]);
  });

  it("show the latest line they logged, also one that the kept logs have no room for", async () => {
    const latestOf = async (log: string): Promise<string> => {
      const scripts = backgroundScripts({ limits: { maxLogBytes: 8 } });
      await scripts.run(`// @options: {"background": true}\nconsole.log("kept"); ${log}; await tools.slow({})`);
      await scripts.slowStarted;
      await Bun.sleep(5);
      const facts = await runningWorkFacts(checkedWork(scripts.registry));
      scripts.finishSlow();
      await scripts.settled();
      return /<latest_output>\n([\s\S]*)\n<\/latest_output>/.exec(facts)?.[1] ?? "";
    };
    expect(await latestOf("0")).toBe("kept");
    expect(await latestOf('for (let i = 0; i < 5000; i++) console.log("row", i)')).toBe("row 4999");
    expect(await latestOf('console.log("x".repeat(100_000) + "end")')).toBe(`...${"x".repeat(994)}end`);
    // The start of the key is in another line, which was not kept either.
    expect(await latestOf(`console.log("long enough"); console.log("-----BEGIN ${"PRIVATE KEY"}-----"); console.log("private-body")`)).not.toContain("private-body");
  });

  it("keep output for the agent's check of long work without streaming it to the transcript", async () => {
    const scripts = backgroundScripts();
    const id = processIdOf(await scripts.run('// @options: {"background": true}\nconst rows = 3;\nconsole.log("first"); console.log("latest"); await tools.slow({}); console.log("after the turn")'));
    await scripts.slowStarted;
    await Bun.sleep(5);
    const work = checkedWork(scripts.registry);
    expect(work).toMatchObject([{ kind: "script", meta: { id, description: "const rows = 3;" } }]);
    expect(await runningWorkFacts(work)).toMatch(/<last_output>\d+m?s ago<\/last_output>\n<latest_output>\nlatest\n<\/latest_output>/);
    expect(scripts.registry.terminate("outer")).toBe(false);
    scripts.turn.abort();
    scripts.finishSlow();
    expect(await scripts.settled()).toContain("after the turn");
    expect(scripts.live).toEqual([]);
    expect(checkedWork(scripts.registry)).toEqual([]);
  });
});
