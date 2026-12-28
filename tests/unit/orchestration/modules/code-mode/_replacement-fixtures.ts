import { afterEach, beforeAll } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Schema } from "effect";
import { resolveEventStoreDbFile, resolveSavedWorkFile } from "../../../../../src/infra/platform/files/paths.js";
import { asAsyncEventReadSurface, asAsyncEventWriter, type AsyncEventWriter } from "../../../../../src/infra/substrate/store/event-store-types.js";
import { createSqliteEventStore } from "../../../../../src/infra/substrate/store/sqlite-event-store.js";
import { createRuntimeEvent } from "../../../../../src/infra/substrate/runtime-facts/runtime-event-factory.js";
import { mapRuntimeEventToSessionRuntimeFacts } from "../../../../../src/infra/substrate/runtime-facts/runtime-fact-mapper.js";
import type { OwnedProcess } from "../../../../../src/infra/supervision/launch/owned-subprocess.js";
import { createBackgroundExecutionOwner } from "../../../../../src/orchestration/agent-runtime/background-execution/background-execution-owner.js";
import { createBashDefinition } from "../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { loadBashParser } from "../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-parser.js";
import { createNestedToolDispatchBatch } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/nested-tool-dispatch.js";
import { createToolConcurrencyGate } from "../../../../../src/orchestration/agent-runtime/tools/dispatch/tool-concurrency-gate.js";
import type { FileReadLedger } from "../../../../../src/orchestration/agent-runtime/tools/files/file-read-ledger.js";
import type { DispatchedToolContext, RuntimeTool, ScriptFunction, ToolContext, ToolDispatchContext, ToolResult } from "../../../../../src/orchestration/agent-runtime/tools/types.js";
import { FileEvidenceSchema, readScriptSnapshot } from "../../../../../src/orchestration/modules/code-mode/invocation/script-snapshot.js";
import type { StopClock } from "../../../../../src/orchestration/modules/code-mode/invocation/stop-deadline.js";
import type { CodeModeServiceOptions } from "../../../../../src/orchestration/modules/code-mode/service.js";
import { COMMAND_HANDOVER_IN_FLIGHT_KIND, type CommandCompletion } from "../../../../../src/orchestration/session/command-handover.js";
import { heldBackgroundNotificationPut } from "../../../../../src/orchestration/session/conversation/queued-background-notifications.js";
import { readBackgroundCommands } from "../../../../../src/orchestration/session/runtime-facts/background-index-projection.js";
import { createSessionFactWriter, prepareSessionFactAppend } from "../../../../../src/orchestration/session/persistence/session-fact-writer.js";
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js";
import { createForegroundBashHoldController } from "../../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js";
import { SAVED_WORK_IN_FLIGHT_KIND } from "../../../../../src/orchestration/session/control/saved-work.js";
import { codeModeRuntimeOver, codeModeServices, InProcessInvocationWorker, workerLog } from "../../../../helpers/code-mode-worker.js";
import { temporaryDirectories, projectFolders } from "../../../../helpers/directories.js";
import { dispatchedToolContext } from "../../../../helpers/dispatched-tool-context.js";
import { fakeContainer, handoverAuthority } from "../../agent-runtime/_command-handover-fixtures.js";
import { capabilityAccessHolding } from "../../agent-runtime/tools/_fixtures.js";
import { makeMockOps } from "../../agent-runtime/tools/bash/_bash-fixtures.js";
import { sharedTool } from "./_code-tool-fixtures.js";
import { projectStateDir } from "../../../../../src/infra/platform/files/project-state-directory.js";

const STOP_GRACE_MS = 2_000;
export const OWNER = { sessionId: "session", conversationId: "conversation" };

type StopWait = "state" | "calls" | "join";

