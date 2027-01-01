/**
 * Foreground and background tool dispatch for one model turn.
 *
 * Each foreground call is one fiber retained in the turn scope with its call
 * identity, plus the settlement proof of the Promise the tool handler actually
 * runs. The fiber owns private call state only; the masked turn coordinator
 * (agent-turn-settlement.ts) is the sole publisher of canonical results and
 * their runtime projections, so a fiber interrupted mid-flight cannot publish
 * after its owner exits.
 *
 * Background calls belong to the host's background-execution owner rather than
 * the turn: they are admitted by that owner, ride its durable signal, and are
 * never turn-forked, so a turn interrupt cannot stop a dispatch mid-
 * registration. They pass the same admission gates (ARCH-TOOLS-001) as a foreground call
 * before they start external work, and the owner's close awaits them there.
 */

import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js";
import { Cause, Deferred, Effect, Exit, Fiber, Scope } from "effect";
import { registerToolInput } from "../../../session/persistence/session-fact-writer.js";
import { PersistenceWriteRefused } from "../../../../infra/substrate/store/event-store-types.js";
import { errorDetail, errorMessage } from "../../../../infra/diagnostics/error-message.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import type { BackgroundExecutionOwner } from "../../background-execution/background-execution-owner.js";
import { shouldTerminateToolBatch } from "../../tools/dispatch/tool-batch-termination.js";
import { createToolConcurrencyGate, type ToolConcurrencyGate } from "../../tools/dispatch/tool-concurrency-gate.js";
import type { SavedWorkDispatch } from "../../background-execution/saved-work.js";
import { toolExecutionGateOf } from "../../request/active-request-context.js";
import type { RequestToolSurfaceOwner } from "../../request/request-tool-surface.js";
import type { ExecutionWhitelist } from "../../tools/dispatch/tool-policy.js";
import type { ToolResultEntry } from "../turn/agent-state.js";
import type { AgentLoopPersistence } from "../../agent-loop-types.js";
import { enforceTurnBudget, limitOutput, textChars, type TurnBudgetEntry } from "../../tools/results/truncation.js";
import type { TurnOutputBound } from "../../compaction/compaction-policy.js";
import { createToolOutputRecovery, measureOriginalContent, type ToolOutputRecovery } from "../turn/tool-output-recovery.js";
import type { StreamEvent, ToolCall } from "../../llm/types.js";
import { toTextParts } from "../../../../infra/providers/llm/tool-output-part-schema.js";
import type { LlmToolOutputPart } from "../../../../infra/providers/llm/tool-output-part-schema.js";
import { interruptedToolText } from "../../../session/conversation/tree/provider-tool-pairing.js";
import { createOrderedPreparation, prepareToolCall, type ExecutionAdmission, type PreparedToolCall, type ToolExecutionGate } from "../../tools/dispatch/tool-dispatch.js";
import { createNestedToolDispatchBatch, createNestedToolFactPublisher, executeDispatchedTool, type NestedToolDispatchBatch } from "../../tools/dispatch/nested-tool-dispatch.js";
import { createServedImages, type ServedImages } from "../../llm/image-ids.js";
import { runtimeToolExecution, type RuntimeTool, type RuntimeToolInput, type ToolAttributionIdentity, type ToolContext, type ToolDispatchContext, type ToolResult } from "../../tools/types.js";
import { writeToolLifecycleDiagnostic } from "../../tools/dispatch/tool-lifecycle-diagnostics.js";
import { assertNever } from "../../../../infra/guards/assert-never.js";
import type { ToolOutcome } from "../../../../infra/substrate/runtime-facts/tool-outcome.js";
import { redactDeep, redactSecrets } from "../../../../infra/redact-secrets.js";
import { asRecord } from "../../../../infra/guards/record.js";
import {
  checkpointFinalizedToolResult,
  createToolStateAccess,
  stageToolState,
} from "./finalized-tool-result-checkpoint.js";
import { boundCanonicalDetails, boundFinalizedContent } from "./finalized-result-bounds.js";

const log = Log.create({ service: "agent-loop" });

// Tool execution is bounded per turn; an unbounded batch of parallel calls can starve the loop.
const MAX_CONCURRENT_TOOLS = 10;

/** The recorded registration of a call that no tool of its request serves,
 *  such as an unknown name. No registration has this id, so a later request
 *  always lowers the call to context. */
const UNREGISTERED_CALL_ID = "unregistered";

/** `call` with the registration that serves it, as the history records it. */
export function stampToolRegistration(call: ToolCall, registrationIds: ReadonlyMap<string, string>): ToolCall {
  return { ...call, registrationId: registrationIds.get(call.name) ?? UNREGISTERED_CALL_ID };
}

export type AfterToolCallHook = (call: ToolCall, result: ToolResult, ctx: ToolContext) => ToolResult;

