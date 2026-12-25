/**
 * What an agent reads about its own commands and background scripts that
 * still run, so that it can decide whether they should (PI-AGENT-174): which
 * work a check covers, when new work ends a wait early, its facts, and the
 * question. A check only asks. Nothing here stops, slows, or limits the work,
 * because a build can need hours. The time that a command is held never counts
 * against it, and it waits for processor time until its turns end
 * (PI-AGENT-052).
 */

import { stat } from "node:fs/promises";

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js";
import { Log } from "../../../../../infra/diagnostics/log.js";
import { redactSecrets } from "../../../../../infra/redact-secrets.js";
import { isPersonShellId } from "../../../../../infra/substrate/person-shell.js";
import { formatDuration } from "../../../../../protocol/client/format.js";
import type { BackgroundWorkRegistry } from "../../../../session/control/background-work/background-work.js";
import type { BackgroundProcessRecord } from "../../../../session/control/background-work/background-work-processes.js";
import { escapeXml } from "../../../../../infra/providers/llm/runtime-notifications.js";
import { DEFAULT_WAIT_SECONDS, type WaitExpiry } from "../../../../session/conversation/turn-end-record.js";
import type { ManagedCommand } from "./managed-command.js";
import { armUnheldDeadline, type HeldTime, type ProcessorTime } from "./processor-claims.js";

const log = Log.create({ service: "running-work-check" });

/** Work that has run for less than this is new. Each wake costs a model
 *  request, and one after the five-minute prompt cache expired costs the most,
 *  so only waits on new work are short: about two for each command or script. */
export const NEW_WORK_SECONDS = 2 * DEFAULT_WAIT_SECONDS;

/** An agent states what a command is for. A script has only its first line of code. */
const NAME_ELEMENT = { command: "purpose", script: "title" } as const;
const NAME_CHARS = 160;
const OUTPUT_LINES = 12;
const OUTPUT_CHARS = 1_000;

const RUNNING_WORK_QUESTION = "Do you expect it to take this long? Decide before you wait for it. If the rest of its output would not change what you do next, stop it and continue with what it already wrote. If it is slower than it should be, find out why, or stop it and run a smaller one that answers the question sooner. If it is work that takes this long, such as a build, a test suite, or a benchmark, let it run: do other work, or call process(action='wait') with no visible text.";

/** What a check reads of a running script (PI-AGENT-174). */
export interface RunningScript {
  /** The time that the script waited for a Worker, which is no time that it ran. */
  readonly workerWait: HeldTime;
  /** The last line that it logged, and when. */
  latestOutput(): { readonly text: string; readonly atMs: number } | undefined;
}

/** One command or script as a check reads it. */
export type RunningWork = RunningWorkFacts & (
  | { readonly kind: "command"; readonly heldTime: ProcessorTime }
  | { readonly kind: "script"; readonly heldTime: HeldTime }
);
interface RunningWorkFacts {
  readonly meta: { readonly id: string; readonly description: string; readonly summary?: string };
  readonly startedAtMs: number;
  /** The end of what the work wrote, and when it last wrote. Undefined when
   *  it wrote nothing yet. */
  latestOutput(): Promise<{ readonly atMs: number; readonly text: string } | undefined>;
}

export function runningCommand(tasks: Pick<BackgroundWorkRegistry, "readProcessOutput">, { meta, startedAtMs, heldTime, logPath }: ManagedCommand): RunningWork {
  return { kind: "command", meta, startedAtMs, heldTime, latestOutput: () => commandOutput(tasks, logPath, meta.id) };
}

export function runningScript({ id, description, startedAtMs }: Pick<BackgroundProcessRecord, "id" | "description" | "startedAtMs">, { workerWait, latestOutput }: RunningScript): RunningWork {
  return { kind: "script", meta: { id, description }, startedAtMs, heldTime: workerWait, latestOutput: async () => latestOutput() };
}

/** The agent's running commands and background scripts. A watch reports by
 *  its own events, and work that is being stopped needs no decision, so
 *  neither is checked. */
export function checkedWork(tasks: Pick<BackgroundWorkRegistry, "liveCommands" | "processRecords" | "readProcessOutput"> | undefined): RunningWork[] {
  if (!tasks) return [];
  return [
    ...[...tasks.liveCommands().values()].flatMap((command) =>
      command.meta.watch || isPersonShellId(command.meta.toolUseId) || command.stoppedBy() !== undefined ? [] : [runningCommand(tasks, command)]),
    ...tasks.processRecords().flatMap((record) => record.script && record.status === "running" ? [runningScript(record, record.script)] : []),
  ];
}

