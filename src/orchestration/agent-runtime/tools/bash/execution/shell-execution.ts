/**
 * How one shell command runs: as a managed process of the session registry,
 * which its tool call can hold until it settles or transfer to the background.
 * The managed command owns its output streams and spool through settlement,
 * lands a private copy's edits through the command's landing hook once it
 * exits, and the result is assembled from both.
 */
import { unlink } from "node:fs/promises";
import { join } from "node:path";

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js";
import { uniqueId } from "../../../../../infra/substrate/facts/unique-id.js";
import { Log } from "../../../../../infra/diagnostics/log.js";
import type { CommandRegistry } from "../../../../session/control/background-work/background-work.js";
import type { ForegroundBashReleaseReason } from "../../../../session/control/background-work/foreground-bash-hold.js";
import { interruptedForegroundResult, rankForegroundLines, settledForegroundResult } from "./bash-output-tail.js";
import { buildBackgroundScript, exitStatusPath, scriptExtension, shellInvocation } from "../bash-script.js";
import { BACKGROUND_COMMAND_FILE_PREFIX } from "../../../../../infra/platform/files/paths.js";
import { landingEvidence, startManagedCommand, type ManagedCommand, type ManagedSettlement } from "./managed-command.js";
import { runningCommand, runningWorkFacts, runningWorkQuestion } from "./running-work-check.js";
import { toolCallIdentity, type ToolResult } from "../../types.js";
import type { ManagedShellExecutionOptions, OwnedSpawn } from "./shell-runtime-types.js";
import { ranMs, type ProcessorClaims } from "./processor-claims.js";
import { WATCH_LIMITS } from "./watch-stream.js";

const log = Log.create({ service: "shell-runtime" });
const watchLog = Log.create({ service: "watch" });
/** How long a settled command waits for output its pipes still carry. */
export const POST_EXIT_DRAIN_GRACE_MS = 2_000;
/** How often a running command's live tail is read and published. */
export const DEFAULT_EXECUTION_OUTPUT_THROTTLE_MS = 80;

async function removeSpoolFile(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (cleanupError) {
    if (!(typeof cleanupError === "object" && cleanupError !== null && "code" in cleanupError && cleanupError.code === "ENOENT")) {
      log.warn("failed to cleanup shell output spool", { path, error: errorMessage(cleanupError) });
    }
  }
}

/** Adds what the settlement holds beside the command's own result: the output
 *  that the transcript row shows, the landing's report after the result text,
 *  and its evidence in the result details, which the transcript and per-file
 *  undo read. */
function withSettlement(result: ToolResult, { displayOutput, landing }: Pick<ManagedSettlement, "displayOutput" | "landing">): ToolResult {
  const shown = { ...result, ...(displayOutput ? { executionOutputTail: displayOutput } : {}) };
  if (!landing) return shown;
  const evidence = landingEvidence(landing);
  return {
    ...shown,
    ...(landing.failed && result.outcome === "ok" ? { outcome: "error" } : {}),
    content: `${result.content}\n\n${landing.report}`,
    ...(result.commandOutput ? { commandOutput: { ...result.commandOutput, landingReport: landing.report } } : {}),
    ...(Object.keys(evidence).length > 0 ? { details: { ...(typeof result.details === "object" && result.details !== null ? result.details : {}), ...evidence } } : {}),
  };
}

/** The result that the call which held `command` would have got, for a call that a planned replacement released. Undefined
 *  when nobody recorded the exit. */
export async function heldCallResult(command: ManagedCommand): Promise<ToolResult | undefined> {
  const settlement = await command.settlement;
  const { end, output, durationMs, evidence } = settlement;
  if (end.kind !== "exited") return undefined;
  const { deadlineAtMs, startedAtMs, meta: { description } } = command;
  const expired = deadlineAtMs !== undefined && (command.deadlineExpired() || end.recorded?.deadlineExpired === true);
  return withSettlement(settledForegroundResult({
    command: description, rawOutput: false, ranking: undefined, settled: { exit: end, output, durationMs, evidence }, stderrTail: command.stderrTail(),
    expiredDeadlineSec: expired ? Math.round((deadlineAtMs - startedAtMs) / 1000) : undefined, serverLaunch: undefined,
  }), settlement);
}

