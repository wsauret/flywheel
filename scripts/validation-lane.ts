/** One validation lane per user per machine.
 *
 *  `bun run lint`, `bun run test`, every `bun run test:integration:*` mode, and
 *  `bun run test:perf` are heavy, and several sessions and worktrees start them
 *  at the same time. Without a queue they saturate the machine and stall every
 *  interactive Flywheel process on it. The lane admits runs by kind:
 *
 *  - `exclusive`, such as the perf gate and the integration suite, runs alone.
 *    It waits for every earlier run, and every later run waits for it.
 *  - `shared`, such as lint and a unit test run with several workers, runs
 *    beside one other shared run. Each takes about half of the cores
 *    (`sharedRunWorkers`).
 *  - `light`, a unit test run with one worker, waits only for an earlier
 *    exclusive run, so it passes the shared runs that still wait.
 *
 *  A run that must wait says which run it is waiting for, and starts its own
 *  clocks only once it has been admitted, so waiting never counts against a
 *  duration budget.
 *
 *  The queue is a directory of ticket files. A ticket's name orders it (its
 *  arrival time in milliseconds, then its pid), and its content gives its kind.
 *  Admission follows from the ordered kinds of the live tickets alone
 *  (`laneBlocker`), so every waiter reaches the same answer and no ticket
 *  records whether its run has started. A run that exits or dies leaves a
 *  ticket nobody answers for, and the next scan removes it, so a crash never
 *  wedges the lane. The lane lives in the user's temp directory, which is the
 *  machine-wide scope every worktree and clone shares. */

import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isProcessAlive } from "../src/infra/platform/process-liveness.js";
import { createStatusLine, type StatusLine } from "./status-line.js";

/** How a run shares the machine with other runs; the file header has the rules. */
export type LaneKind = "exclusive" | "shared" | "light";

export interface LaneTicket {
  readonly name: string;
  readonly pid: number;
  readonly label: string;
  readonly kind: LaneKind;
  readonly enteredAt: number;
}

const TICKET_PATTERN = /^(\d{13,})-(\d+)\.json$/;
/** Two shared runs fit on the machine together. A third would save little
 *  waiting and slow down the other two. */
const MAX_SHARED_RUNS = 2;
const POLL_MS = 500;
const REPORT_EVERY_MS = 5_000;

function defaultLaneDirectory(): string {
  return join(tmpdir(), "flywheel-validation-lane");
}

export function ticketName(enteredAt: number, pid: number): string {
  return `${String(enteredAt).padStart(13, "0")}-${pid}.json`;
}

/** The live tickets in arrival order. A ticket whose process is gone is
 *  removed on sight, by whichever waiter sees it first; two waiters removing
 *  the same dead ticket is fine, absence is the outcome both wanted.
 *
 *  A ticket without a readable kind is exclusive. A checkout at an older commit
 *  writes tickets without a kind and starts only when its ticket is the
 *  earliest, so the exclusive rules are the ones it already follows, and old and
 *  new checkouts agree on who runs. */
export function liveTickets(directory: string): LaneTicket[] {
  const tickets: LaneTicket[] = [];
  for (const name of readdirSync(directory).sort()) {
    const match = TICKET_PATTERN.exec(name);
    if (!match) continue;
    const pid = Number(match[2]);
    if (!isProcessAlive(pid)) {
      try { unlinkSync(join(directory, name)); } catch { /* another waiter removed it first */ }
      continue;
    }
    let label = "?";
    let kind: LaneKind = "exclusive";
    try {
      const record: unknown = JSON.parse(readFileSync(join(directory, name), "utf8"));
      if (typeof record === "object" && record !== null) {
        if ("label" in record && typeof record.label === "string") label = record.label;
        if ("kind" in record && (record.kind === "shared" || record.kind === "light")) kind = record.kind;
      }
    } catch { /* a ticket mid-rename reads empty; its name still orders it */ }
    tickets.push({ name, pid, label, kind, enteredAt: Number(match[1]) });
  }
  return tickets;
}

/** The earliest ticket that the ticket `name` waits for, or undefined when its
 *  run may start. `queue` holds the live tickets in arrival order. Throws when
 *  `name` is not one of them. */
export function laneBlocker(queue: readonly LaneTicket[], name: string): LaneTicket | undefined {
  const position = queue.findIndex((ticket) => ticket.name === name);
  if (position === -1) throw new Error(`validation lane ticket ${name} disappeared while waiting`);
  const { kind } = queue[position]!;
  const earlier = queue.slice(0, position);
  if (kind === "exclusive") return earlier[0];
  const exclusive = earlier.find((ticket) => ticket.kind === "exclusive");
  if (exclusive !== undefined || kind === "light") return exclusive;
  const shared = earlier.filter((ticket) => ticket.kind === "shared");
  return shared.length >= MAX_SHARED_RUNS ? shared[0] : undefined;
}

/** How many processes a shared run keeps busy at a time: half of the cores but
 *  one, so that two shared runs together leave a core free. The floor of 4
 *  keeps a small machine, such as a hosted CI runner, at full speed. */
export function sharedRunWorkers(cores: number = navigator.hardwareConcurrency): number {
  return Math.max(4, Math.min(10, Math.floor((cores - 1) / 2)));
}

/** Enter the lane and resolve once admitted. A run that names no `kind` is
 *  exclusive. A wait shows as one status line, which the admission replaces.
 *  The returned function leaves the lane; it also runs at process exit so a run
 *  that exits from a signal handler or a failure path still hands the lane on. */
export async function enterValidationLane(
  label: string,
  options: { readonly kind?: LaneKind; readonly directory?: string; readonly status?: StatusLine; readonly pollMs?: number } = {},
): Promise<() => void> {
  const kind = options.kind ?? "exclusive";
  const directory = options.directory ?? defaultLaneDirectory();
  const status = options.status ?? createStatusLine();
  mkdirSync(directory, { recursive: true });
  const mine = ticketName(Date.now(), process.pid);
  // Written under a name the pattern rejects, then renamed: a scan never sees a
  // half-written ticket under a name that would order it.
  const staging = join(directory, `staging-${process.pid}`);
  writeFileSync(staging, JSON.stringify({ label, pid: process.pid, kind }));
  renameSync(staging, join(directory, mine));

  let left = false;
  const leave = (): void => {
    if (left) return;
    left = true;
    process.off("exit", leave);
    try { unlinkSync(join(directory, mine)); } catch { /* already swept as dead, or removed by us */ }
  };
  process.on("exit", leave);

  let lastReport = 0;
  const waitingSince = Date.now();
  for (;;) {
    const queue = liveTickets(directory);
    const blocker = laneBlocker(queue, mine);
    if (blocker === undefined) {
      if (lastReport !== 0) {
        status.clear();
        status.print(`validation lane: admitted ${label} after ${Math.round((Date.now() - waitingSince) / 1000)}s`);
      }
      return leave;
    }
    const now = Date.now();
    if (now - lastReport >= REPORT_EVERY_MS) {
      lastReport = now;
      const others = queue.findIndex((ticket) => ticket.name === mine) - 1;
      const ahead = others === 0 ? "" : `, ${others} more ahead`;
      status.show(`validation lane: ${label} waiting for ${blocker.label} (pid ${blocker.pid}, ${Math.round((now - blocker.enteredAt) / 1000)}s in)${ahead}`);
    }
    await Bun.sleep(options.pollMs ?? POLL_MS);
  }
}