/** Calls `look` once one item of `work` that was new as the wait opened has run
 *  for the default wait duration since then. The opening follows from the wait
 *  itself, so a wait that a restart restores ends at the same time. Work that
 *  started later does not end a wait early, and neither does work that waits:
 *  its look comes once it waits no more. Answers the cancel. */
export function armEarlyLook({ seconds, deadlineMs }: WaitExpiry, work: readonly Pick<RunningWork, "startedAtMs" | "heldTime">[], look: () => void): () => void {
  const openedAtMs = deadlineMs - seconds * 1000;
  const cancels = work.flatMap(({ startedAtMs, heldTime }) => {
    const heldBeforeMs = heldTime.heldMs(openedAtMs);
    const isNew = startedAtMs <= openedAtMs && openedAtMs - startedAtMs - heldBeforeMs < NEW_WORK_SECONDS * 1000;
    // An unheld deadline moves by every hold of the command, so the holds before the wait come off it.
    return isNew ? [armUnheldDeadline(openedAtMs + DEFAULT_WAIT_SECONDS * 1000 - heldBeforeMs, { heldMs: heldTime.heldMs, hold: heldTime.wait }, look)] : [];
  });
  return () => { for (const cancel of cancels) cancel(); };
}

/** The question about `work`, or nothing while all of it waits: then there is nothing for the agent to correct. */
export function runningWorkQuestion(work: readonly RunningWork[]): string | undefined {
  return work.some(({ heldTime }) => heldTime.wait() === undefined) ? RUNNING_WORK_QUESTION : undefined;
}

/** A log that cannot be read says so in the text, because a check never fails
 *  the turn that it wakes. */
async function commandOutput(tasks: Pick<BackgroundWorkRegistry, "readProcessOutput">, logPath: string, processId: string): ReturnType<RunningWork["latestOutput"]> {
  const file = await stat(logPath).catch(() => undefined);
  if (!file?.size) return undefined;
  const atMs = file.mtimeMs;
  try {
    const read = await tasks.readProcessOutput(processId, { limit: OUTPUT_LINES });
    return read.ok ? { atMs, text: redactSecrets(read.text) } : undefined;
  } catch (error) {
    log.warn("running command output could not be read for its check", { processId, error: errorMessage(error) });
    return { atMs, text: "(the output could not be read)" };
  }
}

function nameOf({ summary, description }: RunningWork["meta"]): string {
  const line = (summary ?? description).replace(/\s+/g, " ").trim();
  return line.length > NAME_CHARS ? `${line.slice(0, NAME_CHARS - 3)}...` : line;
}

function waitLine(work: RunningWork): string[] {
  if (work.heldTime.wait() === undefined) return [];
  if (work.kind === "script") return ["<worker>It has not started. It waits for a script worker, because other scripts use all of them.</worker>"];
  const others = work.heldTime.others();
  return [`<processor>It takes turns for processor time with ${others} other ${others === 1 ? "command" : "commands"}.</processor>`];
}

async function workFacts(work: RunningWork): Promise<string> {
  const output = await work.latestOutput();
  const heldMs = work.heldTime.heldMs();
  return [
    `<running_${work.kind}>`,
    `<process_id>${escapeXml(work.meta.id)}</process_id>`,
    `<${NAME_ELEMENT[work.kind]}>${escapeXml(nameOf(work.meta))}</${NAME_ELEMENT[work.kind]}>`,
    `<running_for>${formatDuration(Math.max(0, Date.now() - work.startedAtMs - heldMs))}${heldMs < 1000 ? "" : `, not counting ${formatDuration(heldMs)} of waiting for ${work.kind === "command" ? "processor time" : "a script worker"}`}</running_for>`,
    ...waitLine(work),
    `<last_output>${output ? `${formatDuration(Math.max(0, Date.now() - output.atMs))} ago` : "none yet"}</last_output>`,
    ...(output ? [`<latest_output>\n${escapeXml(output.text.length > OUTPUT_CHARS ? `...${output.text.slice(3 - OUTPUT_CHARS)}` : output.text)}\n</latest_output>`] : []),
    `</running_${work.kind}>`,
  ].join("\n");
}

/** The facts of each item of `work`, one element each. */
export async function runningWorkFacts(work: readonly RunningWork[]): Promise<string> {
  return (await Promise.all(work.map(workFacts))).join("\n");
}
