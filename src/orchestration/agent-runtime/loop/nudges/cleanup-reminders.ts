/**
 * The reminders that ask an agent to free what it made before its turn ends
 * or its handoff runs (PI-AGENT-157): the created Git worktrees
 * (ARCH-TOOLS-060) and the large scratch entries of the turn (ARCH-TOOLS-062).
 * Both need file system reads and Git, which a turn end can await but a
 * handoff admission cannot: it decides while the handoff call streams. So an
 * agent that hands off starts a measurement in the background before each of
 * its requests, which never waits for it, and its handoff admission reads the
 * last measurement that completed. One measurement runs at a time.
 */
import { Log } from "../../../../infra/diagnostics/log.js";
import { loggedOperation } from "../../../../infra/diagnostics/operation-log.js";
import { ownedCommandRunner } from "../../../../infra/owned-command.js";
import { backgroundLauncher } from "../../../../infra/process-supervisor.js";
import { liveExecutionCwd } from "../../types.js";
import { executionEnvironmentOf } from "../../tools/environment/local-environment.js";
import type { AgentLoopOptions } from "../../agent-loop-types.js";
import { createScratchReminder } from "./scratch-reminder.js";
import { worktreeReminder } from "./worktree-reminder.js";

const log = Log.create({ service: "agent-loop" });

/** A measurement that walks a large tree or waits on Git for this long is worth a record at the default level. */
const SLOW_MEASUREMENT_MS = 2_000;

interface CleanupReminders {
  /** Before each request, only in a loop that hands off: starts a measurement
   *  for `atHandoff` in the background, unless one still runs. */
  beforeRequest(): void;
  /** The reminder that refuses a handoff now, by the last measurement, or undefined. */
  atHandoff(): string | undefined;
  /** Measures and answers the reminder that continues the turn, or undefined,
   *  which ends the turn: the next turn counts only the scratch entries
   *  written from the start of this measurement on. */
  atTurnEnd(): Promise<string | undefined>;
  /** Settles when no measurement runs, so none outlives the loop. */
  close(): Promise<void>;
}

type CleanupReminderOptions = Pick<AgentLoopOptions, "background" | "scratchDir" | "launcher" | "providerSessionKey" | "executionCwd" | "currentExecutionCwd" | "executionEnvironment">;

/** An agent that works in a copy of its work tree made nothing on the project's computer. Its landing names what it
 *  leaves behind (`WorkCopy.leftBehind`). */
const NOTHING_HERE: CleanupReminders = { beforeRequest() {}, atHandoff: () => undefined, atTurnEnd: async () => undefined, close: async () => {} };

export function createCleanupReminders(options: CleanupReminderOptions, handsOff: boolean): CleanupReminders {
  if (executionEnvironmentOf(options).workCopy) return NOTHING_HERE;
  const worktrees = options.background?.shell.worktrees;
  const scratch = createScratchReminder(options.scratchDir, options.providerSessionKey);
  // A loop with no launcher runs no command, so it created no worktree that a published check could judge.
  // Nobody waits for these checks, so they run below the service (ARCH-RUNTIME-021).
  const runGit = options.launcher ? ownedCommandRunner(backgroundLauncher(options.launcher)) : undefined;
  const measure = (): Promise<void> => loggedOperation({ log, operation: "cleanup reminder measurement", slowMs: SLOW_MEASUREMENT_MS, fields: { providerSessionKey: options.providerSessionKey } }, async () => {
    await Promise.all([runGit ? worktrees?.refresh(runGit) : undefined, scratch.refresh()]);
  });
  const take = (): string | undefined => {
    const parts = [worktreeReminder(worktrees, liveExecutionCwd(options), options.providerSessionKey), scratch.take()].filter((part) => part !== undefined);
    return parts.length === 0 ? undefined : parts.join("\n\n");
  };
  // The measurement that runs now: measurements share the worktree record and the scratch memo, so they never overlap.
  let running: Promise<void> | undefined;
  const start = (): Promise<void> => {
    const run = measure().finally(() => { if (running === run) running = undefined; });
    running = run;
    return run;
  };
  return {
    beforeRequest() {
      if (handsOff && running === undefined) void start();
    },
    atHandoff: take,
    async atTurnEnd() {
      await running;
      const startedAt = Date.now();
      await start();
      const reminder = take();
      if (reminder === undefined) scratch.turnEnded(startedAt);
      return reminder;
    },
    close: async () => { await running; },
  };
}
