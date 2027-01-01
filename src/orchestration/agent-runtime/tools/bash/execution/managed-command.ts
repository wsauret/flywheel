import { rm, stat } from "node:fs/promises";

import { forgetMemoryStop } from "../../../../../infra/supervision/launch/command-memory-stop.js";
import type { CommandHandover } from "../../../../../infra/supervision/launch/command-handover.js";
import { createTerminalOutputSanitizer } from "../../../../../infra/substrate/output/control-characters.js";
import { isPersonShellId } from "../../../../../infra/substrate/person-shell.js";
import type { HandoverAnswer, MemoryStop, OwnedProcess } from "../../../../../infra/supervision/launch/owned-subprocess.js";
import { formatDuration } from "../../../../../protocol/client/format.js";
import { formatNotAppliedFiles } from "../../../../../infra/substrate/file-mutations/not-applied-files.js";
import type { CommandRegistry, SettledProjectMutation } from "../../../../session/control/background-work/background-work.js";
import type { BackgroundKillSource, BackgroundWorkResult, CommandExit, ToolCallIdentity } from "../../../../session/control/background-work/background-work-types.js";
import { boundOutputTail, createShellOutputAccumulator, createTailEmitter, isNoOutput, memoryStopNote, openSpoolFile, type OutputTail, readBackgroundProcessOutput, readSpoolGrowth, type ServerLaunch, type SettledShellOutput, shellObservation, stoppedAtExitNote, withOmissionMarker } from "./bash-output-tail.js";
import type { TerminatedProcess } from "../../../../../infra/process/container/process-container.js";
import type { PrivateCopy, ProjectMutationLanding } from "./shell-runtime-types.js";
import { createStderrTail, drainStderr, silentFailureStderr } from "./shell-stderr.js";
import { armUnheldDeadline, NEVER_HELD, ranMs, type ProcessorTime } from "./processor-claims.js";
import { Log } from "../../../../../infra/diagnostics/log.js";
import { mergeAbortSignals } from "../../../../../infra/timing/abort.js";
import { watchEndKey } from "../../../../../infra/substrate/events/watch-notices.js";
import { formatWatchEnded } from "../../../../session/control/background-work/background-work-notifications.js";
import { createWatchStream, type WatchLimiterState, type WatchOverLimit } from "./watch-stream.js";
import { exitStatusPath, scriptExtension, type RuntimePlatform } from "../bash-script.js";
import type { ShellStatusSource } from "../policy/bash-status-source.js";
import type { ToolContext, ToolResult } from "../../types.js";
import { exitEvidence, type ExitEvidence } from "./exit-evidence.js";
import { errnoCode } from "../../../../../infra/platform/files/system-error.js";

const log = Log.create({ service: "watch" });
const spoolLog = Log.create({ service: "shell-runtime" });

/** Removes the script, the log, and the recorded exit status of a person's
 *  command, which hold its unredacted text and output in agent-readable scratch. Call it only once
 *  the command's redacted settled tail is durable, because until then a
 *  successor settles the command from its log. The files sit
 *  beside each other under the same name. An agent's command keeps them,
 *  because its agent reads the log after the end. */
export async function removePersonShellFiles(command: { readonly toolUseId?: string | undefined; readonly logPath: string }): Promise<void> {
  if (!isPersonShellId(command.toolUseId)) return;
  const scriptPath = command.logPath.replace(/\.log$/, `.${scriptExtension(process.platform)}`);
  try {
    await Promise.all([rm(command.logPath, { force: true }), rm(scriptPath, { force: true }), rm(exitStatusPath(command.logPath), { force: true })]);
  } catch (error) {
    spoolLog.warn("failed to remove a person's command files", { toolUseId: command.toolUseId, code: errnoCode(error) });
  }
}

/** Where a watch reads from and what it delivered before: 0 and 0 for a new
 *  watch, and what the handover row carries for a successor (ARCH-TOOLS-059). */
interface WatchPlace {
  /** The byte offset of the log where the last delivered or dropped event ends. */
  readonly position: number;
  /** How many events the watch delivered before this owner. */
  readonly events: number;
  /** The rate limit the predecessor left, so a handover grants no new burst. */
  readonly limiter?: WatchLimiterState;
}

/** The most bytes of a backlog that one poll reads, so a watch that catches
 *  up after a long hold never reads the whole log in one go. */
const WATCH_BACKLOG_READ_BYTES = 256 * 1024;

