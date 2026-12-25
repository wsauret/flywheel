import { Cause, Effect, Exit, Fiber, Scope } from "effect";
import { PersistenceWriteRefused } from "../../../../infra/substrate/store/event-store-types.js";
import { recordNestedToolFact, toolInputRefusal } from "../../../session/persistence/session-fact-writer.js";
import { toolExpression } from "./tool-expression.js";
import { awaitWithAbortSignal, mergeAbortSignals } from "../../../../infra/timing/abort.js";
import { errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import { coalesceRepeats } from "../../../../infra/diagnostics/repeat-coalescer.js";
import { createRuntimeEvent } from "../../../../infra/substrate/runtime-facts/runtime-event-factory.js";
import { nestedImageLine, toTextParts, type LlmToolOutputPart } from "../../../../infra/providers/llm/tool-output-part-schema.js";
import { redactDeep, redactSecrets, redactSecretsWork } from "../../../../infra/redact-secrets.js";
import { contentEvidenceWork } from "../../../../infra/substrate/runtime-facts/content-evidence.js";
import { mapRuntimeEventToSessionRuntimeFacts } from "../../../../infra/substrate/runtime-facts/runtime-fact-mapper.js";
import { extractToolContentFact, type ExtractedToolContentFact } from "../../../../infra/substrate/runtime-facts/tool-content-extraction.js";
import { runInTaskSlices, type TaskSliceScheduling } from "../../../../infra/process/task-scheduling.js";
import { bridgeExternalPromise } from "../../external-promise-bridge.js";
import { readJsonValue } from "../../../../infra/providers/llm/json-parse.js";
import { asRecord } from "../../../../infra/guards/record.js";
import { describeInputRepair } from "../input/coerce-input.js";
import { safeToRepeat, toolOfScriptFunction } from "./tool-catalog.js";
import type { ExecutionWhitelist } from "./tool-policy.js";
import { createOrderedPreparation, executePreparedTool, prepareToolCall, preparedToolAdmission, withInputRepairNotice, type ExecutionAdmission, type PreparedToolCall, type ToolExecutionGate } from "./tool-dispatch.js";
import type { ToolConcurrencyGate } from "./tool-concurrency-gate.js";
import type { ToolOutcome } from "../../../../infra/substrate/runtime-facts/tool-outcome.js";
import { nestedToolUseId } from "../../../../infra/substrate/runtime-facts/runtime-tool-records.js";
import type { CallExchange, RuntimeTool, RuntimeToolInput, ScriptFunction, ToolContext, ToolDispatchContext, ToolResult } from "../types.js";
import type { ToolCall } from "../../llm/types.js";
import { writeToolLifecycleDiagnostic } from "./tool-lifecycle-diagnostics.js";
import { limitOutput } from "../results/truncation.js";

interface NestedToolFactMeta {
  readonly parentToolUseId: string;
  readonly modelRequestId?: string;
}

export interface NestedToolFactPublisher {
  input(call: ToolCall, tool: RuntimeTool, meta: NestedToolFactMeta): void | Promise<void>;
  validation(call: ToolCall, result: ToolResult, meta: NestedToolFactMeta): void | Promise<void>;
  output(call: ToolCall, output: string, meta: NestedToolFactMeta): void;
  result(call: ToolCall, result: ToolResult, meta: NestedToolFactMeta): void | Promise<void>;
}

/** One nested call's answer: its result, and the tool of the callable map that the dispatcher resolved the called
 *  name to after repair. It is undefined when the name resolved to no tool, and on a closed batch, which resolves
 *  nothing. */
interface NestedToolDispatch {
  readonly result: ToolResult;
  readonly tool: RuntimeTool | undefined;
  /** The id that the call's records carry. A closed batch registers no call. */
  readonly toolUseId?: string;
  /** Present for a result that must reach the script (`ScriptFunction.recordsWhenTaken`), whose record waits for this:
   *  the script took the result, or with `refused` it got that refusal instead. It does nothing once the script ended,
   *  and the close then records that nobody took the result. */
  readonly settle?: (refused?: string) => Effect.Effect<void, PersistenceWriteRefused>;
}

/** One call of a batch as a planned replacement finds it, read live (ARCH-TOOLS-090). */
export interface OpenNestedCall {
  readonly toolUseId: string;
  /** Whether the call can have had an effect. */
  readonly started: () => boolean;
  /** Whether a cut call can run again, by the registration that it resolved to and its admitted input
   *  (`ToolRegistration.safeToRepeat`). */
  readonly repeats: () => boolean;
  /** The child session whose result the call waits for, until the call has a record. */
  readonly childSessionId: () => string | undefined;
}

/** What a call that can cross a planned replacement shares with its caller. */
export interface NestedCallCrossing {
  /** Receives the call as it enters the batch, before anything of it runs. */
  readonly opened?: (call: OpenNestedCall) => void;
  /** Waits again for the child session of a call that an earlier build left open, under the id of that call. */
  readonly reconnects?: { readonly toolUseId: string; readonly childSessionId: string };
}

export interface NestedToolDispatchBatch {
  /** Runs one call of a tool, or with `scriptFunction` of a function that only scripts call, which has no repair of its
   *  name. The records of a function's call name the tool that the function is a form of. `exchange` crosses beside
   *  the recorded input and result. */
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the argument that model-written Code Mode code passes to a tool, which the nested tool dispatch decodes
  execute(name: string, input: unknown, scriptFunction?: true, exchange?: CallExchange, crossing?: NestedCallCrossing): Effect.Effect<NestedToolDispatch, PersistenceWriteRefused>;
  /** Prepares the batch for a planned replacement: from now on no call starts, and a call that waits for a child session
   *  records no end, because the next build waits for that child again. */
  freeze(): void;
  /** The number of the call that the next batch of the same work starts with. */
  nextCall(): number;
  /** The names of the calls that can still have an effect: they still run, they do not wait for their message to
   *  commit, and `outliving` does not state their work. */
  unsettled(): ReadonlyArray<string>;
  /** The work that calls without a terminal result leave running when the batch closes (`CallingScript.outlives`). */
  outliving(): ReadonlyArray<string>;
  /** Stops registration, interrupts and joins owned calls, then fills only missing terminal cells. It tries every cell
   *  before it reports the first one that failed. Every caller waits for the same join. `leaveChildren` leaves the cell of
   *  each call that waits for a child session open for the next build, until a close without it fills that cell too. */
  close(options?: { readonly leaveChildren?: boolean }): Effect.Effect<void>;
}

export interface ToolDispatchExecutionOptions {
  readonly prepared: PreparedToolCall;
  readonly context: ToolDispatchContext;
  readonly gate: ToolConcurrencyGate;
  readonly signal?: AbortSignal;
  readonly executionWhitelist?: ExecutionWhitelist;
  readonly admissionSignal?: AbortSignal;
  readonly onSettled?: (result: ToolResult) => void;
  readonly toolExecutionGate?: ToolExecutionGate;
  /** Claims the call as its permit admits it. False when its owner withdrew
   *  it meanwhile: the handler never starts, and the interrupted result this
   *  returns is dropped, because the owner already committed a not-run result. */
  readonly claim?: () => boolean;
}

/** Shared Effect-native admission and Promise-bridge path for provider and code callers. */
export function executeDispatchedTool(options: ToolDispatchExecutionOptions): Effect.Effect<ToolResult, PersistenceWriteRefused> {
  const { prepared, context } = options;
  let bridge: ReturnType<typeof bridgeExternalPromise<ToolResult>> | undefined;
  return Effect.gen(function* () {
    const refused = context.refuseAfterHandoff?.(prepared.call);
    if (refused) { options.onSettled?.(refused); return refused; }
    const admission = yield* Effect.promise(() => preparedToolAdmission(prepared, context, options.admissionSignal));
    if (prepared.validationResult !== undefined) {
      const result = withInputRepairNotice(prepared, prepared.validationResult);
      options.onSettled?.(result);
      return result;
    }
    // Deterministic execution policy: a refused call reaches no permit,
    // capability admission, or module execution gate (ARCH-TOOLS-008).
    const { call, input } = prepared;
    const whitelist = options.executionWhitelist;
    const policy = prepared.tool?.executionPolicy;
    const refusal = whitelist && !whitelist.tools.has(call.name)
      ? whitelist.deniedReason(call.name)
      : policy && (yield* Effect.promise(() => awaitWithAbortSignal(policy(input, {
        ...context,
        toolUseId: call.id,
        ...(call.modelRequestId ? { modelRequestId: call.modelRequestId } : {}),
      }), options.signal)));
    if (refusal) {
      const result = withInputRepairNotice(prepared, { content: refusal, outcome: "error" });
      options.onSettled?.(result);
      return result;
    }
    return yield* Effect.uninterruptibleMask((restore) => Effect.scoped(Effect.gen(function* () {
      yield* Effect.sync(() => writeToolLifecycleDiagnostic(prepared.call, "admission-wait"));
      let release: (() => void) | undefined;
      const releasePermit = (): void => {
        if (release === undefined) return;
        release();
        release = undefined;
        writeToolLifecycleDiagnostic(prepared.call, "permit-released");
      };
      yield* Effect.acquireRelease(
        Effect.promise(async () => { release = await options.gate.acquire(admission, options.admissionSignal); }),
        () => Effect.sync(releasePermit),
      );
      yield* Effect.sync(() => writeToolLifecycleDiagnostic(prepared.call, "admitted"));
      const admissionExit = yield* Effect.exit(restore(Effect.void));
      if (Exit.isFailure(admissionExit) && Cause.hasInterrupts(admissionExit.cause)) {
        return { content: `Tool '${prepared.call.name}' was interrupted before it could complete.`, outcome: "interrupted" as const };
      }
      if (options.claim?.() === false) return { content: `Tool '${prepared.call.name}' was withdrawn before it started.`, outcome: "interrupted" as const };
      writeToolLifecycleDiagnostic(prepared.call, "handler-started");
      bridge = bridgeExternalPromise<ToolResult>((bridgeSignal) => {
        const closed = context.refuseAfterHandoff?.(prepared.call);
        if (closed) return Promise.resolve(closed);
        const signal = mergeAbortSignals(options.signal, bridgeSignal);
        const { script } = context;
        const stream = script?.stream;
        // The script makes other calls while it reads a streamed reply, and one of them can need the whole gate.
        const streaming = stream ? { script: { ...script, stream: { ...stream, open: (...reply: Parameters<typeof stream.open>) => { releasePermit(); stream.open(...reply); } } } } : {};
        return executePreparedTool(prepared, { ...context, ...streaming, signal }, options.toolExecutionGate ? { gate: options.toolExecutionGate } : {}).then((result) =>
          signal.aborted && result.outcome === "error" ? { ...result, outcome: "interrupted" as const } : result);
      });
      const exit = yield* Effect.exit(restore(bridge.owned));
      const settlement = bridge.settlement() ?? exit;
      if (Exit.isSuccess(settlement)) return settlement.value;
      const failure = Cause.squash(settlement.cause);
      if (failure instanceof PersistenceWriteRefused) return yield* Effect.fail(failure);
      if (Cause.hasInterrupts(settlement.cause)) {
        return { content: `Tool '${prepared.call.name}' was interrupted before it could complete.`, outcome: "interrupted" as const };
      }
      return { content: `Tool '${prepared.call.name}' failed: ${errorMessage(Cause.squash(settlement.cause))}`, outcome: "error" as const };
    })).pipe(Effect.catchCause((cause) => {
      const failure = Cause.squash(cause);
      if (failure instanceof PersistenceWriteRefused) return Effect.fail(failure);
      const settlement = bridge?.settlement();
      if (settlement !== undefined && settlement !== null && Exit.isSuccess(settlement)) return Effect.succeed(settlement.value);
      return Effect.succeed(Cause.hasInterrupts(cause) || options.signal?.aborted === true
        ? { content: `Tool '${prepared.call.name}' was interrupted before it could complete.`, outcome: "interrupted" as const }
        : { content: `Tool '${prepared.call.name}' failed: ${errorMessage(Cause.squash(cause))}`, outcome: "error" as const });
    }), Effect.tap((result) => Effect.sync(() => {
      writeToolLifecycleDiagnostic(prepared.call, "handler-settled");
      if (bridge === undefined && result.outcome === "interrupted") return;
      options.onSettled?.(result);
    }))));
  }).pipe(Effect.catchCause((cause) => {
    const failure = Cause.squash(cause);
    if (failure instanceof PersistenceWriteRefused) return Effect.fail(failure);
    return Effect.succeed(
      Cause.hasInterrupts(cause) || options.signal?.aborted === true
        ? { content: `Tool '${prepared.call.name}' was interrupted before it could complete.`, outcome: "interrupted" as const }
        : { content: `Tool '${prepared.call.name}' failed: ${errorMessage(Cause.squash(cause))}`, outcome: "error" as const },
    );
  }));
}

interface NestedEntry {
  readonly call: ToolCall;
  /** The call waits for its assistant message to commit, so it has not started. */
  held?: true;
  /** The handler began, so the call can have an effect. */
  started?: true;
  /** The work that goes on when the batch closes first. */
  outlives?: readonly string[];
  /** The child session that the call waits for. */
  childSessionId?: string;
  /** The successful result whose record waits until the script took it. */
  untaken?: ToolResult;
  terminal?: ToolResult;
  /** `CallingScript.recorded`. */
  readonly recorded: PromiseWithResolvers<ToolOutcome | undefined>;
  /** The call's work, and then the write of a record that waited for the script. */
  fiber?: Fiber.Fiber<unknown, PersistenceWriteRefused>;
}

export function createNestedToolDispatchBatch(options: {
  readonly tools: ReadonlyMap<string, RuntimeTool>;
  readonly functions?: ReadonlyMap<string, ScriptFunction>;
  readonly context: ToolDispatchContext;
  readonly gate: ToolConcurrencyGate;
  readonly parentToolUseId: string;
  readonly modelRequestId?: string;
  /** Ends every call. The context's own signal by default. */
  readonly signal?: AbortSignal;
  readonly publisher: NestedToolFactPublisher;
  readonly executionWhitelist?: ExecutionWhitelist;
  readonly onNestedStart?: (breadcrumb: string) => void;
  /** The number of the first call, for work that an earlier build began. */
  readonly firstCall?: number;
  readonly toolExecutionGate?: ToolExecutionGate;
  readonly executionAdmission: ExecutionAdmission;
}): NestedToolDispatchBatch {
  if (options.parentToolUseId.length === 0 || options.parentToolUseId.includes("#")) {
    throw new Error("Nested tool parent ID must be non-empty and cannot contain '#'.");
  }
  const scope = Scope.makeUnsafe("sequential");
  const abort = new AbortController();
  const prepareInOrder = createOrderedPreparation();
  const callSignal = mergeAbortSignals(options.signal ?? options.context.signal, abort.signal);
  /** The calls without a terminal result, so a long script keeps no settled call. */
  const entries = new Set<NestedEntry>();
  /** The first failure to record a call. The guest may catch a failed call or finish without awaiting it, so the close
   *  reports it. */
  let unrecorded: { readonly error: unknown } | undefined;
  let nextCall = options.firstCall ?? 1;
  let closed = false;
  let frozen = false;
  /** The calls whose record settled during the close, which tells their handlers at its end. */
  const settledInClose: NestedEntry[] = [];
  const meta: NestedToolFactMeta = {
    parentToolUseId: options.parentToolUseId,
    ...(options.modelRequestId ? { modelRequestId: options.modelRequestId } : {}),
  };

  const publish = (operation: void | Promise<void>): Effect.Effect<void> => Effect.promise(() => Promise.resolve(operation));
  const publishTerminal = (entry: NestedEntry, result: ToolResult): Effect.Effect<void> => Effect.suspend(() => {
    if (entry.terminal !== undefined || (frozen && entry.childSessionId !== undefined)) return Effect.void;
    return publish(options.publisher.result(entry.call, result, meta)).pipe(
      Effect.tap(() => Effect.sync(() => { entry.terminal = result; })),
    );
  });

  const announceRecord = ({ recorded, terminal }: NestedEntry): void => { recorded.resolve(terminal?.outcome); };
  /** Runs a part of a call that writes its record. The call leaves the batch once the record is stored or refused. */
  const fork = <A>(entry: NestedEntry, work: Effect.Effect<A, PersistenceWriteRefused>): Fiber.Fiber<A, PersistenceWriteRefused> => {
    const fiber = Effect.runSync(Effect.forkIn(work.pipe(Effect.onExit((exit) => Effect.sync(() => {
      const failure = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
      const refused = failure instanceof PersistenceWriteRefused;
      if (refused) unrecorded ??= { error: failure };
      if (entry.terminal === undefined && !refused) return;
      entries.delete(entry);
      if (closed) settledInClose.push(entry);
      else announceRecord(entry);
    }))), scope));
    entry.fiber = fiber;
    return fiber;
  };
  const settle = (entry: NestedEntry, refused?: string): Effect.Effect<void, PersistenceWriteRefused> => Effect.suspend(() => {
    const result = entry.untaken;
    if (result === undefined || callSignal.aborted) return Effect.void;
    entry.untaken = undefined;
    if (refused === undefined) result.whenTaken?.();
    // The script has its answer, so its end leaves nothing of this call behind, and the next build waits for no child.
    entry.outlives = [];
    delete entry.childSessionId;
    return Fiber.join(fork(entry, publishTerminal(entry, refused === undefined ? result : { content: refused, outcome: "error" }))).pipe(
      Effect.catchCause((cause) => {
        const failure = Cause.squash(cause);
        // The close tries another failed record again.
        return failure instanceof PersistenceWriteRefused ? Effect.fail(failure) : Effect.void;
      }),
    );
  });

  /** Holds a call until the message that holds its script is committed. False when the batch closed first: that
   *  message may never commit, and the close waits for this call (ARCH-TOOLS-079). */
  const heldUntilCommitted = async (entry: NestedEntry): Promise<boolean> => {
    entry.held = true;
    try {
      await awaitWithAbortSignal(options.context.assistantCommitted(), abort.signal);
    } catch (error) {
      if (abort.signal.aborted) return false;
      throw error;
    }
    entry.held = undefined;
    return true;
  };

  const execute = (name: string, rawInput: unknown, scriptFunction?: true, exchange?: CallExchange, crossing?: NestedCallCrossing): Effect.Effect<NestedToolDispatch, PersistenceWriteRefused> => Effect.suspend(() => {
    if (closed) return Effect.succeed<NestedToolDispatch>({ result: { content: "Code tool dispatch is closed.", outcome: "interrupted" }, tool: undefined });
    const reconnects = crossing?.reconnects;
    const input = asRecord(typeof rawInput === "string" ? readJsonValue(rawInput)?.value : rawInput);
    const called = scriptFunction && options.functions?.get(name);
    const call: ToolCall = {
      id: reconnects?.toolUseId ?? nestedToolUseId(options.parentToolUseId, nextCall++),
      name: called ? called.tool.name : name,
      ...(called ? { registrationId: called.registrationId } : {}),
      input: input ?? {},
      ...(input ? {} : { inputParseError: `Tool '${name}' received an input that is not an object.` }),
      ...(options.modelRequestId ? { modelRequestId: options.modelRequestId } : {}),
    };
    const prepared = prepareToolCall(call, scriptFunction ? new Map(called ? [[called.tool.name, called.tool]] : []) : options.tools, options.executionAdmission);
    const { tool } = prepared;
    const notices = [
      ...(typeof rawInput === "string" && input ? [describeInputRepair({ kind: "parsed_value", path: "input", type: "object" })] : []),
      ...(prepared.call.repairedFrom ? [`Note: tool '${prepared.call.repairedFrom}' was read as '${prepared.call.name}'.`] : []),
      ...(prepared.repairNotice ? [prepared.repairNotice] : []),
    ];
    if (notices.length > 0) prepared.repairNotice = notices.join("\n");
    const entry: NestedEntry = { call: prepared.call, recorded: Promise.withResolvers(), ...(reconnects ? { childSessionId: reconnects.childSessionId } : {}) };
    entries.add(entry);
    crossing?.opened?.({
      toolUseId: entry.call.id,
      // A call that states that nothing outlives it had no effect yet, such as agent() before it has a free slot.
      started: () => entry.started === true && entry.outlives?.length !== 0,
      repeats: () => safeToRepeat(prepared.call, prepared.input),
      childSessionId: () => entry.terminal === undefined ? entry.childSessionId : undefined,
    });

    const work = Effect.gen(function* () {
      const refused = options.context.refuseAfterHandoff?.(prepared.call);
      if (refused) {
        yield* publishTerminal(entry, refused);
        return refused;
      }
      const refuse = (reason: ToolResult) => Effect.gen(function* () {
        const validation = withInputRepairNotice(prepared, reason);
        yield* publish(options.publisher.validation(prepared.call, validation, meta));
        entry.terminal = validation;
        return validation;
      });
      // An unresolved name records a compact reason: the provider-level text lists every callable name, which
      // the caller's own diagnostic replaces (ARCH-TOOLS-009).
      if (tool === undefined) {
        const content = scriptFunction ? `${name}() is not available to this agent, because the ${toolOfScriptFunction(name) ?? name} tool is not.` : `Unknown tool '${prepared.call.name}'.`;
        return yield* refuse({ content, outcome: "error" });
      }
      const refuseDirectOnly = (reason: string) => {
        const [form] = [...options.functions ?? []].flatMap(([scriptName, { tool: { name: formOf } }]) => formOf === tool.name ? [scriptName] : []);
        const instead = form === undefined ? "Call it directly, outside the script." : `In a script, call ${form}() instead.`;
        return refuse({ content: `Tool '${tool.name}' did not run. ${reason} ${instead}`, outcome: "error" });
      };
      // Correcting the input would not help a tool that no script can call.
      if (typeof tool.directOnly === "string") return yield* refuseDirectOnly(tool.directOnly);
      // A contract read is an ordinary successful call, so it goes on.
      if (prepared.validationResult?.outcome === "error") return yield* refuse(prepared.validationResult);
      // The input record holds the input that the handler runs with, after the tool's own asynchronous repair.
      yield* Effect.promise(() => prepareInOrder(prepared, options.context, abort.signal));
      const directOnly = tool.directOnly?.(prepared.input);
      if (directOnly !== undefined) return yield* refuseDirectOnly(directOnly);
      // The build that made a call that reconnects recorded its input and showed its start.
      if (!reconnects) {
        yield* Effect.tryPromise({
          try: async () => options.publisher.input({ ...prepared.call, input: prepared.input }, tool, meta),
          catch: toolInputRefusal,
        });
        const shown = called && called.callSummary ? called.callSummary(prepared.call.input) : prepared.call.input;
        options.onNestedStart?.(`-> ${scriptFunction ? name : toolExpression(prepared.call.name)} ${JSON.stringify(redactDeep(shown))}`);
      }
      if (tool.deferUntilAssistantCommitted && !(yield* Effect.promise(() => heldUntilCommitted(entry)))) {
        const notStarted: ToolResult = { content: `Tool '${tool.name}' never started: its script ended before the message that holds the script was saved.`, outcome: "interrupted" };
        yield* publishTerminal(entry, notStarted);
        return notStarted;
      }
      const context: ToolDispatchContext = {
        ...options.context,
        signal: callSignal,
        toolUseId: prepared.call.id,
        // The facts that the call writes itself, such as a command's live output, echo the identity of its input fact.
        parentToolUseId: meta.parentToolUseId,
        ...(options.modelRequestId ? { modelRequestId: options.modelRequestId } : {}),
        onExecutionOutput: (output) => { options.publisher.output(prepared.call, output, meta); },
        script: {
          ...exchange, recorded: entry.recorded.promise, ...(reconnects ? { reconnects: reconnects.childSessionId } : {}),
          outlives: (names, childSessionId) => {
            entry.outlives = names;
            entry.childSessionId = childSessionId;
          },
        },
      };
      const executed = yield* executeDispatchedTool({
        prepared,
        context,
        gate: options.gate,
        signal: callSignal,
        admissionSignal: abort.signal,
        claim: () => {
          if (frozen) return false;
          entry.started = true;
          return true;
        },
        ...(options.executionWhitelist ? { executionWhitelist: options.executionWhitelist } : {}),
        ...(options.toolExecutionGate ? { toolExecutionGate: options.toolExecutionGate } : {}),
      });
      const result = yield* Effect.promise(() => recoverDroppedOutput(prepared.call.name, executed, options.context));
      if (called?.recordsWhenTaken && result.outcome === "ok") entry.untaken = result;
      else yield* publishTerminal(entry, result);
      return result;
    });
    return Fiber.join(fork(entry, work)).pipe(Effect.catchCause((cause) => {
      const failure = Cause.squash(cause);
      if (failure instanceof PersistenceWriteRefused) return Effect.fail(failure);
      return Effect.succeed(
      Cause.hasInterrupts(cause)
        ? { content: `Tool '${name}' was interrupted before it could complete.`, outcome: "interrupted" as const }
        : { content: `Tool '${name}' failed: ${errorMessage(Cause.squash(cause))}`, outcome: "error" as const },
      );
    }), Effect.map((result) => ({ result, tool, toolUseId: call.id, ...(entry.untaken ? { settle: (refused?: string) => settle(entry, refused) } : {}) })));
  });

  /** Ends every call and waits for each one, once for all closes. */
  const join = Effect.gen(function* () {
    closed = true;
    abort.abort();
    // Each call that settles during the join leaves the set, which a set's iteration allows.
    for (const { fiber } of entries) if (fiber) yield* Fiber.await(fiber);
    yield* Scope.close(scope, Exit.void);
  });
  let joined: Promise<void> | undefined;
  const joinOnce = (): Promise<void> => {
    joined ??= Effect.runPromise(join);
    return joined;
  };

  return {
    execute,
    freeze: () => { frozen = true; },
    nextCall: () => nextCall,
    unsettled: () => [...entries].flatMap((entry) => entry.terminal === undefined && entry.untaken === undefined && !entry.held && entry.outlives === undefined ? [entry.call.name] : []),
    outliving: () => [...entries].flatMap((entry) => entry.terminal === undefined && entry.outlives !== undefined ? entry.outlives : []),
    close: ({ leaveChildren = false } = {}) => Effect.uninterruptible(Effect.gen(function* () {
      frozen = leaveChildren;
      yield* Effect.promise(joinOnce);
      for (const entry of entries) {
        if (entry.terminal !== undefined || (frozen && entry.childSessionId !== undefined)) continue;
        const written = yield* Effect.exit(publishTerminal(entry, {
          content: entry.untaken ? `The script ended before it took the result of '${entry.call.name}'.` : `Tool '${entry.call.name}' was interrupted before it could complete.`,
          outcome: "interrupted",
        }));
        if (Exit.isFailure(written)) unrecorded ??= { error: Cause.squash(written.cause) };
        settledInClose.push(entry);
      }
      for (const entry of settledInClose.splice(0)) announceRecord(entry);
      // oxlint-disable-next-line flywheel/no-effect-escape-hatch -- boundary: a scoped release has no typed error channel; the service Promise rejects with this refusal.
      if (unrecorded) yield* Effect.die(unrecorded.error);
    })),
  };
}

/** A result that no turn finalizes, and whose tool dropped part of its output, passes the same tool-output boundary
 *  as a direct call's (`limitOutput`): the full output is saved, and the text ends with the boundary's recovery
 *  notice. It is the result of a nested call, or of a script that ended in the background. The boundary adds no byte cap here, because a
 *  script exists to filter large output and the code tool bounds what it returns. The saved file becomes
 *  `retainedFullContent`; a `fullContent` that stays on the result was not saved. A result with no dropped output is
 *  returned unchanged. */
export async function recoverDroppedOutput(toolName: string, result: ToolResult, context: ToolContext): Promise<ToolResult> {
  const { fullContent, retainedFullContent } = result;
  if (fullContent === undefined && retainedFullContent === undefined) return result;
  const parts: readonly LlmToolOutputPart[] = typeof result.content === "string" ? toTextParts(result.content) : result.content;
  const limited = await limitOutput({
    content: parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"),
    ...(fullContent === undefined ? {} : { fullContent }),
    ...(retainedFullContent === undefined ? {} : { retainedFullContent }),
    maxBytes: Number.POSITIVE_INFINITY,
    executionCwd: context.executionCwd,
    projectRoot: context.projectRoot,
    artifactScopeId: context.artifactScopeId,
    toolName,
    ...(context.capabilities ? { capabilities: context.capabilities } : {}),
  });
  const { fullContent: _dropped, retainedFullContent: _retained, ...rest } = result;
  const content = [{ type: "text" as const, text: limited.text }, ...parts.filter((part) => part.type === "image")];
  const path = limited.fullContentPath;
  let saved = retainedFullContent;
  if (saved === undefined && path !== undefined && fullContent !== undefined) {
    // The full output of a command can be several megabytes, so its hash does not hold one host task.
    const { bytes, sha256 } = await runInTaskSlices("nested-output:evidence", contentEvidenceWork(fullContent));
    saved = { path, bytes, sha256 };
  }
  return { ...rest, content, ...(saved !== undefined ? { retainedFullContent: saved } : fullContent !== undefined ? { fullContent } : {}) };
}

type NestedRuntimeEvent = Parameters<typeof mapRuntimeEventToSessionRuntimeFacts>[0];

const log = Log.create({ service: "nested-tool-dispatch" });

/** Execution output is progress, not a terminal fact, so a failed record of it
 *  is contained: it never rejects a result and never escapes unhandled. The
 *  first failure in a session records in full, and its repeats become one
 *  count when the window closes or an output record succeeds again. */
const outputRecordFailures = coalesceRepeats<{ readonly toolUseId: string; readonly error: string }>({
  windowMs: 60_000,
  first: (sessionId, failure) => { log.warn("nested tool execution output was not recorded", { sessionId, ...failure }); },
  repeated: (sessionId, repeats) => {
    log.warn("nested tool execution output was not recorded again", { sessionId, count: repeats.count, windowMs: repeats.windowMs, error: repeats.events[0]?.error });
  },
});

// The durable boundary for nested tool text: large nested result content and
// execution output become content-row references, matching the parent-level
// runtime-fact subscriber. Each extraction hashes its capped text, so it is one unit.
function* durableFactsWork(event: NestedRuntimeEvent): Generator<void, ExtractedToolContentFact[]> {
  const facts: ExtractedToolContentFact[] = [];
  for (const fact of mapRuntimeEventToSessionRuntimeFacts(event)) {
    yield;
    facts.push(extractToolContentFact(fact));
  }
  return facts;
}

function* resultFactsWork(call: ToolCall, result: ToolResult, meta: NestedToolFactMeta): Generator<void, ExtractedToolContentFact[]> {
  const texts: string[] = [];
  if (typeof result.content === "string") texts.push(yield* redactSecretsWork(result.content));
  else for (const part of result.content) texts.push(part.type === "text" ? yield* redactSecretsWork(part.text) : nestedImageLine(part.mediaType));
  const content = texts.join("\n");
  // The whole result is hashed here in bounded units, so the fact mapping does not hash it in one.
  const evidence = yield* contentEvidenceWork(content);
  // The recovery evidence of a cut result, as a direct call's result records it.
  const original = result.retainedFullContent ?? (result.fullContent === undefined ? undefined : yield* contentEvidenceWork(result.fullContent));
  return yield* durableFactsWork(createRuntimeEvent("tool.result.recorded", {
    tool_use_id: call.id,
    content: toTextParts(content),
    content_bytes: evidence.bytes,
    content_sha256: evidence.sha256,
    outcome: result.outcome,
    is_error: result.outcome !== "ok",
    ...(result.outcome === "interrupted" ? { interrupted: true } : {}),
    ...(result.details != null ? { details: redactDeep(result.details) } : {}),
    ...(original === undefined ? {} : {
      content_truncated: true,
      original_content_bytes: original.bytes,
      original_content_sha256: original.sha256,
      semantic_output_truncated: true,
      byte_output_truncated: false,
      ...(result.retainedFullContent ? { full_content_path: result.retainedFullContent.path } : {}),
    }),
    parent_tool_use_id: meta.parentToolUseId,
    ...(meta.modelRequestId ? { model_request_id: meta.modelRequestId } : {}),
  }));
}

/** Durable ordinary-fact publisher for one nested batch. Input publication is awaited before execution.
 *  Each publication prepares its facts in task slices: redaction, fact mapping, and the content hash of
 *  a result of several megabytes then do not hold one host task, and a small publication takes no task
 *  hop. Results record in publication order: a result that is ready early waits for the results
 *  published before it. */
export function createNestedToolFactPublisher(context: ToolContext, scheduling: TaskSliceScheduling = {}): NestedToolFactPublisher {
  const MAX_PENDING_OUTPUT_BYTES = 50 * 1024;
  const encoder = new TextEncoder();
  const pendingOutput = new Map<string, { call: ToolCall; meta: NestedToolFactMeta; output: string }>();
  let outputWrite: Promise<void> | undefined;
  let resultsRecorded: Promise<void> = Promise.resolve();

  const recordFacts = async (type: NestedRuntimeEvent["type"], work: Generator<void, ExtractedToolContentFact[]>, after?: Promise<void>): Promise<void> => {
    const writer = context.sessionEventWriter;
    if (writer === undefined) return;
    const facts = await runInTaskSlices(`nested-facts:${type}`, work, scheduling);
    await after;
    for (const { fact, contentRows } of facts) {
      await recordNestedToolFact(writer, context.sessionId, fact, contentRows);
    }
  };
  const recordEvent = (event: NestedRuntimeEvent): Promise<void> => recordFacts(event.type, durableFactsWork(event));
  const execution = (tool: RuntimeTool | undefined) => {
    const metadata = tool?.execution ?? { mode: "foreground" as const, traceKind: "tool" as const };
    return { mode: metadata.mode, trace_kind: metadata.traceKind, ...(metadata.childHasOwnViewport ? { child_has_own_viewport: true } : {}) };
  };
  const outputFailureKey = context.sessionId ?? "no session";
  const flushOutput = async (): Promise<void> => {
    while (pendingOutput.size > 0) {
      const pending = pendingOutput.entries().next().value;
      if (pending === undefined) return;
      const [toolUseId, { call, meta, output }] = pending;
      pendingOutput.delete(toolUseId);
      await recordEvent(createRuntimeEvent("tool.execution_output.recorded", {
        tool_use_id: call.id,
        output,
        parent_tool_use_id: meta.parentToolUseId,
        ...(meta.modelRequestId ? { model_request_id: meta.modelRequestId } : {}),
      })).then(
        () => { outputRecordFailures.end(outputFailureKey); },
        (error: unknown) => { outputRecordFailures.observe(outputFailureKey, { toolUseId, error: errorMessage(error) }); },
      );
    }
  };
  const queueOutput = (call: ToolCall, output: string, meta: NestedToolFactMeta): void => {
    const redacted = redactSecrets(output);
    const prior = pendingOutput.get(call.id)?.output;
    const combined = prior === undefined ? redacted : `${prior}\n${redacted}`;
    const bytes = encoder.encode(combined);
    pendingOutput.set(call.id, {
      call,
      meta,
      output: bytes.length <= MAX_PENDING_OUTPUT_BYTES
        ? combined
        : new TextDecoder().decode(bytes.slice(bytes.length - MAX_PENDING_OUTPUT_BYTES)),
    });
    outputWrite ??= Promise.resolve().then(flushOutput).finally(() => { outputWrite = undefined; });
  };
  const redactedInput = (call: ToolCall): RuntimeToolInput => {
    const input: RuntimeToolInput = {};
    for (const [key, value] of Object.entries(call.input)) input[key] = redactDeep(value);
    return input;
  };
  return {
    input: (call, tool, meta) => recordEvent(createRuntimeEvent("tool.input.completed", {
      tool_use: {
        ...call,
        provider_call_id: call.id,
        provider_tool_name: call.name,
        executable_tool_name: call.name,
        input: redactedInput(call),
        execution: execution(tool),
      },
      parent_tool_use_id: meta.parentToolUseId,
      ...(meta.modelRequestId ? { model_request_id: meta.modelRequestId } : {}),
    })),
    validation: (call, result, meta) => recordEvent(createRuntimeEvent("tool.validation.failed", {
      tool_use_id: call.id,
      tool_name: call.name,
      input: redactedInput(call),
      reason: redactSecrets(typeof result.content === "string" ? result.content : "Tool input validation failed."),
      execution: execution(undefined),
      parent_tool_use_id: meta.parentToolUseId,
      ...(meta.modelRequestId ? { model_request_id: meta.modelRequestId } : {}),
    })),
    output: (call, output, meta) => {
      queueOutput(call, output, meta);
    },
    result: (call, result, meta) => {
      const earlierResults = resultsRecorded;
      const recorded = (async () => {
        await outputWrite;
        if (pendingOutput.size > 0) await flushOutput();
        await recordFacts("tool.result.recorded", resultFactsWork(call, result, meta), earlierResults);
      })();
      // The caller of each publication receives its own failure; a failed
      // earlier result does not stop the results after it.
      resultsRecorded = recorded.catch(() => undefined);
      return recorded;
    },
  };
}

