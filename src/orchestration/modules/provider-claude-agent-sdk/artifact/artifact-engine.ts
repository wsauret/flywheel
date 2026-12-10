import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { query, type CanUseTool, type HookCallback, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { Effect } from "effect";
import { DebugLog } from "../../../../infra/diagnostics/debug-log.js";
import { ownedClaudeProcess, type OwnedClaudeProcess } from "../../../../infra/providers/claude-engine-process.js";
import { awaitWithAbortSignal } from "../../../../infra/timing/abort.js";
import { QuotaExhaustedError } from "../../../agent-runtime/llm/errors.js";
import { usageReports, type UsageReports, type UsageReportsConfig } from "../bridge/extra-usage-guard.js";
import { artifactEnvironment } from "../engine/cli-environment.js";
import { configDirFiles, privateLoginSettings, stopQuery, type QueryFunction, type QueryLauncherConfig, type StopFiles } from "../engine/query-launcher.js";
import { refreshStopHold } from "../names.js";
import { classifySdkMessage, cliFailure, type CliErrorReport, type QuotaMark } from "../query/sdk-events.js";
import { ArtifactLoginHeld, listedLiveVersion, savedPage, type ArtifactReply, type ArtifactToolCall } from "./artifact-results.js";

// The artifact engine is a named engine exception of ARCH-PROVIDERS-006 (ARCH-PROVIDERS-094): the boundary rule
// `agent-sdk-values-are-quarantined` of scripts/check-boundaries.ts lists this file as one of the engine launchers.

/** A run's fixed time for the engine's start and its final reply, and its time for each turn beside that. */
const RUN_BASE_MS = 120_000;
const RUN_PER_TURN_MS = 15_000;

/** Where a publish goes: a new artifact, or a new version of the artifact at `url` over its live version `over`. */
type PublishTarget = { readonly url?: never; readonly over?: never } | { readonly url: string; readonly over: string };

/** One artifact action that one engine serves. */
export type ArtifactAction =
  /** Publishes the page at `pagePath` as a new private artifact, or as a new version of the artifact at `url`. A
   *  publish to a url first lists the artifact's versions, and publishes only when the live version is `over`, the
   *  version that the chat last published or fetched. */
  | { readonly kind: "publish"; readonly pagePath: string } & PublishTarget
  /** Lists the versions of the artifact at `url`. */
  | { readonly kind: "versions"; readonly url: string }
  /** Reads the page of the version `version` of the artifact at `url`, and saves it at `livePath`. */
  | { readonly kind: "fetch"; readonly url: string; readonly version: string; readonly livePath: string }
  /** Reads every comment thread of the artifact at `url`, or, with `threadIds`, each of those threads on its own. */
  | { readonly kind: "comments"; readonly url: string; readonly threadIds?: readonly string[] }
  /** Posts each reply, and resolves its thread where the reply asks for it. */
  | { readonly kind: "respond"; readonly url: string; readonly replies: readonly ArtifactReply[] };

/** An action as the engine runs it: a publish names the page's copy in the engine's private folder. */
type PlacedAction = Exclude<ArtifactAction, { readonly kind: "publish" }> | { readonly kind: "publish"; readonly pageFile: string } & PublishTarget;

type ToolInput = ArtifactToolCall["input"];

/** The usage guard of a run's login (PI-MODEL-078), as the chat route's bridge configures it, without the run's id. */
export type ArtifactUsageGuard = Omit<UsageReportsConfig, "sessionId">;

/** The engine tools that each action may use. A publish also gets the engine's file reader, which the engine's
 *  publish needs to read the page. The engine offers ArtifactComments only beside Artifact, so a comments action
 *  names both; the run's gate still refuses every call that the action did not plan, an Artifact call included. */
const ACTION_TOOLS = {
  publish: ["Artifact", "Read"],
  versions: ["Artifact"],
  fetch: ["Artifact"],
  comments: ["Artifact", "ArtifactComments"],
  respond: ["Artifact", "ArtifactComments"],
} satisfies { readonly [Kind in ArtifactAction["kind"]]: readonly string[] };

/** One call that an action plans. A call with `over` runs only when the version list before it names `over` as the
 *  artifact's live version. */
interface PlannedCall {
  readonly name: string;
  readonly input: ToolInput;
  readonly over?: string;
}

/** The calls that one action plans, in order. A publish with a url lists the artifact's versions, and then sends a
 *  new version over the live one (`force`, because this engine has not read the live page), which the gate lets run
 *  only when the list names `over` as live. A comments read returns every thread in its structured result, while its
 *  text, which alone holds the comments' words, can leave threads out at its size cap; the artifact tool reads such
 *  threads in a later action, one call per thread (`threadIds`). */
function plannedCalls(action: PlacedAction): readonly PlannedCall[] {
  if (action.kind === "publish") {
    if (action.url === undefined) return [{ name: "Artifact", input: { action: "publish", file_path: action.pageFile } }];
    const { pageFile, url, over } = action;
    return [
      { name: "Artifact", input: { action: "list", url } },
      { name: "Artifact", input: { action: "publish", file_path: pageFile, url, force: true }, over },
    ];
  }
  if (action.kind === "versions") return [{ name: "Artifact", input: { action: "list", url: action.url } }];
  if (action.kind === "fetch") return [{ name: "Artifact", input: { action: "read", url: action.url, version: action.version } }];
  if (action.kind === "comments") {
    const { url, threadIds } = action;
    if (threadIds === undefined) return [{ name: "ArtifactComments", input: { action: "read", url } }];
    return threadIds.map((threadId) => ({ name: "ArtifactComments", input: { action: "read", url, thread_id: threadId } }));
  }
  return action.replies.flatMap((reply) => [
    { name: "ArtifactComments", input: { action: "reply", url: action.url, thread_id: reply.threadId, text: reply.text } },
    ...(reply.resolve ? [{ name: "ArtifactComments", input: { action: "resolve", url: action.url, thread_id: reply.threadId } }] : []),
  ]);
}

/** The fixed prompt of one action, which names each exact tool call and its input. */
export function artifactPrompt(action: PlacedAction): string {
  const lines = plannedCalls(action).map((call, index) => `${index + 1}. ${call.name} ${JSON.stringify(call.input)}`);
  return `Make these tool calls in this order, each exactly once, with exactly the input shown:\n${lines.join("\n")}\nDo not call any other tool, and do not change any input. When the calls are done, reply with the single word done.`;
}

function sameInput(planned: ToolInput, input: ToolInput): boolean {
  const keys = Object.keys(input);
  return keys.length === Object.keys(planned).length && keys.every((key) => input[key] === planned[key]);
}

/**
 * The admission of one run's tool calls. The engine runs some artifact calls, such as a read or a resolve, without
 * asking `canUseTool`, so the run's PreToolUse hook, which hears every call, is the gate. It admits each planned call
 * once, in order, with exactly its planned input, and before a publish the reads of the page's copy that the publish
 * needs. A call with `over` waits for the result of the version list before it, which the run's reader settles, and
 * runs only when that list names `over` as live. Comment text is a viewer's content, which reaches the engine's model
 * in a read's result, so no call that such text asks for runs, and neither does a second publish. Once the run's
 * reader ended, no call runs.
 */
function callLedger(action: PlacedAction) {
  const planned = plannedCalls(action);
  let next = 0;
  let closed = false;
  /** Each admitted call's planned index; a read of the page's copy has none. */
  const admitted = new Map<string, number | undefined>();
  const results = planned.map(() => Promise.withResolvers<ArtifactToolCall | undefined>());
  return {
    /** Admits the call `id`, or answers why it may not run. */
    async admit(id: string, name: string, input: ToolInput): Promise<string | undefined> {
      if (closed) return "The run has ended.";
      const call = planned[next];
      if (action.kind === "publish" && call?.input["action"] === "publish" && name === "Read" && input["file_path"] === action.pageFile) {
        admitted.set(id, undefined);
        return undefined;
      }
      if (call === undefined) return "Every call that the prompt names has run. Reply with the single word done.";
      if (call.name !== name || !sameInput(call.input, input)) return `The next call must be ${call.name} with exactly this input: ${JSON.stringify(call.input)}`;
      const index = next;
      next += 1;
      if (call.over !== undefined) {
        // The engine runs one call at a time, so the list's result is on its way to the reader, or already there.
        const list = await results[index - 1]?.promise;
        if (closed) return "The run has ended.";
        if (list === undefined || listedLiveVersion(list.result) !== call.over) return "The artifact's live version is not the one that this publish may replace, so it may not run. Reply with the single word done.";
      }
      admitted.set(id, index);
      return undefined;
    },
    admitted: (id: string): boolean => admitted.has(id),
    /** Takes the result of the admitted call `id` from the run's reader. */
    settle(id: string, call: ArtifactToolCall): void {
      const index = admitted.get(id);
      if (index !== undefined) results[index]?.resolve(call);
    },
    /** Whether any call ran, or may have run: an admitted call can run before its result reaches the reader. */
    ranAny: (): boolean => admitted.size > 0,
    close(): void {
      closed = true;
      for (const result of results) result.resolve(undefined);
    },
  };
}

/** The turns that one action may take: one per tool call, one for the final reply, and one to spare. */
function maxTurns(action: PlacedAction): number {
  return plannedCalls(action).length + (action.kind === "publish" ? 1 : 0) + 2;
}

/** How long one action may run, from the engine's start to its result. */
function runDeadlineMs(action: PlacedAction): number {
  return RUN_BASE_MS + RUN_PER_TURN_MS * maxTurns(action);
}

/**
 * Runs one artifact action on the Claude login of `config` (ARCH-PROVIDERS-094) and answers the calls of the action's
 * tools that the engine made, in order, with their tool results. The engine is the shipped engine on the
 * Haiku model, with a private copy of the login's settings (`artifactEnvironment`), in a private folder that holds
 * only the page that it publishes, with only the action's tools, and with the fixed prompt of `artifactPrompt`. Its
 * PreToolUse hook runs only the calls that `callLedger` admits, without a prompt to a person. Flywheel reads the result
 * from the engine's tool results, never from the model's text. A fetch copies the page that its read saved in the
 * engine's private folder to the action's `livePath` before the folder is removed.
 *
 * The engine's usage reports pass the login's extra-usage guard (`usage`, bridge rule 14): a report that stops the
 * login ends the run with the stop's error, which holds the login. A service refusal before any call is the chat
 * route's error (`cliFailure`), so a spent plan limit marks the login's row until its reset. A quota error of a run
 * that ran no call rejects as `ArtifactLoginHeld`, so the action can move on to another login. The engine stops by bridge rule 3 (`stopQuery`),
 * and its folder is removed after that. `signal` and `runDeadlineMs` bound the run, also while the engine stops: an
 * abort rejects with the abort's reason, and the deadline rejects with a TimeoutError. Rejects when the page cannot be
 * copied, when a fetch's saved page cannot be kept, when the engine ends with an error before it made a call, or when it
 * ends before its result. Each engine records one `provider.claude_sdk.artifact.stopped` record with ids, counts, and durations only.
 */
export async function runArtifactEngine(config: QueryLauncherConfig, usage: ArtifactUsageGuard, action: ArtifactAction, signal: AbortSignal, sdkQuery: QueryFunction = query, files: StopFiles = configDirFiles(config)): Promise<readonly ArtifactToolCall[]> {
  signal.throwIfAborted();
  const startedAt = performance.now();
  const settings = privateLoginSettings(config, "artifact-");
  const workDir = join(settings.dir, "page");
  let placed: PlacedAction;
  try {
    mkdirSync(workDir);
    if (action.kind === "publish") {
      // The page keeps its own name, which the engine gives a new artifact as its title when the page names none.
      const pageFile = join(workDir, basename(action.pagePath));
      copyFileSync(action.pagePath, pageFile);
      placed = action.url === undefined ? { kind: "publish", pageFile } : { kind: "publish", pageFile, url: action.url, over: action.over };
    } else {
      placed = action;
    }
  } catch (error) {
    settings.remove();
    throw error;
  }
  const tools = ACTION_TOOLS[action.kind];
  const ledger = callLedger(placed);
  const owned = ownedClaudeProcess(config.launcher, () => {}, refreshStopHold(config.configDir));
  const sessionId = randomUUID();
  const released = Promise.withResolvers<undefined>();
  const gate: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const refusal = await ledger.admit(input.tool_use_id, input.tool_name, toolInput(input.tool_input));
    return refusal === undefined ? {} : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refusal } };
  };
  // A call that the engine asks about passed the gate first.
  const canUseTool: CanUseTool = async (_name, input, { toolUseID }) => ledger.admitted(toolUseID)
    ? { behavior: "allow", updatedInput: input }
    : { behavior: "deny", message: "Only the calls that the prompt names may run, with exactly the input that it shows." };
  const started = sdkQuery({ prompt: oneMessage(artifactPrompt(placed), released.promise), options: {
    cwd: workDir,
    env: artifactEnvironment(config, settings.dir),
    model: "haiku",
    pathToClaudeCodeExecutable: config.enginePath,
    spawnClaudeCodeProcess: owned.spawn,
    tools: [...tools],
    hooks: { PreToolUse: [{ hooks: [gate] }] },
    canUseTool,
    permissionMode: "default",
    settingSources: [],
    strictMcpConfig: true,
    persistSession: false,
    maxTurns: maxTurns(placed),
    extraArgs: { "project-config-root": settings.dir },
    sessionId,
  } });
  const deadline = AbortSignal.timeout(runDeadlineMs(placed));
  const bound = AbortSignal.any([signal, deadline]);
  const reading = readToolCalls(started, ledger, usageReports({ ...usage, sessionId }), usage.markQuotaExhausted);
  let outcome = await awaitWithAbortSignal(reading.calls, bound).then(
    (calls) => ({ ended: "result" as const, calls }),
    (error: unknown) => ({ ended: signal.aborted ? "aborted" as const : deadline.aborted ? "deadline" as const : "failed" as const, error }),
  );
  ledger.close();
  if (outcome.ended === "result" && action.kind === "fetch") {
    try {
      keepSavedPage(outcome.calls, action.livePath);
    } catch (error) {
      outcome = { ended: "failed", error };
    }
  }
  const stopped = stopEngine({ interrupt: () => started.interrupt(), close: () => { released.resolve(undefined); started.close(); } }, owned, sessionId, files, !reading.resultSeen()).then((stop) => {
    const settingsRemoved = settings.remove();
    const unclean = "stopFailed" in stop || stop.terminated || !stop.settled || !settingsRemoved;
    DebugLog.record({ type: "provider.claude_sdk.artifact.stopped", notable: unclean, payload: {
      sessionId, action: action.kind, ended: outcome.ended, durationMs: Math.round(performance.now() - startedAt),
      toolCalls: (outcome.ended === "result" ? outcome.calls : reading.seen()).length, ...stop, settingsRemoved,
    } });
  });
  // The stop waits for a token refresh of the login, so the run ends at its abort or its deadline also while it waits.
  if (!bound.aborted) await awaitWithAbortSignal(stopped, bound).catch(() => undefined);
  signal.throwIfAborted();
  if (!("error" in outcome)) return outcome.calls;
  if (outcome.ended === "deadline") throw new DOMException(`The artifact engine did not finish within ${runDeadlineMs(placed) / 1000} seconds.`, "TimeoutError");
  // The ledger is closed and the engine stopped, so no call of this run can still run.
  if (outcome.error instanceof QuotaExhaustedError && !ledger.ranAny()) throw new ArtifactLoginHeld(`This Claude sign-in cannot serve the action now: ${outcome.error.message}`, { cause: outcome.error });
  throw outcome.error;
}