export type ToolBatchEvent = Extract<StreamEvent, {
  kind: "tool_result" | "tool_execution_output" | "tool_result_available" | "tool_result_ack";
}>;

interface TurnDispatcherDeps {
  tools: ReadonlyMap<string, RuntimeTool>;
  executionAdmission: ExecutionAdmission;
  toolContext: ToolContext;
  committedTree?: AgentLoopPersistence["committedTree"];
  /** Turn-scoped signal: aborts on turn interrupt or run disposal. Governs
   *  foreground tools, which live and die within the turn. */
  signal: AbortSignal | undefined;
  /** Owner of this loop's background work: the host that outlives the turn -
   *  and, session-scoped, the runner itself. Background tools (subagent,
   *  workflow) are admitted by it, ride its kill signal, and deliver results
   *  later as notifications. Absent means this loop has no background-dispatch
   *  surface at all; there is no fallback lifetime. */
  background: BackgroundExecutionOwner | undefined;
  /** Owner of every foreground tool fiber. Closing it interrupts and awaits
   *  each one, so no foreground tool outlives the turn that started it. */
  turnScope: Scope.Scope;
  afterToolCall: AfterToolCallHook | undefined;
  onEvent: (event: ToolBatchEvent) => void;
  artifactScopeId: string;
  /** This request's tool batch bound, drawn from the loop's context admission budget. */
  outputBound: TurnOutputBound;
  /** Execution-time tool whitelist (compaction save round, budget exhaustion turn); see tool-policy.ts. */
  executionWhitelist?: ExecutionWhitelist;
  toolExecutionGate?: ToolExecutionGate;
  requestAttribution?: { resolve(requestId: string): ToolAttributionIdentity | undefined };
  /** The serving attempt's `toolResultWireBytes`, which each call's dispatch context carries. */
  toolResultWireBytes?: number;
}

interface ToolBatchResult {
  toolResults: ToolResultEntry[];
  terminate: boolean;
  suspended: boolean;
}

/** One settled call, finalized and ready for publication: output caps, recovery
 *  breadcrumbs, and the per-turn budget are already applied. The turn
 *  coordinator publishes these; nothing here emits. */
export interface SettledToolCall {
  readonly tc: ToolCall;
  readonly registrationOrdinal: number;
  readonly content: LlmToolOutputPart[];
  readonly outcome: ToolOutcome;
  /** The handler delivers completion later, so this call publishes an
   *  acknowledgement instead of a terminal result. */
  readonly deferCompletion: boolean;
  readonly details?: unknown;
  readonly nextUserContent?: readonly LlmToolOutputPart[];
  readonly recovery?: ToolOutputRecovery;
  readonly executionOutputTail?: string;
  /** `ToolResult.executionDirectory` of a call that succeeded. */
  readonly executionDirectory?: string;
  readonly toolState?: ToolResultEntry["toolState"];
  readonly checkpoint?: { readonly key: string; readonly raw: string };
}

export interface SettledToolBatch extends ToolBatchResult {
  /** One entry per settled non-suspended call, in call order. */
  readonly published: readonly SettledToolCall[];
}

/** Dispatch plus the ordered settlement primitives the masked turn coordinator
 *  drives. Each settlement method is one documented step of that order and has
 *  exactly one caller (agent-turn-settlement.ts). */
export interface TurnDispatcher {
  /** The images of the request whose calls this dispatcher runs. The attempt
   *  records the request into it, and each call's dispatch context resolves
   *  `images` ids against it. */
  readonly servedImages: ServedImages;
  /** Prepares and dispatches one tool call, returning the call as executed
   *  (name repaired, input coercions stamped) so the caller can emit the
   *  runtime event that matches what actually ran. */
  onToolUse(tc: ToolCall): ToolCall;
  /** Registers any reported call that was never dispatched and refuses
   *  calls whose input publication was dropped. Then it opens the commit gate,
   *  which releases the calls, nested ones included, that defer on the
   *  assistant commit. The caller made the assistant message durable first. */
  releaseCalls(allToolCalls: readonly ToolCall[]): Effect.Effect<void>;
  /** Withdraws every foreground call that still waits on its gate, so it never
   *  runs, and returns those calls in dispatch order. The caller owns their
   *  results; settlement never synthesizes one for them. */
  withdrawUnstarted(): readonly ToolCall[];
  /** Interrupts every retained fiber that has not settled its call yet. */
  interruptUnresolved(): Effect.Effect<void>;
  /** Awaits every retained fiber exit. Interruptible on purpose: a new ESC
   *  during this join must reach tools that were still running. */
  joinAll(): Effect.Effect<void>;
  /** Observes every retained fiber exit and every Promise settlement proof, and
   *  adopts a handler result that landed on the way out. Must run
   *  uninterruptibly: it is what proves no tool is still writing. */
  drain(): Effect.Effect<void, PersistenceWriteRefused>;
  /** Classifies the drained calls, partitions suspended ones out, synthesizes a
   *  tombstone only where no terminal result exists, and enforces the per-turn
   *  output budget. */
  collect(allToolCalls: readonly ToolCall[]): Effect.Effect<SettledToolBatch>;
}