/** The time of a planned stop, which passes by what happened and not by the load of the machine. */
function stopTime(runsOut: readonly StopWait[]) {
  const workers = workerLog(() => new InProcessInvocationWorker());
  const starts = (worker: InProcessInvocationWorker): number => worker.hostMessages.filter(({ type }) => type === "start").length;
  const stops = (worker: InProcessInvocationWorker): number => worker.guestMessages.filter(({ type }) => type === "suspended" || type === "result").length;
  const computes = (): boolean => workers.opened.some((worker) => !worker.terminated && starts(worker) > stops(worker));
  let saving = false;
  let ready: Promise<void> | undefined;
  return {
    openWorker: workers.openWorker,
    /** From here on open calls may use up their time, once `settled` settles. */
    begins(settled: Promise<void> | undefined): void { ready = settled; },
    /** Every script gave its state, and its open calls had their time. */
    saves(): void { saving = true; },
    clock: {
      now: () => 0,
      after(ms: number, run: () => void) {
        let canceled = false;
        void (async () => {
          // The deadline of the whole stop is no wait of a script.
          if (ms === STOP_GRACE_MS || !(saving ? runsOut.includes("join") : runsOut.includes("state") || runsOut.includes("calls"))) return;
          if (!saving && !runsOut.includes("state")) await reached(() => canceled || !computes());
          await ready;
          await Bun.sleep(5);
          if (!canceled) run();
        })();
        return () => { canceled = true; };
      },
    } satisfies StopClock,
  };
}

export interface BuildOptions {
  /** The tools of the agent on this build, beside bash. */
  readonly tools?: readonly RuntimeTool[];
  readonly functions?: ReadonlyMap<string, ScriptFunction>;
  /** The agent has no `code` tool on this build. */
  readonly noCode?: true;
  readonly cwd?: string;
  readonly readLedger?: FileReadLedger;
  readonly openToolState?: ToolContext["openToolState"];
  /** Settles once the message that holds the script is stored, which it is by default. */
  readonly committed?: Promise<void>;
  readonly service?: CodeModeServiceOptions;
  /** The waits of a planned stop that use up their time, because what they wait for never comes: the state of a script, its
   *  open calls, and the join of the calls that the stop cut. By default only the open calls do. */
  readonly runsOut?: readonly StopWait[];
  /** Holds the record of a nested call back. */
  readonly holdRecord?: (tool: string) => Promise<void> | undefined;
  /** Replaces a part of the store's writer for this build. */
  readonly writer?: (own: AsyncEventWriter) => Partial<AsyncEventWriter>;
}

/** Resolves once `accept` holds, which the test's own timeout bounds. */
export async function reached(accept: () => boolean): Promise<void> {
  while (!accept()) await Bun.sleep(1);
}

/** A tool that runs until the test answers it or its call is cut. */
export function heldTool(name: string) {
  const started = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<ToolResult>();
  let calls = 0;
  const tool = sharedTool(name, async (_input, { signal }) => {
    calls += 1;
    started.resolve();
    const cut = Promise.withResolvers<ToolResult>();
    signal?.addEventListener("abort", () => cut.resolve({ outcome: "interrupted", content: "cut" }), { once: true });
    return await Promise.race([answer.promise, cut.promise]);
  });
  return { tool, started: started.promise, calls: () => calls, finish: (content: string) => { answer.resolve({ outcome: "ok", content }); } };
}

/** The agent() of a build whose child runs until its script ends. */
export function runningAgent() {
  const started = Promise.withResolvers<void>();
  const tool: RuntimeTool = { ...sharedTool("subagent", async (_input, { script, signal }) => {
    script?.outlives(["child"], "child-1");
    started.resolve();
    await new Promise<void>((resolve) => { signal?.addEventListener("abort", () => resolve(), { once: true }); });
    return { outcome: "interrupted", content: "cut" };
  }), inputSchema: { type: "object" } };
  return { functions: new Map([["agent", { tool, registrationId: "subagent.script" }]]), started: started.promise };
}

export const answering = (name: string, content: string, calls: string[] = []): RuntimeTool => sharedTool(name, async () => { calls.push(name); return { outcome: "ok", content }; });
export const REJECT = "const outcome = (call) => call.then((value) => value, (error) => 'rejected: ' + error.message);";
export const resultOf = (notice: string | undefined): string => /<result>\n([\s\S]*)\n<\/result>/.exec(notice ?? "")?.[1] ?? "";