/** A prompt of one user message that stays open until `released` settles, so the engine's input stays open through
 *  the stop procedure, which waits for a token refresh before it closes the input (bridge rule 3). */
function oneMessage(text: string, released: Promise<undefined>): AsyncIterable<SDKUserMessage> {
  return {
    async *[Symbol.asyncIterator]() {
      yield { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
      await released;
    },
  };
}

/** Copies the page that a fetch's version read saved in the engine's private folder to `livePath`, before that folder
 *  is removed. The file must have the size that the read's structured result reports. */
function keepSavedPage(calls: readonly ArtifactToolCall[], livePath: string): void {
  const saved = savedPage(calls);
  if (statSync(saved.path).size !== saved.bytes) throw new Error("The page that the engine saved does not have the size that its read reports.");
  try {
    mkdirSync(dirname(livePath), { recursive: true });
    copyFileSync(saved.path, livePath);
  } catch (error) {
    throw new Error(`The page could not be written to ${livePath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

/** Reads the engine's messages up to its result, pairs each call that the ledger admitted with its tool result, gives
 *  the ledger that result, and passes each usage report and the result to the login's usage guard. A report that stops the login rejects with
 *  the stop's error. A stop that the result decides (no report came) holds the login after work that is done, so the
 *  calls still return. A result that is an error before any call rejects: a request that the service refused gets the
 *  chat route's error, which marks a spent plan limit through `markQuotaExhausted`. The reader never returns the
 *  iterator early, because that return would end the engine before the stop procedure. */
function readToolCalls(started: AsyncIterable<SDKMessage>, ledger: Pick<ReturnType<typeof callLedger>, "admitted" | "settle">, usage: UsageReports, markQuotaExhausted: QuotaMark) {
  const calls: ArtifactToolCall[] = [];
  let resultSeen = false;
  const read = async (): Promise<readonly ArtifactToolCall[]> => {
    const iterator = started[Symbol.asyncIterator]();
    const requested = new Map<string, Pick<ArtifactToolCall, "name" | "input">>();
    let report: CliErrorReport | undefined;
    for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
      const message = next.value;
      if (message.type === "rate_limit_event") {
        const stop = usage.read(classifySdkMessage(message));
        if (stop !== undefined) throw stop.error;
      } else if (message.type === "assistant") {
        const sorted = classifySdkMessage(message);
        if (sorted.kind === "cli-error") report = sorted.report;
        else usage.served();
        for (const block of message.message.content) {
          if (block.type === "tool_use") requested.set(block.id, { name: block.name, input: toolInput(block.input) });
        }
      } else if (message.type === "user" && message.tool_use_result !== undefined) {
        const block = toolResult(message);
        const call = block === undefined ? undefined : requested.get(block.tool_use_id);
        if (block !== undefined && call !== undefined && ledger.admitted(block.tool_use_id)) {
          const answered = { ...call, result: message.tool_use_result, text: resultText(block.content) };
          calls.push(answered);
          ledger.settle(block.tool_use_id, answered);
        }
      } else if (message.type === "result") {
        resultSeen = true;
        const ended = classifySdkMessage(message);
        usage.read(ended);
        if (!message.is_error || calls.length > 0) return calls;
        // A success that is an error is a request that the service refused; any other end is the engine's own.
        if (message.subtype === "success" && ended.kind === "turn-result") throw cliFailure(report, ended.result, markQuotaExhausted, usage.limitRejection);
        throw new Error(`The artifact engine ended with ${message.subtype} before it made a call.`);
      }
    }
    throw new Error("The artifact engine ended before its result.");
  };
  return { calls: read(), resultSeen: () => resultSeen, seen: (): readonly ArtifactToolCall[] => calls };
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- boundary: the tool input that the engine reports
function toolInput(input: unknown): ToolInput {
  return typeof input === "object" && input !== null && !Array.isArray(input) ? Object.fromEntries(Object.entries(input)) : {};
}

type ToolResultBlock = Extract<Exclude<SDKUserMessage["message"]["content"], string>[number], { readonly type: "tool_result" }>;

/** The tool result that a user message carries. */
function toolResult(message: SDKUserMessage): ToolResultBlock | undefined {
  const { content } = message.message;
  if (typeof content === "string") return undefined;
  for (const block of content) if (block.type === "tool_result") return block;
  return undefined;
}

/** The text of a tool result: the engine gives it as one string, and the message format also allows text blocks. */
function resultText(content: ToolResultBlock["content"]): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n");
}

/** Stops the engine by bridge rule 3 and closes its launch scope. It never rejects: it runs past the answer. */
async function stopEngine(started: Pick<Query, "interrupt" | "close">, owned: OwnedClaudeProcess, sessionId: string, files: StopFiles, turnActive: boolean) {
  try {
    const stop = await Effect.runPromise(stopQuery(started, owned, sessionId, files, turnActive));
    const closure = await owned.close();
    return { ...stop, settled: closure.settled };
  } catch (error) {
    return { stopFailed: error instanceof Error ? error.name : typeof error };
  }
}