/** What the runtime that owns a launch binds to it: the session registry
 *  that tracks the command, and the hold time of each container the runtime
 *  claimed for processor admission, by ownership token. */
interface ExecutionOwnership {
  readonly registry: CommandRegistry;
  readonly heldTime: ProcessorClaims["heldTime"];
}

/** What an agent must know once its watch runs (PI-AGENT-136): how events batch, cut, and drop, and how to wait for
 *  them. The result that starts a watch states it; the `watch` field holds the rules for writing the command. The
 *  batching sentence adapts the upstream monitor description and the Flywheel limits are recorded in
 *  ../watch-upstream-ledger.json as WATCH_GUIDANCE, checked by watch-upstream-drift.test.ts. */
const WATCH_RUNNING_RULES = `Output lines within ${WATCH_LIMITS.batchMs} ms are batched into one event, so multiline output from a single event groups naturally. A line is cut at ${WATCH_LIMITS.lineChars} characters and an event at ${WATCH_LIMITS.eventChars.toLocaleString("en-US")}. `
  + `After a burst of ${WATCH_LIMITS.burst} events, one event passes every ${WATCH_LIMITS.refillMs / 1000} seconds, and the next delivered event counts the dropped ones; a command that writes too fast for more than ${WATCH_LIMITS.stopAfterMs / 1000} seconds is stopped. `
  + "While you wait for events, call process with action wait and a soft_timeout of the time left until the deadline. Never poll the log or sleep. While the session is interrupted or waits on the person or on capacity, the watch holds its lines and delivers them afterwards.";

/** Why a held command left its tool call while it still runs, as the model reads it. */
const TRANSFER_REASONS = {
  runtime_cap: "because it reached the runtime cap",
  user_detach: "after the user selected Detach",
  replacement: "because the runtime was replaced",
} as const satisfies { readonly [reason in "runtime_cap" | ForegroundBashReleaseReason]: string };

/** The settlement of an exited command that its tool call still holds. An
 *  interrupt of the turn cuts the command's landing until `turnOwnership` ends. */
function settleHeldCommand(managed: ManagedCommand, turn: AbortSignal | undefined, turnOwnership: AbortController): ManagedCommand["settlement"] {
  const interruptLanding = (): void => { void managed.interrupt(); };
  if (turn?.aborted && !turnOwnership.signal.aborted) interruptLanding();
  else turn?.addEventListener("abort", interruptLanding, { once: true, signal: turnOwnership.signal });
  return managed.settlement.finally(() => turnOwnership.abort());
}

/** Runs one command as a managed process. A foreground call holds the turn
 *  until the command exits, reaches the runtime cap when it has one, the user
 *  detaches it, a planned replacement moves it, or the turn aborts; a command
 *  still running then continues as tracked background work. */