interface ToolEntry {
  tc: ToolCall;
  /** Stable call order captured before execution can settle. */
  registrationOrdinal: number;
  /** Retained foreground fiber; null for a call with no external work of its
   *  own (policy-blocked) and for a background dispatch, which the turn scope
   *  deliberately does not own. */
  fiber: Fiber.Fiber<void, PersistenceWriteRefused> | null;
  /** Awaits real settlement of this call's external work and adopts whatever it
   *  produced. Void for a call that never started any. */
  drain: Effect.Effect<void, PersistenceWriteRefused>;
  readonly inputCommit: Effect.Effect<void, PersistenceWriteRefused>;
  /** Gives the call's one input record its input. The first input counts. */
  readonly admitInput: (input: RuntimeToolInput) => void;
  readonly closePublication?: () => void;
  result?: ToolResult;
  error?: string;
  content?: LlmToolOutputPart[];
  outcome?: ToolOutcome;
  outputRecovery?: ToolOutputRecovery;
  /** Starts when the call settles, which can be long before the sequential
   *  drain reaches this entry while an earlier call still runs. It therefore
   *  never rejects: it resolves to its exit, so a refused save waits as this
   *  turn's typed failure instead of escaping as an unhandled rejection. */
  finalization?: Promise<Exit.Exit<void, PersistenceWriteRefused>>;
  finalized?: SettledToolCall;
  attributionIdentity?: ToolAttributionIdentity;
  context?: ToolDispatchContext;
}

interface FinalizeContext {
  tools: ReadonlyMap<string, RuntimeTool>;
  executionCwd: string;
  stateDir: ProjectStateDir;
  artifactScopeId: string;
  outputBound: TurnOutputBound;
  toolContext: ToolContext;
  onEvent: (event: ToolBatchEvent) => void;
}

// ── Dispatcher ──────────────────────────────────────────────────