/** How the owner of a managed command learned that it ended. `exited` carries
 *  the exit status as the platform reports it (an exit code, or the signal
 *  that ended the command, with a null code), and, when the command ended
 *  while no owner held it, the outcome its supervisor recorded. `unrecorded`:
 *  its supervisor ended without a readable record of the exit.
 *  `previous_runtime`: the command was never handed over, so it ended with
 *  the runtime that launched it. */
export type ManagedCommandEnd =
  | {
      readonly kind: "exited";
      readonly code: number | null;
      readonly signal: NodeJS.Signals | null;
      readonly memoryStop?: MemoryStop;
      readonly recorded?: { readonly deadlineExpired: boolean; readonly endedAtMs: number };
      /** The processes the command left running, which its exit stopped. */
      readonly stoppedAtExit?: readonly TerminatedProcess[];
    }
  | { readonly kind: "unrecorded" | "previous_runtime" };

/** What this owner reaches of the command: its owned container, which it can
 *  stop and hand over, or only the end of a command it merely observes. */
type ManagedCommandSource =
  | { readonly owned: OwnedProcess }
  | { readonly observed: Promise<ManagedCommandEnd> };

interface ManagedCommandInput {
  readonly onExited?: (code: number | null) => Promise<void> | void;
  /** The handover owner retires evidence together with the durable row. */
  readonly handedOver?: boolean;
  readonly source: ManagedCommandSource;
  readonly processId: string;
  /** The command text, as the notification states it. */
  readonly description: string;
  /** What the command is for, as its agent wrote it (PI-AGENT-158). The
   *  agents list and a watch's rows name the command by it. */
  readonly summary?: string;
  readonly logPath: string;
  readonly startedAtMs: number;
  /** The hard deadline as epoch milliseconds. A deadline already past ends an
   *  owned command at once. */
  readonly deadlineAtMs?: number;
  /** The processor holds of the owned container, which move the deadline
   *  later by the time held (ARCH-TOOLS-033). Absent, the container is never
   *  held. */
  readonly heldTime?: ProcessorTime;
  readonly identity: ToolCallIdentity & { readonly toolUseId?: string };
  readonly registry?: CommandRegistry;
  readonly emitLiveTail?: (text: string) => void;
  readonly tailStopSignal?: AbortSignal;
  readonly executionOutputThrottleMs: number;
  /** How long settlement waits after the exit for the parent-side stderr to end. */
  readonly postExitDrainGraceMs: number;
  /** Present for a command that runs in a private project copy, which lands
   *  once the command exits, before its result or completion exists. */
  readonly privateCopy?: PrivateCopy;
  readonly commandFiles?: ToolContext["commandFiles"];
  /** Cancels the landing beside this command's own interrupt and stop. The
   *  landing can outlive the turn that launched the command, so this is the
   *  background-work lifetime. */
  readonly landingSignal?: AbortSignal;
  /** Present for a watch: each complete line of the log reaches the agent as
   *  an event while the command runs (PI-AGENT-136). */
  readonly watch?: WatchPlace;
  /** How the agent can keep a server running, which the completion of a
   *  command whose exit stopped processes names (PI-AGENT-170). */
  readonly serverLaunch?: ServerLaunch | undefined;
  /** The policy's parse of the command. Absent for a command that no policy
   *  of this process parsed, such as one a previous build launched. */
  readonly statusSource?: ShellStatusSource | undefined;
  /** The platform whose shell runs the command; this host's by default. */
  readonly platform?: RuntimePlatform;
}

export interface ManagedSettlement {
  readonly end: ManagedCommandEnd;
  readonly output: SettledShellOutput;
  /** What the command's transcript row shows: its last output lines, a count
   *  of what came before them, and the landing report when no file evidence
   *  can render it. A watch's row counts its lines itself. */
  readonly displayOutput: string;
  /** How long the command ran, without the time that it was held. */
  readonly durationMs: number;
  readonly evidence: ExitEvidence;
  readonly landing?: ProjectMutationLanding;
}

/** The evidence a landing adds to a result's details or a completion. */
export function landingEvidence(landing: ProjectMutationLanding | undefined): SettledProjectMutation {
  return landing?.mutationEvidence ? { mutationEvidence: landing.mutationEvidence } : {};
}

/** The recovery report that settled display output needs, because no published
 *  file evidence can render it. The original spool and model result stay separate. */
function displayedLandingReport(landing: ProjectMutationLanding | undefined): string {
  if (!landing || (!landing.retainReport && (landing.mutationEvidence?.retainedFiles ?? 0) > 0)) return "";
  return landing.notAppliedSummary?.total
    ? landing.report.replace(`${formatNotAppliedFiles(landing.notAppliedSummary)}. `, "").trim()
    : landing.report;
}

