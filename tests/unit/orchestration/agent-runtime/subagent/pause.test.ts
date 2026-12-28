import { describe, expect, it } from "bun:test";
import { createSubagentDispatch } from "../../../../../src/orchestration/modules/subagents/execution/tool.js";
import type { LiveChildControl } from "../../../../../src/orchestration/session/control/live-session-control.js";
import type { SessionFact, SessionFactWriter } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js";
import type { RuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-types.js";
import type { AgentOptions, AgentRunResult, AgentRunTerminal } from "../../../../../src/orchestration/agent-runtime/types.js";
import { createRuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-factory.js";
import { HandoffCorrectionExhausted } from "../../../../../src/orchestration/agent-runtime/handoff-failures.js";
import { createOutputSession } from "../../../../../src/orchestration/session-store/output-session.js";
import type { BackgroundExecutionOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js";
import type { BackgroundWorkResult } from "../../../../../src/orchestration/session/control/background-work/background-work-types.js";
import type { CommandHandoverAuthority } from "../../../../../src/orchestration/agent-runtime/background-execution/command-handover.js";
import { asAsyncEventReadSurface, asAsyncEventWriter, PersistenceWriteRefused, type AsyncEventStateReadSurface } from "../../../../../src/infra/substrate/store/event-store-types.js";
import { resolveEventStoreDbFile } from "../../../../../src/infra/platform/files/paths.js";
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js";
import { allCommandHandoversAsync, COMMAND_HANDOVER_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/command-handover.js";
import { registerCapacityWaits } from "../../../../../src/orchestration/session/control/capacity-wait.js";
import { noAccountRequests } from "../../../../helpers/account-requests.js";
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js";
import { fakeContainer, handedOverRow, handoverAuthority } from "../_command-handover-fixtures.js";
import { makeMockOps } from "../tools/bash/_bash-fixtures.js";
import { createNotificationCapture, makeContext, makeDeps, TEST_RATIONALE } from "./_fixtures.js";
import { discardingSessionFactWriter } from "../../../../helpers/event-writer-doubles.js";
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js";

const temporary = temporaryDirectories();

/** A dispatch whose runner holds until it is aborted, the way a held
 *  provider request does, or until `finish`, with every seam the pause
 *  touches recorded. With `holdOnAbort`, an abort does not end the runner, so
 *  that `finish` decides what its loop returns. `pauseSaved` holds the save of
 *  the child's pause, and `rolesRead` the role read of its startup, before its
 *  runner exists. `sessionEventStore` is the child's event store. With `commandHandover`, its
 *  parent lends the child the executor's handover, and the child's run is
 *  `child-run`, its session `child`, and its conversation
 *  `child-conversation`. */
function heldDispatch({ commandHandover, holdOnAbort = false, pauseSaved, rolesRead, sessionEventStore }: { commandHandover?: CommandHandoverAuthority; holdOnAbort?: boolean; pauseSaved?: Promise<void>; rolesRead?: Promise<void>; sessionEventStore?: AsyncEventStateReadSurface } = {}) {
  const done = Promise.withResolvers<AgentRunResult>();
  const aborted = (): void => { if (!holdOnAbort) done.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "aborted" } }); };
  const background = Promise.withResolvers<BackgroundExecutionOwner>();
  const runningAtRequest: string[][] = [];
  const facts: SessionFact[] = [];
  const events: RuntimeEvent[] = [];
  const deactivated: string[] = [];
  // The windows in which the child's saves pass other sessions' saves, and
  // whether one was open at each save of the run's pause.
  const windows: { open: boolean }[] = [];
  const pausesSavedFirst: boolean[] = [];
  let control: LiveChildControl | undefined;
  let runnerOptions: AgentOptions | undefined;
  const notification = createNotificationCapture();
  const track = notification.backgroundTasks.track;
  notification.backgroundTasks.track = (work) => track({ ...work, ...(work.stall ? { stall: { ...work.stall, timeoutMs: 10 } } : {}) });
  const sessionEventWriter: SessionFactWriter = discardingSessionFactWriter({
    openInterruptWindow: (saved) => {
      const window = { open: true };
      windows.push(window);
      const end = (): void => { window.open = false; };
      void saved.then(end, end);
    },
    record: async (fact) => {
      if (fact.type === "subagent.paused") { pausesSavedFirst.push(windows.some(({ open }) => open)); await pauseSaved; }
      facts.push(fact);
      return null;
    },
    recordBatch: async () => null,
    recordGuarded: async () => null,
    transaction: async (fn) => { fn(); },
    dispose: () => {},
  });
  const output = createOutputSession({ updateEntry: () => {}, executionCwd: "/workspace" });
  output.applyProjectionEvent({ type: "tool-use", toolUseId: "dispatch-call", name: "subagent", input: { persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, timestamp: 1 });
  const deps = makeDeps({
    backgroundTasks: notification.backgroundTasks,
    sessionEventWriter,
    ...(sessionEventStore ? { sessionEventStore } : {}),
    onRenderEvent: (event) => { events.push(event); output.dispatchRuntimeEvent(event); },
    ...(commandHandover ? { inheritableRuntimeSurfaces: { accountRequests: noAccountRequests, commandHandover } } : {}),
    createRunner: (options) => {
      runnerOptions = options;
      runningAtRequest.push(options.runtimeSurfaces?.background?.tasks.activeBackgroundCommands().map((command) => command.id) ?? []);
      if (options.runtimeSurfaces?.background) background.resolve(options.runtimeSurfaces.background);
      return { send() { options.lifecycle.signal?.addEventListener("abort", aborted, { once: true }); }, abort: aborted, done: done.promise };
    },
  });
  const ids = ["child-run", "child", "child-conversation"];
  const { publish } = deps.subagentSessions;
  deps.subagentSessions = {
    ...deps.subagentSessions,
    ...(rolesRead ? { publish: async (publication) => {
      const published = await publish(publication);
      return { ...published, resolveRoles: async (capture) => { await rolesRead; return published.resolveRoles(capture); } };
    } } : {}),
    ...(commandHandover ? { allocateId: () => ids.shift() ?? crypto.randomUUID() } : {}),
    registerLiveControl: (run) => { control = run; return () => { control = undefined; }; },
    deactivate: async (childSessionId) => { deactivated.push(childSessionId); },
  };
  const tool = createSubagentDispatch(deps);
  return {
    tool,
    facts,
    events,
    deactivated,
    windows,
    pausesSavedFirst,
    notification,
    output,
    runningAtRequest,
    background: background.promise,
    started: () => runnerOptions !== undefined,
    control: () => { if (!control) throw new Error("no live session control"); return control; },
    runner: () => { if (!runnerOptions) throw new Error("no runner"); return runnerOptions; },
    finish: (terminal: AgentRunTerminal) => { done.resolve({ servedRequests: 1, durationMs: 1, terminal }); },
    /** The runner rejects, as a loop that throws does. */
    fail: (error: Error) => { done.reject(error); },
  };
}

/** Holds the child's owner close, the last step of its loop's teardown, so
 *  that a cut lands after the loop returned and before the run settles. */
async function holdSettlement(run: ReturnType<typeof heldDispatch>) {
  const background = await run.background;
  const close = background.close;
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  background.close = async () => { closing.resolve(); await release.promise; await close(); };
  return { closing: closing.promise, release: () => { release.resolve(); } };
}

/** Holds the settlement of the child's capacity wait, which retires the
 *  wait's row after the loop returned and before the run settles, so that a
 *  cut lands then. Give `sessionEventStore` to the dispatch, then `hold` the
 *  child's session. */
function holdCapacitySettlement() {
  const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(temporary("child-capacity-"))));
  const surface = asAsyncEventReadSurface(store);
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ledger = registerCapacityWaits(surface, {
    reader: { ...surface, sessionsWithInFlight: async (kind) => { closing.resolve(); await release.promise; return surface.sessionsWithInFlight(kind); } },
    writer: asAsyncEventWriter(store),
  });
  return {
    sessionEventStore: surface,
    hold: (sessionId: string) => { ledger.hold(sessionId); },
    closing: closing.promise,
    release: () => { release.resolve(); },
    dispose: () => { ledger.dispose(); store.close(); },
  };
}

