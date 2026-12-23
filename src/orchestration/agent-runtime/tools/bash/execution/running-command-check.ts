/**
 * What an agent reads about its own commands that still run, so that it can
 * decide whether they should (PI-AGENT-174): which commands a check covers,
 * when a new one ends a wait early, their facts, and the question. A check
 * only asks. Nothing here stops, slows, or limits a command, because a build
 * can need hours. The time that a command waits for processor time never
 * counts against it, because no other command would have run meanwhile
 * (PI-AGENT-052).
 */

import { stat } from "node:fs/promises";

import { errorMessage } from "../../../../../infra/diagnostics/error-message.js";
import { Log } from "../../../../../infra/diagnostics/log.js";
import { redactSecrets } from "../../../../../infra/redact-secrets.js";
import { isPersonShellId } from "../../../../../infra/substrate/person-shell.js";
import { formatDuration } from "../../../../../protocol/client/format.js";
import type { BackgroundWorkRegistry } from "../../../../session/control/background-work/background-work.js";
import { escapeXml } from "../../../../session/control/background-work/runtime-notifications.js";
import { DEFAULT_WAIT_SECONDS, type WaitExpiry } from "../../../../session/conversation/turn-end-record.js";
import type { ManagedCommand } from "./managed-command.js";
import { armUnheldDeadline } from "./processor-claims.js";

const log = Log.create({ service: "running-command-check" });

/** A command that has run for less than this is new. Each wake costs a model
 *  request, and one after the five-minute prompt cache expired costs the most,
 *  so only waits on new commands are short: about two for each command. */
export const NEW_COMMAND_SECONDS = 2 * DEFAULT_WAIT_SECONDS;

const PURPOSE_CHARS = 160;
const OUTPUT_LINES = 12;
const OUTPUT_CHARS = 1_000;

const RUNNING_COMMAND_QUESTION = "Do you expect it to take this long? Decide before you wait for it. If the rest of its output would not change what you do next, stop it and continue with what it already wrote. If it is slower than it should be, find out why, or stop it and run a smaller one that answers the question sooner. If it is work that takes this long, such as a build, a test suite, or a benchmark, let it run: do other work, or call process(action='wait') with no visible text.";

/** The agent's running commands. A watch reports by its own events, and a
 *  command that is being stopped needs no decision, so neither is checked. */
export function checkedCommands(tasks: Pick<BackgroundWorkRegistry, "liveCommands"> | undefined): ManagedCommand[] {
  return [...tasks?.liveCommands().values() ?? []].filter((command) =>
    !command.meta.watch && !isPersonShellId(command.meta.toolUseId) && command.stoppedBy() === undefined);
}

/** Calls `look` once one of `commands` that was new as the wait opened has run
 *  for the default wait duration since then. The opening follows from the wait
 *  itself, so a wait that a restart restores ends at the same time. A command
 *  that started later does not end a wait early. Answers the cancel. */
export function armEarlyLook({ seconds, deadlineMs }: WaitExpiry, commands: readonly Pick<ManagedCommand, "startedAtMs" | "heldTime">[], look: () => void): () => void {
  const openedAtMs = deadlineMs - seconds * 1000;
  const cancels = commands.flatMap(({ startedAtMs, heldTime }) => {
    const heldBeforeMs = heldTime.heldMs(openedAtMs);
    const isNew = startedAtMs <= openedAtMs && openedAtMs - startedAtMs - heldBeforeMs < NEW_COMMAND_SECONDS * 1000;
    // An unheld deadline moves by every hold of the command, so the holds before the wait come off it.
    return isNew ? [armUnheldDeadline(openedAtMs + DEFAULT_WAIT_SECONDS * 1000 - heldBeforeMs, heldTime, look)] : [];
  });
  return () => { for (const cancel of cancels) cancel(); };
}

/** The question about `commands`, or nothing while every one of them waits for
 *  processor time: then there is nothing for the agent to correct. */
export function runningCommandQuestion(commands: readonly ManagedCommand[]): string | undefined {
  return commands.some(({ heldTime }) => heldTime.hold() === undefined) ? RUNNING_COMMAND_QUESTION : undefined;
}

/** The end of what a command wrote, and how long ago it last wrote. Undefined
 *  when it wrote nothing yet. A log that cannot be read says so in the text,
 *  because a check never fails the turn that it wakes. */
async function latestOutput(tasks: Pick<BackgroundWorkRegistry, "readProcessOutput">, { logPath, meta }: ManagedCommand): Promise<{ readonly age: string; readonly text: string } | undefined> {
  const file = await stat(logPath).catch(() => undefined);
  if (!file?.size) return undefined;
  const age = formatDuration(Math.max(0, Date.now() - file.mtimeMs));
  try {
    const read = await tasks.readProcessOutput(meta.id, { limit: OUTPUT_LINES });
    if (!read.ok) return undefined;
    const text = redactSecrets(read.text);
    return { age, text: text.length > OUTPUT_CHARS ? `...${text.slice(3 - OUTPUT_CHARS)}` : text };
  } catch (error) {
    log.warn("running command output could not be read for its check", { processId: meta.id, error: errorMessage(error) });
    return { age, text: "(the output could not be read)" };
  }
}

function purposeOf({ summary, description }: ManagedCommand["meta"]): string {
  const line = (summary ?? description).replace(/\s+/g, " ").trim();
  return line.length > PURPOSE_CHARS ? `${line.slice(0, PURPOSE_CHARS - 3)}...` : line;
}

async function commandFacts(tasks: Pick<BackgroundWorkRegistry, "readProcessOutput">, command: ManagedCommand): Promise<string> {
  const output = await latestOutput(tasks, command);
  const heldMs = command.heldTime.heldMs();
  const hold = command.heldTime.hold();
  return [
    "<running_command>",
    `<process_id>${escapeXml(command.meta.id)}</process_id>`,
    `<purpose>${escapeXml(purposeOf(command.meta))}</purpose>`,
    `<running_for>${formatDuration(Math.max(0, Date.now() - command.startedAtMs - heldMs))}${heldMs < 1000 ? "" : `, not counting ${formatDuration(heldMs)} of waiting for processor time`}</running_for>`,
    ...(hold ? [`<processor>It waits for processor time, with ${hold.ahead} ${hold.ahead === 1 ? "command" : "commands"} ahead of it.</processor>`] : []),
    `<last_output>${output ? `${output.age} ago` : "none yet"}</last_output>`,
    ...(output ? [`<latest_output>\n${escapeXml(output.text)}\n</latest_output>`] : []),
    "</running_command>",
  ].join("\n");
}

/** The facts of each of `commands`, one element each. */
export async function runningCommandFacts(tasks: Pick<BackgroundWorkRegistry, "readProcessOutput">, commands: readonly ManagedCommand[]): Promise<string> {
  return (await Promise.all(commands.map((command) => commandFacts(tasks, command)))).join("\n");
}