function withReport(tail: OutputTail, report: string): OutputTail {
  const { text } = tail;
  return report ? { ...tail, text: text ? `${text}${text.endsWith("\n") ? "\n" : "\n\n"}${report}` : report } : tail;
}

/** A running command as its session registry reads it, on whichever computer it runs. */
interface CommandPresence {
  readonly meta: {
    readonly id: string;
    readonly type: "background_command";
    readonly description: string;
    readonly summary?: string;
    readonly toolUseId?: string;
    readonly parentToolUseId?: string;
    readonly modelRequestId?: string;
    readonly notificationKey: string;
    readonly watch?: true;
  };
  readonly logPath: string;
  readonly startedAtMs: number;
  /** The hard deadline, moved later by the time the container was held, which
   *  a handover carries to the next owner. */
  readonly deadlineAtMs?: number;
  /** The processor holds of the container (ARCH-TOOLS-051), and the time that its cloud machine was suspended. */
  readonly heldTime: ProcessorTime;
  /** Who asked the registry to end the command, if anyone did. */
  stoppedBy(): BackgroundKillSource | undefined;
  /** When the command last wrote output, in epoch milliseconds. Undefined before its first output. */
  lastOutputAt(): Promise<number | undefined>;
}

/** A command that a cloud machine owns (ARCH-TOOLS-095). It stays there when this host closes, so nothing here hands
 *  it over. */
export interface MachineCommand extends CommandPresence {
  readonly owner: "machine";
  /** The result that the script call which held the command would have got, once it ended. Undefined when nobody
   *  recorded the exit. */
  callResult(): Promise<ToolResult | undefined>;
}

/** What a session registry holds of one command. */
export type TrackedCommand = ManagedCommand | MachineCommand;

/** A running managed command's presence in its session: the tail of its log,
 *  its hard deadline, its settlement text, and its registry entry with Stop
 *  and output reads. A launch and an adoption build the same presence, so a
 *  command a later build adopted behaves as one it launched. */
export interface ManagedCommand extends CommandPresence {
  readonly owner: "host";
  readonly owned?: OwnedProcess;
  readonly settlement: Promise<ManagedSettlement>;
  readonly done: Promise<BackgroundWorkResult>;
  /** The home of the private project copy the command runs in, if any, for
   *  the command's handover row. A later build can land the copy from that
   *  home, so from this call on the copy never goes back to its session's pool. */
  copyHomeForHandover(): string | undefined;
  /** For a watch's handover row: stops its delivery here and answers where a
   *  successor continues and how many events it delivered. A line read but
   *  not delivered yet is the successor's to read again, so none repeats and
   *  none is lost. Undefined for every other command. */
  watchForHandover(): WatchPlace | undefined;
  deadlineExpired(): boolean;
  stderrTail(): string;
  isTracked(): boolean;
  /** Ends a command its tool call still holds, for a turn that was
   *  interrupted, and resolves once it has exited. Before the command's
   *  landing it discards every change, and during the landing it stops it
   *  before the next file. */
  interrupt(): Promise<void>;
  /** Registers the command with its registry once. A registry that refuses
   *  it leaves nothing to own the command, so the command ends first. */
  track(): Promise<void>;
  /** Hands the command to a later owner. On `handed_over` the deadline,
   *  the tail, the landing, and the registry entry are this owner's no more,
   *  and nothing here kills the command, lands or deletes its copy, or
   *  publishes its completion. */
  handOver(request: CommandHandover): Promise<HandoverAnswer>;
  /** Ends a tracked command as the runtime does, with the effect on its
   *  landing that `interrupt` has. */
  stop(): void;
  /** Gives the running command to the presence another host in this process
   *  builds, and answers its container: the deadline, the tail, the landing,
   *  and the registry entry are this presence's no more, and it publishes
   *  nothing. Nothing for a command it only observes. */
  release(): OwnedProcess | undefined;
}