export function createTurnDispatcher(deps: TurnDispatcherDeps): TurnDispatcher {
  const toolStateAccess = createToolStateAccess(deps.committedTree, deps.toolContext);
  const finalizeCtx: FinalizeContext = {
    tools: deps.tools,
    executionCwd: deps.toolContext.executionCwd,
    stateDir: deps.toolContext.stateDir,
    artifactScopeId: deps.artifactScopeId,
    outputBound: deps.outputBound,
    toolContext: deps.toolContext,
    onEvent: deps.onEvent,
  };

  const servedImages = createServedImages();
  const entries: ToolEntry[] = [];
  /** Calls already dispatched during the stream, so `releaseCalls` and a
   *  repeated `onToolUse` never dispatch one twice. */
  const submittedIds = new Set<string>();
  /** A deferred call also needs the assistant append and its derived loop
   *  state. Only `releaseCalls` opens this gate. */
  const commitGate = Deferred.makeUnsafe<void>();
  /** Foreground calls whose handler has not started: awaiting input or
   *  assistant durability, in admission, or waiting for a permit. A stop
   *  withdraws them, and they never run (ARCH-SESSIONS-053). */
  const gated = new Set<ToolEntry>();
  /** Calls a stop withdrew; their turn committed a not-run result for each. */
  const withdrawn = new Set<ToolEntry>();
  const concurrencyGate = createToolConcurrencyGate(MAX_CONCURRENT_TOOLS);
  const prepareInOrder = createOrderedPreparation();
  /** The calls of the turn's assistant message, known once `releaseCalls` names them. */
  let messageCallCount = 0;

  // A failed assistant append skips releaseCalls. A background dispatch
  // outlives this scope, so it must not wait on a vanished publisher.
  const closePublication = () => { for (const entry of entries) entry.closePublication?.(); };
  Effect.runSync(Scope.addFinalizer(deps.turnScope, Effect.sync(closePublication)));

  /** A fiber exits only after its call settled, which reserves the call's
   *  private change, or once the call can no longer run. */
  async function earlierCallsEnded(entry: ToolEntry): Promise<void> {
    const earlier = entries.slice(0, entry.registrationOrdinal).filter(({ tc }) => tc.name === entry.tc.name);
    await Promise.all(earlier.flatMap(({ fiber }) => fiber ? [Effect.runPromise(Fiber.await(fiber))] : []));
  }

  // A foreground call rides the turn signal; a background call rides its
  // owner's durable signal, so a turn end does not stop it.
  function callContext(entry: ToolEntry, signal: AbortSignal | undefined): ToolDispatchContext {
    const { tc: call, attributionIdentity } = entry;
    const context: ToolDispatchContext = {
      ...deps.toolContext,
      openToolState: toolStateAccess?.(call.name),
      earlierCallsEnded: () => earlierCallsEnded(entry),
      signal,
      ...(deps.toolResultWireBytes === undefined ? {} : { toolResultWireBytes: deps.toolResultWireBytes }),
      servedImages,
      messageCallCount: () => messageCallCount,
      assistantCommitted: () => Effect.runPromise(Deferred.await(commitGate)),
      ...(attributionIdentity ? { attributionIdentity } : {}),
      onExecutionOutput: (text) => deps.onEvent({
        kind: "tool_execution_output",
        toolUseId: call.id,
        output: text,
        ...(call.modelRequestId ? { modelRequestId: call.modelRequestId } : {}),
      }),
      createNestedToolDispatchBatch: (options) => nestedBatch(options, context, concurrencyGate, deps),
    };
    return context;
  }


  /** Terminal private state of one call. The afterToolCall hook runs here,
   *  exactly once, wherever the result came from: the fiber's own completion or
   *  its settlement proof. */
  function settle(entry: ToolEntry, result: ToolResult): void {
    if (entry.result || entry.error || withdrawn.has(entry)) return;
    gated.delete(entry);
    let finalResult = result;
    if (deps.afterToolCall) {
      try { finalResult = deps.afterToolCall(entry.tc, result, entry.context ?? deps.toolContext); }
      catch (hookErr) { log.warn("afterToolCall hook threw", { tool: entry.tc.name, error: errorMessage(hookErr), errorDetail: errorDetail(hookErr) }); }
    }
    entry.result = finalResult;
    if (finalResult.suspendTurn !== true) void finalizeEntryOnce(entry, finalizeCtx);
  }

  /** Awaits the call's fiber and then its finalization, and fails with a
   *  refused save from either one. */
  function drainEntry(entry: ToolEntry, fiber: Fiber.Fiber<void, PersistenceWriteRefused>): Effect.Effect<void, PersistenceWriteRefused> {
    return Effect.gen(function* () {
      const exit = yield* Fiber.await(fiber);
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause);
        if (error instanceof PersistenceWriteRefused) yield* Effect.fail(error);
      }
      const finalization = entry.finalization;
      if (finalization) yield* Effect.flatten(Effect.promise(() => finalization));
    });
  }


  function interruptedByInput(call: ToolCall): ToolResult {
    return {
      content: `Tool '${call.name}' was interrupted because the user typed a new message. Address the user's input first.`,
      outcome: "interrupted",
    };
  }

  /** A background call the host will never run: no owner admits it, or its owner
   *  closed before the call left the admission gate. */
  function backgroundNotStarted(call: ToolCall): ToolResult {
    return {
      content: `Tool '${call.name}' was not started: the host that owns background work is no longer accepting dispatches.`,
      outcome: "interrupted",
    };
  }

  /** Commits the input that the handler runs with: the tool's own asynchronous
   *  repair finishes first, so the acknowledged record and the handler see one
   *  input. A fiber that ends before that records the model's input instead;
   *  that call never runs. */
  function commitAdmittedInput(entry: ToolEntry, prepared: PreparedToolCall): Effect.Effect<void, PersistenceWriteRefused> {
    return Effect.promise(() => prepareInOrder(prepared, deps.toolContext)).pipe(
      Effect.onExit((exit) => Effect.sync(() => entry.admitInput(Exit.isSuccess(exit) ? prepared.input : prepared.call.input))),
      Effect.andThen(entry.inputCommit),
    );
  }

  function startForeground(prepared: PreparedToolCall, entry: ToolEntry): void {
    const call = prepared.call;
    const deferred = deps.tools.get(call.name)?.deferUntilAssistantCommitted === true;

    const body = Effect.gen(function* () {
      writeToolLifecycleDiagnostic(call, "fiber-entered");
      yield* commitAdmittedInput(entry, prepared);
      if (deferred) yield* Deferred.await(commitGate);
      writeToolLifecycleDiagnostic(call, "stream-gate-released");
      if (!gated.has(entry)) return;
      if (deps.signal?.aborted === true) {
        settle(entry, interruptedByInput(call));
        return;
      }
      entry.context = callContext(entry, deps.signal);
      yield* executeDispatchedTool({
        prepared,
        context: entry.context,
        gate: concurrencyGate,
        signal: deps.signal,
        ...(deps.executionWhitelist ? { executionWhitelist: deps.executionWhitelist } : {}),
        ...(deps.toolExecutionGate ? { toolExecutionGate: deps.toolExecutionGate } : {}),
        claim: () => gated.delete(entry),
        onSettled: (result) => settle(entry, result),
      });
    }).pipe(Effect.ensuring(Effect.sync(() => writeToolLifecycleDiagnostic(call, "fiber-exited"))));

    writeToolLifecycleDiagnostic(call, "registration-started");
    gated.add(entry);
    const fiber = Effect.runSync(Effect.forkIn(body, deps.turnScope));
    entry.fiber = fiber;
    entry.drain = drainEntry(entry, fiber);
    writeToolLifecycleDiagnostic(call, "registered");
  }

  function startBackground(prepared: PreparedToolCall, entry: ToolEntry): void {
    const call = prepared.call;
    const fiber = deps.background?.run((signal) => Effect.gen(function* () {
      yield* commitAdmittedInput(entry, prepared);
      if (signal.aborted) {
        settle(entry, backgroundNotStarted(call));
        return;
      }
      entry.context = callContext(entry, signal);
      yield* executeDispatchedTool({
        prepared,
        context: entry.context,
        gate: concurrencyGate,
        signal,
        ...(deps.executionWhitelist ? { executionWhitelist: deps.executionWhitelist } : {}),
        ...(deps.toolExecutionGate ? { toolExecutionGate: deps.toolExecutionGate } : {}),
        onSettled: (result) => settle(entry, result),
      });
    })) ?? null;
    if (fiber === null) {
      entry.admitInput(call.input);
      settle(entry, backgroundNotStarted(call));
      return;
    }
    entry.drain = drainEntry(entry, fiber);
  }


  function onToolUse(tc: ToolCall): ToolCall {
    if (submittedIds.has(tc.id)) return tc;

    const prepared = prepareToolCall(tc, deps.tools, deps.executionAdmission);
    // Publish the model's call immediately: it is the model's context. Async
    // preparation finalizes repairs before policy and execution; the durable
    // input record holds the repaired input, and the result their notices.
    const call = prepared.call;

    // The stream publishes the canonical call only after this function
    // returns. Only the registered fiber waits here, never the producer.
    // Only a run that owns its conversation publishes its calls to the session
    // (ARCH-SUBSTRATE-037). A learning review replays its chat's conversation
    // and holds the writer for its audit facts alone, so no subscriber would
    // ever acknowledge its input.
    const { sessionEventWriter, sessionId, conversationId } = deps.toolContext;
    const receipt = sessionEventWriter && sessionId && conversationId ? registerToolInput(sessionEventWriter, sessionId, call) : undefined;
    const entry: ToolEntry = {
      tc: call, registrationOrdinal: entries.length, fiber: null, drain: Effect.void,
      inputCommit: receipt ? Effect.promise(() => receipt.committed).pipe(
        Effect.flatMap((error) => error ? Effect.fail(error) : Effect.void),
      ) : Effect.void,
      admitInput: receipt?.admit ?? (() => {}),
      closePublication: receipt?.close,
      attributionIdentity: call.modelRequestId ? deps.requestAttribution?.resolve(call.modelRequestId) : undefined,
    };
    entries.push(entry);
    submittedIds.add(call.id);
    const refusal = deps.toolContext.refuseAfterHandoff?.(call);
    if (refusal) { entry.admitInput(call.input); settle(entry, refusal); }
    else if (runtimeToolExecution(prepared.tool).mode === "background") startBackground(prepared, entry);
    else startForeground(prepared, entry);
    return call;
  }

  function unresolvedFibers(): Fiber.Fiber<void, PersistenceWriteRefused>[] {
    return entries.flatMap((entry) => entry.result || entry.error || !entry.fiber ? [] : [entry.fiber]);
  }

  return {
    servedImages,
    onToolUse,

    releaseCalls(allToolCalls: readonly ToolCall[]): Effect.Effect<void> {
      return Effect.gen(function* () {
        messageCallCount = allToolCalls.length;
        for (const tc of allToolCalls) {
          if (!submittedIds.has(tc.id)) onToolUse(tc);
        }
        closePublication();
        yield* Deferred.succeed(commitGate, undefined);
      });
    },

    withdrawUnstarted(): readonly ToolCall[] {
      for (const entry of gated) withdrawn.add(entry);
      gated.clear();
      return [...withdrawn].map((entry) => entry.tc);
    },

    interruptUnresolved(): Effect.Effect<void> {
      return Effect.suspend(() => Fiber.interruptAll(unresolvedFibers()));
    },

    joinAll(): Effect.Effect<void> {
      return Effect.suspend(() => Fiber.awaitAll(entries.flatMap((entry) => entry.fiber ? [entry.fiber] : []))).pipe(Effect.asVoid);
    },

    drain(): Effect.Effect<void, PersistenceWriteRefused> {
      // Even an interrupted fiber owes its receipt. Join every sibling's
      // finalization before surfacing the first refusal.
      return Effect.gen(function* () {
        const exits = yield* Effect.forEach(entries, (entry) => Effect.exit(Effect.andThen(entry.inputCommit, entry.drain)));
        const failure = exits.find(Exit.isFailure);
        if (failure) return yield* failure;
      });
    },

    collect(allToolCalls: readonly ToolCall[]): Effect.Effect<SettledToolBatch> {
      return Effect.suspend(() => Effect.promise(() => collectSettledBatch(entries, allToolCalls, finalizeCtx)));
    },
  };
}