/** Conversations of one test file. Call it once at the top level of the file, because it registers hooks. */
export function replacementFixtures() {
  const codeModeService = codeModeServices();
  const temporaryDirectory = temporaryDirectories();
  const cleanups: (() => Promise<void>)[] = [];
  beforeAll(loadBashParser);
  afterEach(async () => { for (const cleanup of cleanups.splice(0).toReversed()) await cleanup(); });

  /** One conversation over a real store, whose hosts follow each other as builds do: the real guest, nested dispatcher,
   *  bash tool, registry and background owner. Only the processes of commands are fakes. */
  function conversation() {
    const dir = temporaryDirectory("flywheel-code-crossing-");
    mkdirSync(join(dir, "scratch"));
    const store = createSqliteEventStore(resolveEventStoreDbFile(projectStateDir(dir)));
    cleanups.push(async () => { store.close(); });
    const reader = asAsyncEventReadSurface(store);
    const events: string[] = [];
    /** Each command that a script started, which its supervisor keeps whichever build runs. */
    const commands: { readonly container: ReturnType<typeof fakeContainer>; exit: number | undefined }[] = [];
    /** The writes of the index of background work, which a host reads to find the scripts that a crash ended. */
    const recorded: Promise<unknown>[] = [];
    /** Each nested record, as `<call> <what>`. */
    const facts: string[] = [];
    let stopsHeld: Promise<void> | undefined;
    /** The log of each command, by its token, from the handover rows. */
    const logs = new Map<string, string>();
    const rowsOf = (kind: string) => store.readInFlight(OWNER.sessionId, kind);

    /** Starts the next build's host of the conversation. */
    function build(options: BuildOptions = {}) {
      let replaced = false;
      let dead = false;
      const notices: string[] = [];
      const delivered: CommandCompletion[] = [];
      let listed: readonly string[] = [];
      const lane = asAsyncEventWriter(store);
      const own: AsyncEventWriter = { ...lane, ...options.writer?.(lane) };
      const never = new Promise<never>(() => {});
      // A build that crashed writes nothing more, and nothing in it goes on.
      const alive = <Result>(write: () => Promise<Result>): Promise<Result> => dead ? never : write();
      const writer: AsyncEventWriter = {
        ...own,
        append: (...args) => alive(() => own.append(...args)),
        appendBatch: (...args) => alive(() => own.appendBatch(...args)),
        appendGuarded: (...args) => alive(() => own.appendGuarded(...args)),
        appendBatchGuarded: (...args) => alive(() => own.appendBatchGuarded(...args)),
        putInFlight: (...args) => alive(() => own.putInFlight(...args)),
        dropInFlight: (...args) => alive(() => own.dropInFlight(...args)),
        swapInFlight: (...args) => alive(() => own.swapInFlight(...args)),
        swapInFlightBatch: (...args) => alive(() => own.swapInFlightBatch(...args)),
      };
      const index = createSessionFactWriter({ sessionId: OWNER.sessionId, writer });
      const registry = createBackgroundWorkRegistry({
        kind: "chat",
        enqueueNotification: async (text, key, _runtimeNotice, end) => {
          await Promise.all(recorded);
          if (dead) return never;
          if (end) {
            const { record, retires = [] } = { retires: undefined, ...end };
            await writer.append(prepareSessionFactAppend(OWNER.sessionId, { type: "tool.background_command.recorded", version: 1, actor: "flywheel", payload: record }, undefined, [heldBackgroundNotificationPut({ target: "conversation", conversationId: OWNER.conversationId }, text, key ?? ""), ...retires]));
            end.recorded();
          }
          notices.push(text);
        },
        onChange: (work) => { listed = work.map(({ toolUseId }) => toolUseId); },
        onCommandRecorded: (record) => { recorded.push(index.recordBatch(mapRuntimeEventToSessionRuntimeFacts(createRuntimeEvent("tool.background_command.recorded", record)))); },
      });
      const authority = handoverAuthority({
        reader: store, writer, projectRoot: dir, handsOver: () => replaced,
        adopt: ({ token }) => {
          const command = commands[Number(token)];
          if (command === undefined) throw new Error(`no command has the token ${token}`);
          return command.exit === undefined ? { kind: "adopted", owned: command.container.owned }
            : { kind: "ended", record: { kind: "record", record: { version: 1, handedOverAtMs: 1, outcome: { code: command.exit, signal: null, deadlineExpired: false, endedAtMs: 2 } } } };
        },
      });
      const owner = createBackgroundExecutionOwner(registry, {
        authority, ...OWNER, holder: "conversation", deliver: async (completion) => { if (!dead) delivered.push(completion); },
      }, { adoptionRetryFirstMs: 5, records: { reader, sessionId: OWNER.sessionId } });
      const time = stopTime(options.runsOut ?? ["calls"]);
      const service = codeModeService({ openWorker: time.openWorker, clock: time.clock, ...options.service, limits: { stopGraceMs: STOP_GRACE_MS, suspendAfterMs: 5, ...options.service?.limits } });
      const held = new Map<number, PromiseWithResolvers<void>>();
      const heldAt = (count: number): PromiseWithResolvers<void> => {
        const waiting = held.get(count) ?? Promise.withResolvers<void>();
        held.set(count, waiting);
        return waiting;
      };
      const hold = createForegroundBashHoldController((active) => { heldAt(active.length).resolve(); });
      const bash = createBashDefinition({ shell: owner.shell, foregroundBashHold: hold, operations: makeMockOps(), totalYieldMs: 60_000 });
      const tools = new Map([bash, ...options.tools ?? []].map((tool) => [tool.name, tool]));
      const code = codeModeRuntimeOver(service).createTool(undefined, 60_000)(tools, [], undefined, options.functions).tool;
      const context = (toolUseId: string): ToolDispatchContext & DispatchedToolContext => {
        const base: ToolContext = {
          executionCwd: options.cwd ?? dir, userDataRoot: `${dir}/.test-account`, ...projectFolders(dir), scratchDir: join(dir, "scratch"), artifactScopeId: "session", retrievalSessionId: "session", sessionId: "session",
          backgroundTasks: registry, capabilityAccess: capabilityAccessHolding(["background-commands"]),
          spawnOwned: async () => {
            const container = fakeContainer(events, "handed_over");
            const token = String(commands.length);
            const terminate = async (...how: Parameters<OwnedProcess["terminate"]>) => {
              await stopsHeld;
              return await container.owned.terminate(...how);
            };
            const command = { container: { ...container, owned: { ...container.owned, token, pid: 5_000 + commands.length, terminate } }, exit: undefined };
            commands.push(command);
            return command.container.owned;
          },
          toolUseId,
          ...(options.readLedger ? { readLedger: options.readLedger } : {}),
          ...(options.openToolState ? { openToolState: options.openToolState } : {}),
          ...(options.committed ? { assistantCommitted: () => options.committed ?? Promise.resolve() } : {}),
        };
        const dispatched: ToolDispatchContext & DispatchedToolContext = { ...dispatchedToolContext(base), contextAdmission: undefined, createNestedToolDispatchBatch: ({ own: kept, ...batch }) => createNestedToolDispatchBatch({
          ...batch, context: { ...dispatched, ...kept }, gate: createToolConcurrencyGate(10), executionAdmission: () => ({ ok: true }),
          publisher: {
            input: (call) => { facts.push(`${call.id} input ${call.name}`); }, validation: (call) => { facts.push(`${call.id} refused`); }, output: () => {},
            result: async (call, result) => {
              await options.holdRecord?.(call.name);
              facts.push(`${call.id} ${result.outcome}`);
            },
          },
        }) };
        return dispatched;
      };
      let closed = false;
      const close = async (): Promise<void> => {
        if (closed || dead) return;
        closed = true;
        await owner.close();
        await service.dispose();
      };
      cleanups.push(close);
      return {
        owner, registry, service, notices, delivered, authority,
        /** Settles once this many commands hold their calls. */
        held: (count = 1) => heldAt(count).promise,
        run: (input: string, toolUseId = "outer") => code.execute({ input }, context(toolUseId)),
        /** The planned replacement, in the order of the runtime supervisor. `stopping` runs between the start of the stop and
         *  its end, and what it returns settles before the open calls use up their time. */
        async replace(stopping: () => Promise<void> | void = () => {}): Promise<void> {
          replaced = true;
          const stopped = service.stopForReplacement?.();
          time.begins(stopping() ?? undefined);
          await stopped;
          time.saves();
          await hold.transferForReplacement();
          await close();
          for (const { payload } of rowsOf(COMMAND_HANDOVER_IN_FLIGHT_KIND)) logs.set(String(payload.token), String(payload.logPath));
        },
        /** Ends the process of this build with no stop. The supervisor of a command that this build owned ends it. */
        crash(): void { dead = true; },
        adopt: () => owner.adoptHandedOver(),
        /** Lends the loop's tools, as each request preparation of the conversation does. */
        lend(): void {
          const { savedWork } = code;
          if (!savedWork) throw new Error("the code tool continues no saved script");
          owner.continueSavedWork({ tool: async () => options.noCode ? undefined : { tool: { ...code, savedWork }, context: ({ toolUseId }) => context(toolUseId) } });
        },
        async takeUp(): Promise<void> {
          await this.adopt();
          this.lend();
        },
        async notice(count = 1): Promise<string> {
          await reached(() => notices.length >= count);
          return notices[count - 1] ?? "";
        },
        /** The calls whose work the status shows as background work, each with its Stop. */
        listed: () => listed,
        script: () => registry.processRecords().find(({ kind }) => kind === "code_script"),
      };
    }
    return {
      dir, store, facts, commands, build,
      recorded: () => Promise.all(recorded),
      /** Ends a command, after it wrote `output` to its log. */
      endCommand(code: number, { index = 0, output }: { readonly index?: number; readonly output?: string } = {}): void {
        const command = commands[index];
        if (command === undefined) throw new Error(`no command ${index} runs`);
        const logPath = logs.get(String(index));
        if (output !== undefined && logPath !== undefined) appendFileSync(logPath, output);
        command.exit = code;
        command.container.end(code);
      },
      /** Holds each command that is being stopped until the answer is called. */
      holdStops(): () => void {
        const { promise, resolve } = Promise.withResolvers<void>();
        stopsHeld = promise;
        return resolve;
      },
      rows: () => rowsOf(SAVED_WORK_IN_FLIGHT_KIND),
      /** The header of each saved script. */
      saved: () => Promise.all(rowsOf(SAVED_WORK_IN_FLIGHT_KIND).map(async ({ key, payload }) => {
        const script = await readScriptSnapshot(resolveSavedWorkFile(projectStateDir(dir), OWNER.sessionId, key), key, Schema.decodeUnknownSync(FileEvidenceSchema)(payload.payload), 64 * 1024 * 1024);
        if ("unreadable" in script) throw new Error(script.unreadable);
        return { ...script.header, toolUseId: payload.toolUseId };
      })),
      /** The calls that the background index of the session lists. */
      indexed: async (): Promise<string[]> => {
        await Promise.all(recorded);
        return [...(await readBackgroundCommands(reader, OWNER.sessionId)).values()].filter(({ awaited }) => !awaited).map(({ toolUseId }) => toolUseId);
      },
      commandRows: () => rowsOf(COMMAND_HANDOVER_IN_FLIGHT_KIND),
      files: () => [...new Bun.Glob("**/*.snapshot*").scanSync({ cwd: dir, dot: true })],
    };
  }

  return { conversation, cleanups, temporaryDirectory };
}