export async function runManagedShell(options: ManagedShellExecutionOptions & ExecutionOwnership): Promise<ToolResult> {
  const { command, context, spawnOwned, env, operations, platform, tempDir, executionOutputThrottleMs, totalYieldMs, foreground, rawOutput, timeoutSec, onForegroundSettled, privateCopy, registry } = options;
  const scriptId = uniqueId().slice(0, 8);
  const processId = `bash-bg-${scriptId}`;
  const backgroundDir = context.scratchDir ?? tempDir;
  const logPath = join(backgroundDir, `${BACKGROUND_COMMAND_FILE_PREFIX}${scriptId}.log`);
  const scriptPath = join(backgroundDir, `${BACKGROUND_COMMAND_FILE_PREFIX}${scriptId}.${scriptExtension(platform)}`);
  // A trailing space can be an escaped argument in a person's command.
  const script = options.personShell ? command : command.trim();
  const releaseSpool = async (keepLog: boolean): Promise<void> => {
    if (!keepLog) await removeSpoolFile(logPath);
    await removeSpoolFile(exitStatusPath(logPath));
    try {
      await operations.deleteScript(scriptPath);
    } catch (cleanupError) {
      log.warn("failed to cleanup shell script", { path: scriptPath, error: errorMessage(cleanupError) });
    }
  };
  const foregroundHold = options.foreground ? options.hold : undefined;
  const launch = async (): ReturnType<OwnedSpawn> => {
    await context.commandFiles?.stage(context.signal);
    await operations.writeScript(scriptPath, buildBackgroundScript(script, logPath, platform));
    if (options.personShell) await options.personShell.record();
    // The temporary command folder and its file connection belong to this runtime. Its process must end here.
    // A person's command may not leave a detached helper running after its
    // row settles, so its exit also ends every marked descendant; an agent's
    // command keeps the ordinary natural exit.
    try {
      return await spawnOwned(shellInvocation(platform, scriptPath), { cwd: context.executionCwd, env, handover: !context.commandFiles, stdin: "ignore", ...(options.personShell ? { onPayloadExit: "end-descendants" as const } : {}) });
    } catch (error) {
      options.personShell?.failed(processId);
      throw error;
    }
  };
  const owned = await launch().catch(async (error: unknown) => {
    await context.commandFiles?.finish(false);
    await releaseSpool(false);
    throw error;
  });
  const commandEnded = foregroundHold?.running();
  if (options.onExited) void owned.exited.then(options.onExited, options.onExited);
  const startedAtMs = Date.now();
  const toolUseId = context.toolUseId;
  const heldTime = options.heldTime(owned.token);
  // The registry's live channel outlives the turn, so the tail keeps streaming
  // through the foreground hold, a transfer to the background, and later turns.
  const managed = startManagedCommand({
    source: { owned },
    processId,
    description: options.personShell?.description ?? script,
    ...(options.summary === undefined ? {} : { summary: options.summary }),
    logPath,
    startedAtMs,
    ...(timeoutSec === undefined ? {} : { deadlineAtMs: startedAtMs + Math.round(timeoutSec * 1000) }),
    heldTime,
    identity: { ...(toolUseId ? { toolUseId } : {}), ...toolCallIdentity(context) },
    registry,
    ...(toolUseId
      ? { emitLiveTail: (text: string) => registry.streamExecutionOutput(toolUseId, text, toolCallIdentity(context)) }
      : context.onExecutionOutput ? { emitLiveTail: context.onExecutionOutput } : {}),
    ...(toolUseId ? { tailStopSignal: context.backgroundSignal ?? context.disposalSignal } : context.disposalSignal ? { tailStopSignal: context.disposalSignal } : {}),
    executionOutputThrottleMs,
    postExitDrainGraceMs: options.postExitDrainGraceMs ?? POST_EXIT_DRAIN_GRACE_MS,
    ...(privateCopy ? { privateCopy } : {}),
    commandFiles: context.commandFiles,
    ...(options.watch ? { watch: { position: 0, events: 0 } } : {}),
    serverLaunch: options.serverLaunch,
    statusSource: options.statusSource,
    platform,
    // The landing can outlive the turn that launched the command, so this is
    // the background-work lifetime. The turn cuts the landing of a command
    // that its call still holds through `managed.interrupt`.
    ...(context.backgroundSignal ?? context.disposalSignal ? { landingSignal: context.backgroundSignal ?? context.disposalSignal } : {}),
  });
  if (!foreground || !foregroundHold) await managed.track();
  // A new watch only: an adopted one continues the watch this record started.
  if (options.watch) watchLog.info("watch started", { processId, ...(timeoutSec === undefined ? {} : { deadlineMs: Math.round(timeoutSec * 1000) }) });
  let releaseReason: keyof typeof TRANSFER_REASONS | undefined;
  if (foreground) {
    // A Detach or a planned update that releases the hold owns the call from
    // then on, also while an exited command lands. A later interrupt of the
    // turn, which a planned update always sends, must not cut that landing.
    const turnOwnership = new AbortController();
    void foregroundHold?.released.then(() => turnOwnership.abort());
    let capTimer: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;
    const clearTransferWait = (): void => {
      if (capTimer) clearTimeout(capTimer);
      capTimer = undefined;
      if (abortHandler) context.signal?.removeEventListener("abort", abortHandler);
    };
    const aborted = new Promise<"aborted">((resolve) => {
      abortHandler = () => resolve("aborted");
      if (context.signal?.aborted) abortHandler();
      else context.signal?.addEventListener("abort", abortHandler, { once: true });
    });
    let processExited = false;
    const exited = owned.exited.then(() => { processExited = true; return "exited" as const; });
    const candidates: Promise<"exited" | "aborted" | keyof typeof TRANSFER_REASONS>[] = [exited, aborted];
    if (totalYieldMs !== undefined) candidates.push(new Promise<"runtime_cap">((resolve) => { capTimer = setTimeout(() => resolve("runtime_cap"), totalYieldMs); }));
    if (foregroundHold) candidates.push(foregroundHold.released);
    let first = await Promise.race(candidates);
    // An expired deadline owns settlement: it already requested termination,
    // so a runtime-cap win in that window would report a running transfer for
    // a process that is being killed. Wait for the exit instead.
    if (first === "runtime_cap" && managed.deadlineExpired()) first = await exited;
    clearTransferWait();
    await Promise.resolve();
    if (processExited) first = "exited";
    else if (context.signal?.aborted) first = "aborted";
    // A transfer reports through the hold's cleanup only once the registry
    // tracks the command, because a replacement interrupts the turn as soon
    // as each moved command reports, and that interrupt ends a held command.
    // A command that exited stays held until its call returns, with nothing
    // left to move.
    if (first === "aborted") foregroundHold?.cleanup();
    if (first === "exited") commandEnded?.();
    if (first === "aborted" || first === "exited") {
      if (first === "aborted") await managed.interrupt();
      const settled = first === "aborted" ? await managed.settlement : await settleHeldCommand(managed, context.signal, turnOwnership);
      const foregroundOutput = settled.output.foreground;
      if (first === "exited") onForegroundSettled?.({ foreground: foregroundOutput, executionOutputTail: settled.displayOutput });
      if (!managed.isTracked()) await releaseSpool(foregroundOutput.kind === "bounded");
      // An interrupt can join a memory stop that already owns the exit.
      const exit = await owned.exited;
      if (first === "aborted" && !exit.memoryStop) return withSettlement(interruptedForegroundResult(command, foregroundOutput, rawOutput), settled);
      const ranking = await rankForegroundLines({ rankLines: options.rankLines, command, summary: options.summary, foreground: foregroundOutput, rawOutput, sessionKey: context.retrievalSessionId, signal: context.signal });
      return withSettlement(settledForegroundResult({ command, rawOutput, ranking, settled: { ...settled, exit }, stderrTail: managed.stderrTail(), expiredDeadlineSec: managed.deadlineExpired() ? timeoutSec : undefined, serverLaunch: options.serverLaunch }), settled);
    }
    releaseReason = first;
    await managed.track().finally(() => foregroundHold?.cleanup());
  }
  const work = runningCommand(registry, managed);
  return {
    content: [
      releaseReason
        ? `Command is still running and transferred to managed process ${processId} ${TRANSFER_REASONS[releaseReason]}.`
        : options.watch
          ? `Running in background as watch ${processId}${options.summary === undefined ? "" : `, shown to the person as "${options.summary}"`}. Each line it writes arrives as a watch_event notification while it runs, and a watch_ended notification says how it ended and how many events it delivered; start it again to continue.\n${WATCH_RUNNING_RULES}`
          : `Running in background as managed process ${processId}.`,
      ...(options.watch ? [] : ["A background_command_notification with the exit code and log tail will arrive when it exits."]),
      // The session waits on every tracked command (ARCH-TOOLS-031). A server
      // that dies with the runtime, or a pattern kill that also matches the
      // runtime's own command line, ends work the agent needs.
      `It keeps this session working until it ends or you stop it, and it ${options.outlivesRuntime ? "continues when the runtime restarts" : "ends when the runtime exits"}. Stop it with process action stop and process_id ${processId} (PID ${owned.pid}), not with a pattern kill.${options.serverLaunch === "persistent" && !releaseReason ? " If it is a server that must keep running after you stop waiting, stop it and wait for its confirmed exit, then launch it again with persist_after_exit=true." : ""}`,
      // The person who selected Detach, or the runtime that replaced itself,
      // decided about the command already; the cap decided nothing.
      ...(releaseReason === "runtime_cap" ? [await runningWorkFacts([work]), runningWorkQuestion([work])] : []),
    ].filter((line) => line !== undefined).join("\n"),
    outcome: "ok",
    details: releaseReason ? { background: true, durationMs: ranMs(startedAtMs, heldTime), releaseReason } : { background: true },
  };
}