type NestedBatchOptions = Parameters<ToolDispatchContext["createNestedToolDispatchBatch"]>[0];

function nestedBatch({ own, ...options }: NestedBatchOptions, outer: ToolDispatchContext, gate: ToolConcurrencyGate, { executionWhitelist, toolExecutionGate, executionAdmission }: Pick<TurnDispatcherDeps, "executionWhitelist" | "toolExecutionGate" | "executionAdmission">): NestedToolDispatchBatch {
  const context = own ? { ...outer, ...own } : outer;
  return createNestedToolDispatchBatch({
    ...options, context, gate, executionAdmission,
    publisher: createNestedToolFactPublisher(context),
    ...(executionWhitelist ? { executionWhitelist } : {}),
    ...(toolExecutionGate ? { toolExecutionGate } : {}),
  });
}

/** Dispatches for a script that a planned replacement saved (ARCH-TOOLS-090). The turn of its call ended with an earlier
 *  build, so its calls run beside this loop's turns, with the tools of a plan of their own and a gate of their own. */
export function createSavedWorkDispatch({ surface, toolContext }: { readonly surface: RequestToolSurfaceOwner; readonly toolContext: ToolContext }): SavedWorkDispatch {
  return {
    async tool(module) {
      const { tools, executionAdmission, capabilities, moduleSnapshot, usableToolNames, unavailableToolNames } = await surface.planSavedWork();
      const [tool] = [...tools.values()].flatMap((candidate) => candidate.savedWork?.module === module ? [{ ...candidate, savedWork: candidate.savedWork }] : []);
      return tool && { tool, context: ({ toolUseId, modelRequestId }) => {
        const gate = createToolConcurrencyGate(MAX_CONCURRENT_TOOLS);
        const toolExecutionGate = toolExecutionGateOf(moduleSnapshot);
        const context: ToolDispatchContext = {
          ...toolContext, capabilities, availableTools: usableToolNames, unavailableTools: unavailableToolNames,
          // The script ends by its own stop, never with a turn of this loop.
          signal: undefined,
          toolUseId, modelRequestId,
          servedImages: createServedImages(),
          assistantCommitted: () => Promise.resolve(),
          createNestedToolDispatchBatch: (options) => nestedBatch(options, context, gate, { executionAdmission, ...(toolExecutionGate ? { toolExecutionGate } : {}) }),
        };
        return context;
      } };
    },
  };
}