/** Waits for `work`, but no longer than `ms`. */
async function settleWithin(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([work, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

function eventCount(count: number): string {
  return `${count} ${count === 1 ? "event" : "events"}`;
}

const STOPPED_BY = { user: "the person", agent: "the agent", runtime: "the runtime", pause: "the interrupt of this agent" } as const satisfies { readonly [source in BackgroundKillSource]: string };

/** How a watch ended, as its last notice and its transcript row state it. */
interface WatchSummary {
  readonly cause: "memory_limit" | "too_much_output" | "deadline" | "stopped" | "exit" | "ended";
  readonly text: string;
}

function watchSummary(input: {
  readonly overLimit: WatchOverLimit | undefined;
  readonly expiredAfterSec: number | undefined;
  readonly stoppedBy: BackgroundKillSource | undefined;
  readonly end: ManagedCommandEnd;
  readonly durationMs: number;
  readonly events: number;
}): WatchSummary {
  const delivered = `It delivered ${eventCount(input.events)}.`;
  const after = formatDuration(input.durationMs);
  if (input.end.kind === "exited" && input.end.memoryStop) {
    return { cause: "memory_limit", text: `${memoryStopNote(input.end.memoryStop)} ${delivered}` };
  }
  if (input.overLimit) {
    return { cause: "too_much_output", text: `The watch was stopped because the command wrote too much output: ${eventCount(input.overLimit.dropped)} dropped over ${Math.round(input.overLimit.overLimitMs / 1000)}s. ${delivered} Start it again with a more selective command.` };
  }
  if (input.expiredAfterSec !== undefined) return { cause: "deadline", text: `The watch reached its ${input.expiredAfterSec}s deadline after ${after} and was stopped. ${delivered}` };
  if (input.stoppedBy) return { cause: "stopped", text: `The watch was stopped by ${STOPPED_BY[input.stoppedBy]} after ${after}. ${delivered}` };
  if (input.end.kind === "exited") {
    const how = input.end.code !== null ? `exited with code ${input.end.code}` : `was ended by ${input.end.signal === null ? "a signal" : `signal ${input.end.signal}`}`;
    return { cause: "exit", text: `The watched command ${how} after ${after}. ${delivered}` };
  }
  return { cause: "ended", text: `The watched command ended without a recorded exit status. ${delivered}` };
}

function endLine(end: ManagedCommandEnd, durationMs: number, description: string): string {
  if (end.kind !== "exited") {
    return end.kind === "unrecorded"
      ? `Background command ended without a recorded exit status: ${description}`
      : `Background command ended with the previous runtime: ${description}`;
  }
  if (end.memoryStop) return `${memoryStopNote(end.memoryStop)}\nBackground command ran for ${formatDuration(durationMs)}: ${description}`;
  const how = end.code !== null ? `exited with code ${end.code}` : `ended by ${end.signal === null ? "a signal" : `signal ${end.signal}`}`;
  return `Background command ${how} after ${formatDuration(durationMs)}: ${description}`;
}

/** The exit of a command whose end was observed. A command that a signal
 *  ended has no exit code, so it states the signal and never a code. */
function commandExit(end: Extract<ManagedCommandEnd, { kind: "exited" }>): CommandExit {
  return end.code !== null ? { code: end.code } : { signal: end.signal };
}

export function startManagedCommand(input: ManagedCommandInput): ManagedCommand {
  const { source, processId, description, logPath, startedAtMs, deadlineAtMs, registry, heldTime = NEVER_HELD } = input;
  const owned = "owned" in source ? source.owned : undefined;
  // Aborted before every termination Flywheel requests for its own reasons (an
  // interrupt, a stop, teardown, a refused registration), so the landing
  // discards every edit that has not landed. A hard deadline is not an
  // interrupt: its partial edits land, as a foreground timeout's do.
  const interruption = new AbortController();
  // Set at the command's exit. An interrupt after it has only the landing left to cut.
  let commandExited = false;
  let handoverOwnsEvidence = input.handedOver;
  let stoppedBy: BackgroundKillSource | undefined;
  // Set once another presence holds the command, in this process or in a
  // later build, so this one lands nothing either.
  let released = false;
  const stderrTail = createStderrTail();
  const stderrDrained = drainStderr(owned, stderrTail.push);
  let deadlineExpired = false;
  const clearDeadline = owned && deadlineAtMs !== undefined
    ? armUnheldDeadline(deadlineAtMs, heldTime, () => {
      deadlineExpired = true;
      if (input.watch !== undefined) log.info("watch stopped at its deadline", { processId, deadlineMs: deadlineAtMs - startedAtMs });
      void owned.terminate();
    })
    : () => {};
  const emitTail = input.emitLiveTail ? createTailEmitter(input.emitLiveTail) : undefined;
  let tailTimer: ReturnType<typeof setTimeout> | undefined;
  let pollInFlight: Promise<void> | undefined;
  let observedBytes = 0;
  let decoder = new TextDecoder();
  const settlementOutput = createShellOutputAccumulator();
  let sanitizer = createTerminalOutputSanitizer((text) => settlementOutput.push(text));
  let tailerStopped = false;
  let tailerFinishing = false;
  const watchPlace = input.watch;
  /** Set once this presence delivers nothing more: the watch ended, or a
   *  handover gave its place to a successor. */
  let watchStopped = false;
  let watchOverLimit: WatchOverLimit | undefined;
  let watchPump: Promise<void> | undefined;
  /** Whether the stream has read every byte that `pollLog` read, so the
   *  next bytes `pollLog` reads are the stream's too, with no second read. */
  let watchCaughtUp = watchPlace?.position === 0;
  /** Set by a stop: the watch sends no more events, and its ending no longer
   *  waits for the chat to take a turn. */
  let watchHalted = false;
  let wakeHoldWait: (() => void) | undefined;
  /** Whether an event may reach the owner now: the watch delivers, and the
   *  owner's agent can take a turn (PI-AGENT-136). Checked again after every
   *  await, right before the stream reads or sends. */
  const watchMayDeliver = (): boolean => !watchStopped && !watchHalted && registry !== undefined && !registry.holdsWatchEvents();
  const watch = watchPlace === undefined ? undefined : createWatchStream({
    position: watchPlace.position,
    ...(watchPlace.limiter === undefined ? {} : { limiter: watchPlace.limiter }),
    deliver: (event) => {
      if (watchStopped || registry === undefined) return false;
      const accepted = registry.deliverWatchEvent(meta, event);
      if (accepted) log.debug("watch event delivered", { processId, position: event.position, chars: event.text.length, dropped: event.dropped });
      return accepted;
    },
    overLimit: (evidence) => {
      watchOverLimit = evidence;
      log.info("watch stopped for too much output", { processId, dropped: evidence.dropped, overLimitMs: evidence.overLimitMs, position: watch?.settledPosition() });
      registry?.terminateProcess(processId, "runtime");
    },
  });
  /** Gives the bytes `pollLog` just read at `start` to a caught-up watch. */
  const feedWatch = (start: number, bytes: Uint8Array): void => {
    if (watch === undefined || !watchCaughtUp) return;
    if (start === watch.readPosition() && watchMayDeliver()) watch.push(bytes, Date.now());
    else watchCaughtUp = false;
  };
  /** Reads up to `end` of the log into the watch as a backlog, stopping at
   *  the first chunk the owner cannot take now. */
  const readWatchBacklog = async (end: number): Promise<void> => {
    if (watch === undefined) return;
    const file = Bun.file(logPath);
    let next = watch.readPosition();
    await readSpoolGrowth({ size: end, slice: (from, to) => file.slice(from, to) }, next, (bytes) => {
      if (next !== watch.readPosition() || !watchMayDeliver()) return;
      watch.push(bytes, Date.now(), "backlog");
      next += bytes.length;
    });
  };
  /** Catches a watch up with what `pollLog` read, a bounded part per poll,
   *  and sends a batch whose window passed, unless the owner's agent cannot
   *  take a turn now: then the watch reads nothing and keeps its place. */
  const pumpWatch = async (): Promise<void> => {
    if (watch === undefined || !watchMayDeliver()) return;
    if (!watchCaughtUp) {
      const target = observedBytes;
      await readWatchBacklog(Math.min(target, watch.readPosition() + WATCH_BACKLOG_READ_BYTES));
      if (watch.readPosition() === target && target === observedBytes) watchCaughtUp = true;
    }
    if (watchMayDeliver()) watch.tick(Date.now());
  };
  const pollLog = async (settling = false): Promise<void> => {
    if (tailerStopped && !settling) return;
    try {
      const file = await openSpoolFile(logPath);
      if (file.size < observedBytes) {
        observedBytes = 0;
        settlementOutput.reset();
        decoder = new TextDecoder();
        sanitizer = createTerminalOutputSanitizer((text) => settlementOutput.push(text));
      }
      let chunkStart = observedBytes;
      observedBytes = await readSpoolGrowth(file, observedBytes, (bytes) => {
        settlementOutput.addBytes(bytes);
        sanitizer.push(decoder.decode(bytes, { stream: true }));
        feedWatch(chunkStart, bytes);
        chunkStart += bytes.length;
      });
      if (!tailerStopped) emitTail?.(settlementOutput.displayTail(sanitizer.openLine()));
    } catch {
      // The process can race creation of its spool.
    }
  };
  const pollThenPump = async (): Promise<void> => {
    await pollLog();
    watchPump = pumpWatch().catch(() => {
      // The process can race creation of its spool.
    });
    await watchPump;
  };
  const scheduleTailPoll = (): void => {
    if (tailerStopped || tailerFinishing) return;
    tailTimer = setTimeout(() => {
      tailTimer = undefined;
      const poll = pollThenPump();
      pollInFlight = poll;
      void poll.finally(() => {
        if (pollInFlight === poll) pollInFlight = undefined;
        scheduleTailPoll();
      });
    }, input.executionOutputThrottleMs);
  };
  const stopTailer = (): void => {
    tailerStopped = true;
    tailerFinishing = true;
    if (tailTimer) clearTimeout(tailTimer);
    tailTimer = undefined;
    input.tailStopSignal?.removeEventListener("abort", stopTailer);
  };
  let finishTailerPromise: Promise<void> | undefined;
  const finishTailer = (): Promise<void> => {
    finishTailerPromise ??= (async () => {
      tailerFinishing = true;
      if (tailTimer) clearTimeout(tailTimer);
      tailTimer = undefined;
      await pollInFlight;
      await pollLog(true);
      sanitizer.push(decoder.decode());
      sanitizer.finish();
      if (!released) emitTail?.(settlementOutput.displayTail(sanitizer.openLine()));
      stopTailer();
    })();
    return finishTailerPromise;
  };
  const ended: Promise<ManagedCommandEnd> = "owned" in source
    ? source.owned.exited.then((exit) => ({ kind: "exited", ...exit }))
    : source.observed;
  const settlement = (async (): Promise<ManagedSettlement> => {
    const end = await ended;
    const memoryStop = end.kind === "exited" ? end.memoryStop : undefined;
    if (memoryStop) {
      watchHalted = true;
      deadlineExpired = false;
    }
    commandExited = true;
    clearDeadline();
    if (input.onExited) await input.onExited(end.kind === "exited" ? end.code : null);
    // A launch that died before the script ran leaves its reason on the
    // parent-side stderr, which can still be in the pipe after the exit.
    await settleWithin(stderrDrained, input.postExitDrainGraceMs);
    await finishTailer();
    const endedAtMs = end.kind === "exited" && end.recorded ? end.recorded.endedAtMs : Date.now();
    const output = settlementOutput.finalize(logPath);
    const evidence = end.kind === "exited" && !memoryStop
      ? await exitEvidence({ exitCode: end.code, command: description, logPath, statusSource: input.statusSource, silent: isNoOutput(output.foreground), platform: input.platform })
      : {};
    // Neither a memory stop nor a runtime crash can publish a partial edit.
    if (memoryStop || end.kind !== "exited") interruption.abort();
    let landing: ProjectMutationLanding | undefined;
    if (input.commandFiles) {
      const signal = mergeAbortSignals(interruption.signal, input.landingSignal);
      const success = end.kind === "exited" && end.code === 0 && !deadlineExpired && !watchOverLimit && !signal.aborted;
      const failure = await input.commandFiles.finish(success, signal);
      if (failure) landing = { report: failure, failed: true };
    } else if (!released && input.privateCopy) {
      landing = await input.privateCopy.land({ signal: mergeAbortSignals(interruption.signal, input.landingSignal), output: shellObservation(description, output.foreground, true).text });
    }
    const report = [displayedLandingReport(landing), memoryStop && memoryStopNote(memoryStop)].filter(Boolean).join("\n");
    const shown = boundOutputTail(withReport(output.displayTail, report));
    const displayOutput = watchPlace === undefined ? withOmissionMarker(shown) : shown.text;
    if (!released && report) emitTail?.(displayOutput);
    if (memoryStop && owned && !handoverOwnsEvidence) forgetMemoryStop(owned.token);
    return { end, output, displayOutput, durationMs: ranMs(startedAtMs, heldTime, endedAtMs), evidence, ...(landing ? { landing } : {}) };
  })();
  /** Whether the watch's deadline passed, which bounds how long its ending
   *  waits for a turn, also after the command exited on its own. */
  const pastDeadline = (): boolean => deadlineExpired || (command.deadlineAtMs !== undefined && Date.now() >= command.deadlineAtMs);
  const watchTurnHeld = (): boolean => !watchHalted && !watchStopped && !released && !pastDeadline() && registry?.holdsWatchEvents() === true;
  /** One poll interval of a held watch, which a stop or a handover ends early. */
  const holdWatchTurn = (): Promise<void> => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, input.executionOutputThrottleMs);
    wakeHoldWait = () => { clearTimeout(timer); resolve(); };
  });
  /** Waits while the owner's agent cannot take a turn, until it can, a stop
   *  or the deadline gives up the wait, or another owner takes the command,
   *  as a host takes a watch that ended while the command keeper held it. */
  const awaitWatchTurn = async (): Promise<void> => {
    while (watchTurnHeld()) await holdWatchTurn();
    wakeHoldWait = undefined;
  };
  /** The line naming what the command's exit stopped, when it stopped anything. */
  const stoppedNote = (end: ManagedCommandEnd): string | undefined => end.kind === "exited" && end.stoppedAtExit !== undefined ? stoppedAtExitNote(end.stoppedAtExit, input.serverLaunch) : undefined;
  /** The last notice of a watch. The lines no event carried yet are sent as
   *  events first, once the owner's agent can take a turn, in batches of at
   *  most `eventChars` through the rate limit, so the end notice carries only
   *  how the watch ended, its counts, and the unfinished last line. After a
   *  stop no event is sent, and the notice says where in the log the lines
   *  that reached no event start. */
  const watchEnding = async ({ end, durationMs, evidence, expired, landing }: Pick<ManagedSettlement, "end" | "durationMs" | "evidence"> & { readonly expired: boolean; readonly landing: ProjectMutationLanding | undefined }): Promise<string> => {
    if (watch === undefined || watchPlace === undefined) throw new Error("watchEnding called for a command that is not a watch");
    await watchPump;
    let logBytes = observedBytes;
    try {
      logBytes = (await openSpoolFile(logPath)).size;
      await awaitWatchTurn();
      if (watchMayDeliver()) await readWatchBacklog(logBytes);
    } catch {
      // A log that is gone leaves only what was read.
    }
    if (watchMayDeliver()) watch.finish(Date.now());
    watchStopped = true;
    const events = watchPlace.events + watch.delivered();
    // Complete lines in a batch that a stop or a refusal left open reach no
    // event, so their output counts as undelivered.
    const caughtUp = !watch.hasOpenBatch() && watch.readPosition() >= logBytes;
    const summary = watchSummary({
      overLimit: watchOverLimit,
      expiredAfterSec: expired && deadlineAtMs !== undefined ? Math.round((deadlineAtMs - startedAtMs) / 1000) : undefined,
      stoppedBy,
      end,
      durationMs,
      events,
    });
    const undelivered = caughtUp || watchOverLimit !== undefined ? "" : ` The output after byte ${watch.settledPosition()} of the log reached no event; read it at log_path.`;
    const notes = [evidence.hiddenFailure, stoppedNote(end)].filter((note) => note !== undefined);
    log.info("watch ended", { processId, cause: summary.cause, events, dropped: watch.pendingDropped(), position: watch.settledPosition(), undeliveredBytes: caughtUp ? 0 : logBytes - watch.settledPosition(), ms: durationMs, ...(stoppedBy === undefined ? {} : { stoppedBy }) });
    return formatWatchEnded({
      processId,
      description,
      ...(input.summary === undefined ? {} : { commandSummary: input.summary }),
      summary: [`${summary.text}${undelivered}`, ...notes].join(" "),
      logPath,
      dropped: watch.pendingDropped(),
      unfinished: caughtUp ? watch.unfinished() : "",
      stoppedByPerson: stoppedBy === "user",
      ...(landing ? { landingReport: landing.report } : {}),
    });
  };
  let done: Promise<BackgroundWorkResult> | undefined;
  const completion = async (): Promise<BackgroundWorkResult> => {
    try {
      const { end, output: { notificationTail }, displayOutput: executionOutputTail, durationMs, evidence, landing } = await settlement;
      const exit = end.kind === "exited" ? commandExit(end) : undefined;
      const status = end.kind === "exited" && !end.memoryStop && end.code === 0 && !landing?.failed ? "completed" : "failed";
      // No agent message. Even an empty tail tells the keeper's clients to
      // replace the live row with its durable outcome.
      if (isPersonShellId(meta.toolUseId)) return { status, content: "", executionOutputTail, ...(exit ? { exit } : {}) };
      const expired = deadlineExpired || (end.kind === "exited" && end.recorded?.deadlineExpired === true);
      if (watch !== undefined && watchPlace !== undefined) {
        // A person's Stop and a pause are stated inside the watch's own
        // notice, which stays its outermost element, so its row survives.
        return {
          status: stoppedBy === "user" ? "stopped" : stoppedBy === "pause" ? "cancelled" : status,
          content: await watchEnding({ end, durationMs, evidence, expired, landing }),
          ...(exit !== undefined ? { exit } : {}),
          ...(executionOutputTail ? { executionOutputTail } : {}),
          ...landingEvidence(landing),
        };
      }
      const content = [
        expired && deadlineAtMs !== undefined ? `Background command reached its ${(deadlineAtMs - startedAtMs) / 1000}s hard deadline and was terminated.` : undefined,
        endLine(end, durationMs, description),
        evidence.hiddenFailure,
        stoppedNote(end),
        notificationTail ? `Log tail (full log: ${logPath}):\n${notificationTail}` : `(log is empty; full log: ${logPath})`,
        // A launch that failed before the script ran exits with a code. A
        // signal comes from outside the command, so its stderr explains nothing.
        exit !== undefined && "code" in exit ? silentFailureStderr(exit.code, notificationTail.trim(), stderrTail.text()) : undefined,
      ].filter((part) => part !== undefined).join("\n");
      return {
        status,
        content: landing ? `${content}\n\n${landing.report}` : content,
        ...(exit !== undefined ? { exit } : {}),
        ...(executionOutputTail ? { executionOutputTail } : {}),
        ...landingEvidence(landing),
      };
    } finally {
      clearDeadline();
    }
  };
  let tracked = false;
  const meta: ManagedCommand["meta"] = {
    id: processId,
    type: "background_command",
    description,
    ...(input.summary === undefined ? {} : { summary: input.summary }),
    ...input.identity,
    // One key per command, so a repeat of its completion, from this build or
    // the next, commits once. A watch's last notice has a key of the watch
    // family, so the transcript shows it as the watch's row.
    notificationKey: watchPlace === undefined ? `command:${processId}` : watchEndKey(processId),
    ...(watchPlace === undefined ? {} : { watch: true as const }),
  };
  const command: ManagedCommand = {
    owner: "host",
    meta,
    ...(owned ? { owned } : {}),
    logPath,
    startedAtMs,
    // A getter, because the time held grows until the command is handed over.
    get deadlineAtMs() { return deadlineAtMs === undefined ? undefined : deadlineAtMs + heldTime.heldMs(); },
    settlement,
    get done() { done ??= completion(); return done; },
    copyHomeForHandover() {
      handoverOwnsEvidence = true;
      input.privateCopy?.withhold?.();
      return input.privateCopy?.home;
    },
    watchForHandover() {
      if (watch === undefined || watchPlace === undefined) return undefined;
      watchStopped = true;
      return { position: watch.settledPosition(), events: watchPlace.events + watch.delivered(), limiter: watch.limiter() };
    },
    deadlineExpired: () => deadlineExpired,
    heldTime,
    stoppedBy: () => stoppedBy,
    async lastOutputAt() {
      const file = await stat(logPath).catch(() => undefined);
      return file?.size ? file.mtimeMs : undefined;
    },
    stderrTail: () => stderrTail.text(),
    isTracked: () => tracked,
    async track() {
      if (tracked || !registry) return;
      try {
        registry.track({
          done: command.done,
          meta,
          startedAtMs,
          command,
          // A command this owner only observes belongs to its supervisor, so
          // host teardown drops the observer without waiting for its end. An
          // owned one is this host's to stop and to hand over.
          ...(owned ? { kill: { run: (killedBy: BackgroundKillSource) => {
            stoppedBy = killedBy;
            interruption.abort();
            if (watch !== undefined && watchOverLimit === undefined) log.info("watch stopped", { processId, stoppedBy: killedBy });
            watchHalted = true;
            wakeHoldWait?.();
            stopTailer();
            void owned.terminate();
          } } } : { hostClose: "detach" as const }),
          readOutput: (request) => readBackgroundProcessOutput(logPath, request),
          ...(isPersonShellId(meta.toolUseId) ? { removePersonShellFiles: () => removePersonShellFiles({ toolUseId: meta.toolUseId, logPath }) } : {}),
        });
        tracked = true;
      } catch (error) {
        interruption.abort();
        stopTailer();
        if (owned) {
          try {
            await owned.terminate();
          } finally {
            await owned.exited;
          }
        }
        await command.done;
        throw error;
      }
    },
    async handOver(request) {
      const handOver = owned?.handOver;
      if (handOver === undefined) return { kind: "unacknowledged" };
      const answer = await handOver(request);
      if (answer.kind === "handed_over") {
        released = true;
        wakeHoldWait?.();
        clearDeadline();
        stopTailer();
        registry?.detach(processId);
      }
      return answer;
    },
    async interrupt() {
      interruption.abort();
      if (!owned || commandExited) return;
      try {
        await owned.terminate();
      } finally {
        await owned.exited;
      }
    },
    stop() {
      registry?.terminateProcess(processId, "runtime");
    },
    release() {
      if (!owned) return undefined;
      released = true;
      wakeHoldWait?.();
      clearDeadline();
      stopTailer();
      registry?.detach(processId);
      return owned;
    },
  };
  scheduleTailPoll();
  if (input.tailStopSignal?.aborted) stopTailer();
  else input.tailStopSignal?.addEventListener("abort", stopTailer, { once: true });
  return command;
}