/** The run recorded a completion with `status` and no pause, and its child
 *  stays active with no paused card. */
function expectCompletedAs(run: ReturnType<typeof heldDispatch>, status: string): void {
  expect(run.facts.find((fact) => fact.type === "subagent.completed")?.payload).toMatchObject({ status });
  expect(run.facts.some((fact) => fact.type === "subagent.paused")).toBe(false);
  expect(run.deactivated).toEqual([]);
  expect(run.events.some((event) => event.type === "agent.subagent.paused")).toBe(false);
}

const refusedWrite: AgentRunTerminal = { kind: "local_persistence_error", error: new PersistenceWriteRefused({ kind: "too-large", encodedBytes: 10, limitBytes: 1 }) };

describe("subagent pause", () => {
  it("pauses when the supplied parent lifecycle signal aborts", async () => {
    const run = heldDispatch();
    const controller = new AbortController();
    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ signal: controller.signal }));
    const settled = run.control().settled;
    controller.abort();
    await settled;
    expect(run.facts.find((fact) => fact.type === "subagent.paused")?.payload).toMatchObject({ pausedBy: "runtime" });
    expect(run.facts.some((fact) => fact.type === "subagent.completed")).toBe(false);
    // An interrupted child is not active work: a notice that names the
    // runtime wakes a parent that waits, and no result reaches it.
    expect(run.notification.read()).toContain("The runtime interrupted this child.");
    run.output.dispose();
  });
  it("cuts the run, records who paused it ahead of other sessions' saves instead of a completion, takes the child inactive, and keeps it the parent's work without a notice", async () => {
    const run = heldDispatch();
    const launched: { session_id: string } = JSON.parse((await run.tool.execute(
      { persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" },
      makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }),
    )).content);
    expect(run.notification.backgroundTasks.activeSubagentCount()).toBe(1);

    await run.control().child.interrupt("person");

    expect(run.facts.map((fact) => fact.type)).toContain("subagent.paused");
    expect(run.facts.find((fact) => fact.type === "subagent.paused")?.payload).toMatchObject({ pausedBy: "person" });
    expect(run.pausesSavedFirst).toEqual([true]);
    expect(run.windows).toEqual([{ open: false }]);
    expect(run.facts.some((fact) => fact.type === "subagent.completed")).toBe(false);
    expect(run.deactivated).toEqual([launched.session_id]);
    // The parent's card learns of the pause; no result reaches the parent.
    expect(run.events.some((event) => event.type === "agent.subagent.paused" && event.data.paused_by === "person")).toBe(true);
    expect(run.events.some((event) => event.type === "tool.result.available")).toBe(false);
    expect(run.output.getBlocks().find((block) => block.kind === "agentGroup")).toMatchObject({ status: "paused", pausedBy: "person" });
    // A person's interrupt does not change what the parent waits on: the
    // child stays its active work, and no notice reaches it.
    expect(run.notification.backgroundTasks.activeSubagentCount()).toBe(1);
    expect(run.notification.backgroundTasks.awaitedTaskCount()).toBe(1);
    expect(run.notification.read()).toBe("");
    run.output.dispose();
  });

  it.each(["person", "agent"] as const)("the card names the %s who interrupted at the cut, while the pause still saves", async (by) => {
    const saved = Promise.withResolvers<void>();
    const run = heldDispatch({ pauseSaved: saved.promise });
    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }));
    const { child } = run.control();
    expect(child.interruptedBy).toBeUndefined();
    let answered = false;
    const interrupted = child.interrupt(by).then((answer) => { answered = true; return answer; });
    expect(run.output.getBlocks().find((block) => block.kind === "agentGroup")).toMatchObject({ status: "paused", pausedBy: by });
    expect(child.interruptedBy).toBe(by);
    await Bun.sleep(1);
    expect(run.facts.some((fact) => fact.type === "subagent.paused")).toBe(false);
    expect(answered).toBe(false);

    saved.resolve();
    expect(await interrupted).toBe(true);
    expect(run.facts.some((fact) => fact.type === "subagent.paused")).toBe(true);
    expect(run.events.filter((event) => event.type === "agent.subagent.paused")).toHaveLength(1);
    run.output.dispose();
  });

  it("a pause with its parent whose save fails also ends the time in which the child's saves go first", async () => {
    const saved = Promise.withResolvers<void>();
    const run = heldDispatch({ pauseSaved: saved.promise });
    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }));
    const { child, settled } = run.control();
    void child.interrupt("with-parent");
    expect(run.windows).toEqual([{ open: true }]);
    saved.reject(new Error("the store refused the pause"));
    await settled;
    expect(run.facts.some((fact) => fact.type === "subagent.paused")).toBe(false);
    expect(run.windows).toEqual([{ open: false }]);
    run.output.dispose();
  });

  it("a cut while the child still starts keeps its runner from starting", async () => {
    const read = Promise.withResolvers<void>();
    const run = heldDispatch({ rolesRead: read.promise });
    const launched = run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" })).catch((error: unknown) => error);
    await Bun.sleep(1);
    const interrupted = run.control().child.interrupt("person");
    read.resolve();
    await launched;
    expect(run.started()).toBe(false);
    expect(await interrupted).toBe(true);
    expect(run.output.getBlocks().find((block) => block.kind === "agentGroup")).toMatchObject({ status: "paused", pausedBy: "person" });
    expect(run.facts.find((fact) => fact.type === "subagent.paused")?.payload).toMatchObject({ pausedBy: "person" });
    run.output.dispose();
  });

  it("a refused interrupt of a person or the parent answers while the handoff still settles, and the exit's waits for it", async () => {
    const run = heldDispatch();
    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }));
    const settlement = await holdSettlement(run);
    run.runner().runtimeSurfaces?.handoff?.onContent({ summary: "the result" });
    run.finish({ kind: "completed" });
    await settlement.closing;
    const { child } = run.control();
    const answers: string[] = [];
    const asked = (["exit", "person", "agent"] as const).map((by) => child.interrupt(by).then((answer) => { answers.push(`${by}:${answer}`); }));
    await Bun.sleep(1);
    expect(answers).toEqual(["person:false", "agent:false"]);

    settlement.release();
    await Promise.all(asked);
    expect(answers).toEqual(["person:false", "agent:false", "exit:false"]);
    expectCompletedAs(run, "completed");
    run.output.dispose();
  });

  it("the runtime's pause at a planned shutdown is the same operation with its own name, and its save passes no other session's", async () => {
    const run = heldDispatch();
    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }));
    await run.control().child.interrupt("runtime");
    expect(run.facts.find((fact) => fact.type === "subagent.paused")?.payload).toMatchObject({ pausedBy: "runtime" });
    expect(run.windows).toEqual([]);
    expect(run.output.getBlocks().find((block) => block.kind === "agentGroup")).toMatchObject({ status: "paused", pausedBy: "runtime" });
    run.output.dispose();
  });

  it("the watchdog does not cut a child whose registry still awaits background work", async () => {
    const run = heldDispatch();
    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext());
    const background = await run.background;
    const work = Promise.withResolvers<BackgroundWorkResult>();
    background.tasks.track({ done: work.promise, meta: { id: "awaited", type: "subagent", description: "awaited work" } });
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(run.notification.backgroundTasks.activeSubagentCount()).toBe(1);
      expect(run.facts.some((fact) => fact.type === "subagent.paused" || fact.type === "subagent.completed")).toBe(false);
    } finally {
      work.resolve({ status: "completed", content: "done" });
      await run.control().child.interrupt("person");
      run.output.dispose();
    }
  });

  it("an owner-close AbortError remains failed rather than paused", async () => {
    const run = heldDispatch();
    const controller = new AbortController();
    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ signal: controller.signal }));
    const background = await run.background;
    const close = background.close;
    background.close = async () => { await close(); throw new DOMException("close failed", "AbortError"); };
    const settled = run.control().settled;
    controller.abort();
    await settled;
    expect(run.facts.some((fact) => fact.type === "subagent.paused")).toBe(false);
    expect(run.facts.find((fact) => fact.type === "subagent.completed")?.payload).toMatchObject({ status: "failed" });
    expect(await run.notification.next).toContain("<status>failed</status>");
    run.output.dispose();
  });

  it("a planned replacement hands over the child's running command without showing a pause to the parent", async () => {
    const dir = temporary("child-command-handover-");
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(dir)));
    const events: string[] = [];
    const container = fakeContainer(events, "handed_over");
    const run = heldDispatch({ commandHandover: handoverAuthority({ reader: store, writer: asAsyncEventWriter(store), handsOver: true }) });
    try {
      await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }));
      const background = await run.background;
      await background.shell.run({
        command: "bun run dev",
        context: { executionCwd: dir, userDataRoot: `${dir}/.test-account`, ...projectFolders(dir), scratchDir: dir, toolUseId: "toolu_child", artifactScopeId: "child", retrievalSessionId: "child", sessionId: "child" },
        spawnOwned: async () => container.owned,
        env: {}, operations: makeMockOps(), platform: "linux", tempDir: dir,
        executionOutputThrottleMs: 5, foreground: false, rawOutput: false,
      });

      await run.control().child.interrupt("exit");

      expect(events).toEqual([expect.stringMatching(/^handOver /)]);
      expect((await allCommandHandoversAsync(asAsyncEventReadSurface(store))).map((stored) => ({ sessionId: stored.row.sessionId, conversationId: stored.row.conversationId, toolUseId: stored.row.toolUseId })))
        .toEqual([{ sessionId: "child", conversationId: "child-conversation", toolUseId: "toolu_child" }]);
      expect(run.facts.find((fact) => fact.type === "subagent.paused")?.payload).toMatchObject({ pausedBy: "runtime" });
      expect(run.notification.backgroundTasks.awaitedTaskCount()).toBe(0);
      expect(run.notification.read()).toBe("");
      expect(run.events.some((event) => event.type === "agent.subagent.paused")).toBe(false);
      expect(run.output.getBlocks().find((block) => block.kind === "agentGroup")).not.toMatchObject({ status: "paused" });
    } finally {
      run.output.dispose();
      store.close();
    }
  });

  it("a child whose run's conversation holds a handed-over command adopts it before its first request", async () => {
    const dir = temporary("child-command-handover-");
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(dir)));
    const container = fakeContainer([]);
    const row = handedOverRow(dir, { sessionId: "child", conversationId: "child-conversation" });
    store.putInFlight("child", COMMAND_HANDOVER_IN_FLIGHT_KIND, row.processId, row);
    const run = heldDispatch({ commandHandover: handoverAuthority({ reader: store, writer: asAsyncEventWriter(store), adopt: () => ({ kind: "adopted", owned: container.owned }) }) });

    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }));
    await run.background;

    expect(run.runningAtRequest).toEqual([[row.processId]]);
    expect(store.readInFlight("child", COMMAND_HANDOVER_IN_FLIGHT_KIND)).toEqual([]);
    await run.control().child.interrupt("runtime");
    run.output.dispose();
    store.close();
  });

  it("keeps a handoff when replacement interrupts settlement", async () => {
    const run = heldDispatch();
    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }));
    const settlement = await holdSettlement(run);
    run.runner().runtimeSurfaces?.handoff?.onContent({ summary: "the result" });
    run.finish({ kind: "completed" });
    await settlement.closing;
    const interrupted = run.control().child.interrupt("exit");
    settlement.release();
    const answer = await interrupted;
    expectCompletedAs(run, "completed");
    expect(answer).toBe(false);
    run.output.dispose();
  });

  it("a child that handed off completes when an interrupt arrives before its loop returns", async () => {
    const run = heldDispatch();
    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }));
    run.runner().runtimeSurfaces?.handoff?.onContent({ summary: "the result" });
    // The runner returns aborted if the interrupt cuts it, and completed if not.
    const { child, settled } = run.control();
    expect(await child.interrupt("person")).toBe(false);
    run.finish({ kind: "completed" });
    await settled;
    expectCompletedAs(run, "completed");
    run.output.dispose();
  });

  it.each([
    ["a text result before its owner closes", { kind: "completed" }, "completed", "owner"],
    ["a model failure before its capacity wait settles", { kind: "api_error", message: "provider broke", recovery: { kind: "none" } }, "failed", "capacity"],
  ] as const)("a child whose loop returned %s settles from it when an interrupt arrives", async (_name, terminal, status, held) => {
    const capacity = held === "capacity" ? holdCapacitySettlement() : undefined;
    try {
      const run = heldDispatch(capacity ? { sessionEventStore: capacity.sessionEventStore } : {});
      await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }));
      capacity?.hold(run.control().sessionId);
      const settlement = capacity ?? await holdSettlement(run);
      run.runner().onEvent(createRuntimeEvent("model.assistant_message.recorded", { type: "model.assistant_message.recorded", message: { content: [{ type: "text", text: "the answer" }] } }));
      run.finish(terminal);
      await settlement.closing;
      const { child, settled } = run.control();
      expect(await child.interrupt("person")).toBe(false);
      settlement.release();
      await settled;
      expectCompletedAs(run, status);
      run.output.dispose();
    } finally {
      capacity?.dispose();
    }
  });

  it.each([
    ["write was refused", refusedWrite],
    ["loop then failed", { kind: "api_error", message: "the store broke", recovery: { kind: "none" } }],
  ] as const)("a handoff whose %s fails rather than completes", async (_name, terminal) => {
    const run = heldDispatch();
    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }));
    const settled = run.control().settled;
    run.runner().runtimeSurfaces?.handoff?.onContent({ summary: "the result" });
    run.finish(terminal);
    await settled;
    expectCompletedAs(run, "failed");
    run.output.dispose();
  });

  // A child whose handoff the tool refused until its correction ran out
  // finished its work, so it completes with its last refused handoff, and an
  // interrupt while its result settles cannot turn that into a pause.
  it("delivers the last refused handoff despite an interrupt during settlement", async () => {
    const run = heldDispatch();
    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }));
    const settlement = await holdSettlement(run);
    const settled = run.control().settled;
    const handoff = run.runner().runtimeSurfaces?.handoff;
    handoff?.onRejected?.({ payload: { summary: "First try." }, issues: [{ path: "summary", message: "too short" }] });
    handoff?.onRejected?.({ payload: { summary: "The finished work.", files: "a.ts" }, issues: [{ path: "files", message: "Expected array, got \"a.ts\"" }] });
    run.fail(new HandoffCorrectionExhausted({ message: "handoff failed 3 consecutive attempts" }));
    await settlement.closing;
    const interrupted = run.control().child.interrupt("person");
    settlement.release();
    expect(await interrupted).toBe(false);
    await settled;
    expectCompletedAs(run, "completed");
    const content = await run.notification.next;
    expect(content).toContain("This handoff did not pass its contract after the subagent's last correction");
    expect(content).toContain("- files: Expected array");
    expect(content).toContain("The finished work.");
    expect(content).not.toContain("First try.");
    run.output.dispose();
  });

  it("an interrupted run whose write was refused fails rather than pauses", async () => {
    const run = heldDispatch({ holdOnAbort: true });
    await run.tool.execute({ persona: "explorer", rationale: TEST_RATIONALE, prompt: "investigate" }, makeContext({ conversationId: "parent-conversation", toolUseId: "dispatch-call" }));
    const interrupted = run.control().child.interrupt("person");
    run.finish(refusedWrite);
    const answer = await interrupted;
    expect(run.facts.find((fact) => fact.type === "subagent.completed")?.payload).toMatchObject({ status: "failed" });
    expect(run.facts.some((fact) => fact.type === "subagent.paused")).toBe(false);
    expect(run.deactivated).toEqual([]);
    expect(answer).toBe(true);
    run.output.dispose();
  });
});