// ── Result finalization ─────────────────────────────────────────

// Split text/image parts: limitOutput's 30KB cap applies to text only; images
// pass through atomically. Image parts that originally interleaved with text
// surface after the (possibly truncated) text; acceptable because the cap only
// fires on heavy text output and image-bearing tool_results are uncommon.
async function finalizeEntry(entry: ToolEntry, ctx: FinalizeContext): Promise<void> {
  if (entry.content) return;
  if (!entry.result) {
    entry.content = toTextParts(redactSecrets(`Tool '${entry.tc.name}' failed: ${entry.error ?? "unknown error"}.`));
    entry.outcome = "error";
    return;
  }
  const raw = entry.result.content;
  let textInput: string;
  const imageParts: LlmToolOutputPart[] = [];
  if (typeof raw === "string") {
    textInput = raw;
  } else {
    const textChunks: string[] = [];
    for (const part of raw) {
      switch (part.type) {
        case "text":
          textChunks.push(part.text);
          break;
        case "image":
          imageParts.push(part);
          break;
        default:
          return assertNever(part);
      }
    }
    textInput = textChunks.join("\n");
  }
  const tool = ctx.tools.get(entry.tc.name);
  const uncapped = tool?.uncappedOutput === true || tool?.boundsOwnOutput === true;
  const limited = await limitOutput({
    content: textInput,
    fullContent: entry.result.fullContent,
    retainedFullContent: entry.result.retainedFullContent,
    ...(uncapped ? { maxBytes: Number.POSITIVE_INFINITY } : {}),
    executionCwd: ctx.executionCwd,
    stateDir: ctx.stateDir,
    artifactScopeId: ctx.artifactScopeId,
    toolName: entry.tc.name,
    ...(ctx.toolContext.capabilities ? { capabilities: ctx.toolContext.capabilities } : {}),
  });
  if (limited.truncated) {
    entry.outputRecovery = createToolOutputRecovery(entry.result.retainedFullContent ?? measureOriginalContent(entry.result.fullContent ?? textInput), limited);
  }
  entry.content = [
    { type: "text", text: redactSecrets(limited.text) },
    ...imageParts,
  ];
  entry.outcome = entry.result.outcome;
}

/** Finalizes and checkpoints one call at most once. A refused save is a
 *  failed exit; any other error is a defect of the turn that awaits it. */
function finalizeEntryOnce(entry: ToolEntry, ctx: FinalizeContext): Promise<Exit.Exit<void, PersistenceWriteRefused>> {
  entry.finalization ??= finalizeAndCheckpoint(entry, ctx).then(
    () => Exit.void,
    (error: unknown) => error instanceof PersistenceWriteRefused ? Exit.fail(error) : Exit.die(error),
  );
  return entry.finalization;
}

async function finalizeAndCheckpoint(entry: ToolEntry, ctx: FinalizeContext): Promise<void> {
  const staged = entry.result?.reserveToolState ? await stageToolState(entry.result, ctx.toolContext.sessionEventWriter) : undefined;
  if (staged) entry.result = staged.result;
  await finalizeEntry(entry, ctx);
  const { content, imageCalls } = boundFinalizedContent(finalizedContent(entry), entry.result?.imageCalls);
  const outcome = entry.outcome ?? "error";
  const details = entry.result?.details == null
    ? undefined
    : boundCanonicalDetails(redactDeep(entry.result.details));
  // Added after the bound, which can replace the other details with a preview.
  const canonicalDetails = imageCalls === undefined ? details : { ...asRecord(details), imageCalls };
  const executionOutputTail = entry.result?.executionOutputTail === undefined
    ? undefined
    : redactSecrets(entry.result.executionOutputTail);
  const executionDirectory = outcome === "ok" ? entry.result?.executionDirectory : undefined;
  let finalized: SettledToolCall = {
    tc: entry.tc,
    registrationOrdinal: entry.registrationOrdinal,
    content,
    outcome,
    deferCompletion: entry.result?.deferCompletion === true,
    ...(canonicalDetails !== undefined ? { details: canonicalDetails } : {}),
    ...(entry.result?.nextUserContent ? { nextUserContent: entry.result.nextUserContent } : {}),
    ...(entry.outputRecovery ? { recovery: entry.outputRecovery } : {}),
    ...(executionOutputTail !== undefined ? { executionOutputTail } : {}),
    ...(executionDirectory !== undefined ? { executionDirectory } : {}),
    ...(staged?.toolState ? { toolState: staged.toolState } : {}),
  };
  if (finalized.deferCompletion) {
    entry.finalized = finalized;
    return;
  }
  const conversationId = ctx.toolContext.conversationId;
  if (!conversationId || !ctx.toolContext.flushCanonicalMessages) {
    entry.finalized = finalized;
    return;
  }
  const checkpoint = {
    conversationId,
    toolUseId: finalized.tc.id,
    toolName: finalized.tc.name,
    budgetExempt: budgetExempt(ctx.tools.get(finalized.tc.name), ctx.outputBound),
    turnBudgetChars: ctx.outputBound.chars,
    registrationOrdinal: entry.registrationOrdinal,
    content: finalized.content,
    outcome: finalized.outcome,
    ...(finalized.details != null ? { details: finalized.details } : {}),
    ...(finalized.tc.modelRequestId ? { modelRequestId: finalized.tc.modelRequestId } : {}),
    ...(ctx.toolContext.parentToolUseId ? { parentToolUseId: ctx.toolContext.parentToolUseId } : {}),
    ...finalized.recovery,
    ...(finalized.executionOutputTail !== undefined ? { executionOutputTail: finalized.executionOutputTail } : {}),
    ...(finalized.executionDirectory !== undefined ? { executionDirectory: finalized.executionDirectory } : {}),
    ...(finalized.toolState ? { toolState: finalized.toolState } : {}),
  };
  const checkpointed = await checkpointFinalizedToolResult(ctx.toolContext.sessionEventWriter, checkpoint).catch((error: unknown) => {
    if (error instanceof PersistenceWriteRefused && asRecord(finalized.details)?.mutationEvidence) error.stage = "final-result";
    throw error;
  });
  if (checkpointed) {
    finalized = {
      ...finalized,
      checkpoint: checkpointed,
    };
    ctx.onEvent({
      kind: "tool_result_available",
      toolUseId: finalized.tc.id,
      content: finalized.content,
      outcome: finalized.outcome,
      ...(finalized.details != null ? { details: finalized.details } : {}),
      ...finalized.recovery,
      ...(finalized.executionOutputTail !== undefined ? { executionOutputTail: finalized.executionOutputTail } : {}),
    });
  }
  entry.finalized = finalized;
}

/** A call the turn observed whose handler never produced any terminal result:
 *  the interrupt landed before it answered. */
function interruptedTombstone(call: ToolCall): ToolResult {
  return { content: interruptedToolText(call.name), outcome: "interrupted" };
}

// content and outcome are set together by finalizeEntry, which runs before any
// read. A missing content here is a producer defect, so surface it loudly
// rather than fabricating an empty result.
function finalizedContent(entry: ToolEntry): LlmToolOutputPart[] {
  if (!entry.content) throw new Error(`tool result for ${entry.tc.id} collected before content was finalized`);
  return entry.content;
}

function finalizedCall(entry: ToolEntry): SettledToolCall {
  if (!entry.finalized) throw new Error(`tool result for ${entry.tc.id} collected before the call was finalized`);
  return entry.finalized;
}

async function collectSettledBatch(
  entries: readonly ToolEntry[],
  allToolCalls: readonly ToolCall[],
  ctx: FinalizeContext,
): Promise<SettledToolBatch> {
  const entryById = new Map(entries.map((entry) => [entry.tc.id, entry]));
  const results: ToolResultEntry[] = [];
  const published: SettledToolCall[] = [];
  let suspended = false;

  // Canonical order is call order. A suspended call is the only one that gets
  // neither a canonical result nor a projection: it stays available to the
  // resume path, while its siblings keep theirs.
  for (const tc of allToolCalls) {
    const entry = entryById.get(tc.id);
    if (!entry) throw new Error(`tool call ${tc.id} was never dispatched before settlement`);
    if (entry.result?.suspendTurn === true) {
      suspended = true;
      continue;
    }
    if (!entry.result && !entry.error) entry.result = interruptedTombstone(entry.tc);
    // drain() already failed the turn on every refusal of a settled call, so
    // only a tombstone finalized here can fail, and that is a defect.
    const finalization = await finalizeEntryOnce(entry, ctx);
    if (Exit.isFailure(finalization)) throw Cause.squash(finalization.cause);
    const finalized = finalizedCall(entry);
    results.push({
      toolUseId: tc.id, content: finalized.content, outcome: finalized.outcome,
      ...(finalized.executionDirectory !== undefined ? { executionDirectory: finalized.executionDirectory } : {}),
      ...(finalized.toolState ? { toolState: finalized.toolState } : {}),
    });
    published.push(finalized);
  }

  return {
    toolResults: await applyTurnBudget(results, entryById, ctx),
    terminate: shouldTerminateToolBatch(allToolCalls.map((tc) => {
      const entry = entryById.get(tc.id);
      if (!entry?.result) return { name: tc.name, outcome: "error" as const };
      return { name: tc.name, outcome: entry.result.outcome, terminate: entry.result.terminate };
    })),
    suspended,
    published,
  };
}

/** Uncapped tools carry author-bounded definition text that a preview would
 *  corrupt. Reads stay whole while the fixed share binds, so a persisted
 *  result read back cannot persist again. */
function budgetExempt(tool: RuntimeTool | undefined, bound: TurnOutputBound): boolean {
  return tool?.uncappedOutput === true || (bound.readsExempt && tool?.action === "file_read");
}

// Aggregate per-turn budget: a batch of individually capped results can still
// land tens of thousands of tokens in one hop. Replace the largest results with
// preview-pointer blocks until the batch fits. The published projections carry
// the full capped text; only the conversation (what every later model call
// re-reads) gets the preview.
async function applyTurnBudget(
  results: ToolResultEntry[],
  entryById: ReadonlyMap<string, ToolEntry>,
  ctx: FinalizeContext,
): Promise<ToolResultEntry[]> {
  const budgetEntries: TurnBudgetEntry[] = results.map((result) => {
    const entry = entryById.get(result.toolUseId);
    return {
      toolUseId: result.toolUseId,
      toolName: entry?.tc.name ?? "tool",
      exempt: budgetExempt(entry ? ctx.tools.get(entry.tc.name) : undefined, ctx.outputBound),
      content: result.content,
      ...(entry?.outputRecovery?.fullContentPath ? { fullContentPath: entry.outputRecovery.fullContentPath } : {}),
    };
  });
  const replacements = await enforceTurnBudget(budgetEntries, {
    budgetChars: ctx.outputBound.chars,
    executionCwd: ctx.executionCwd,
    stateDir: ctx.stateDir,
    artifactScopeId: ctx.artifactScopeId,
    ...(ctx.toolContext.capabilities ? { capabilities: ctx.toolContext.capabilities } : {}),
  });
  const replacementById = new Map(replacements.map((r) => [r.toolUseId, r.content]));
  if (replacements.length > 0) log.info("turn tool-output budget enforced", { replaced: replacementById.size, batchSize: results.length, budgetChars: ctx.outputBound.chars, readsExempt: ctx.outputBound.readsExempt });
  const admitted = results.map((result) => {
    const content = replacementById.get(result.toolUseId);
    return content ? { ...result, content } : result;
  });
  ctx.outputBound.admit(admitted.reduce((sum, result) => sum + textChars(result.content), 0));
  return admitted;
}