import { describe, expect, it } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createStatusLine } from "../../../scripts/status-line.js";
import { enterValidationLane, laneBlocker, liveTickets, ticketName, type LaneKind, type LaneTicket } from "../../../scripts/validation-lane.js";
import { sanitizeTerminalOutput } from "../../../src/infra/substrate/output/control-characters.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

// A pid no process holds: pid_max on every supported platform is far below it.
const DEAD_PID = 2_000_000_000;

function laneDir(): string {
  return temporaryDirectory("flywheel-validation-lane-");
}

/** A queue in arrival order, one ticket for each kind. Each label is the
 *  ticket's position in the queue. */
function queueOf(...kinds: readonly LaneKind[]): LaneTicket[] {
  return kinds.map((kind, index) => ({ name: ticketName(1_000 + index, process.pid), pid: process.pid, label: String(index), kind, enteredAt: 1_000 + index }));
}

/** For each ticket of the queue, the position of the ticket it waits for, or
 *  "start" when it may start. */
function admissions(...kinds: readonly LaneKind[]): (number | "start")[] {
  const queue = queueOf(...kinds);
  return queue.map((ticket) => {
    const blocker = laneBlocker(queue, ticket.name);
    return blocker === undefined ? "start" : queue.indexOf(blocker);
  });
}

describe("laneBlocker", () => {
  it("starts two shared runs together and holds a third behind a shared run", () => {
    expect(admissions("shared", "shared", "shared")).toEqual(["start", "start", 0]);
    expect(admissions("light", "shared", "light", "shared", "shared")).toEqual(["start", "start", "start", "start", 1]);
  });

  it("starts a light run behind waiting shared runs", () => {
    expect(admissions("shared", "shared", "shared", "light").at(-1)).toBe("start");
  });

  it("holds shared and light runs behind an earlier exclusive run, whether or not it has started", () => {
    expect(admissions("exclusive", "shared", "light")).toEqual(["start", 0, 0]);
    expect(admissions("shared", "exclusive", "shared", "light")).toEqual(["start", 0, 1, 1]);
  });

  it("holds an exclusive run behind any earlier run", () => {
    expect(admissions("light", "exclusive")).toEqual(["start", 0]);
    expect(admissions("shared", "exclusive")).toEqual(["start", 0]);
    expect(admissions("exclusive", "exclusive")).toEqual(["start", 0]);
  });
});

describe("validation lane", () => {
  it("reads a ticket without a valid kind as exclusive", () => {
    const directory = laneDir();
    const contents = [JSON.stringify({ label: "old", pid: process.pid }), JSON.stringify({ label: "unknown", pid: process.pid, kind: "other" }), "", JSON.stringify({ label: "new", pid: process.pid, kind: "light" })];
    for (const [index, content] of contents.entries()) writeFileSync(join(directory, ticketName(1_000 + index, process.pid)), content);
    expect(liveTickets(directory).map(({ label, kind }) => [label, kind])).toEqual([["old", "exclusive"], ["unknown", "exclusive"], ["?", "exclusive"], ["new", "light"]]);
  });

  it("admits a second shared run at once beside a live one", async () => {
    const directory = laneDir();
    let written = "";
    const holder = join(directory, ticketName(Date.now() - 10_000, process.ppid));
    writeFileSync(holder, JSON.stringify({ label: "lint", pid: process.ppid, kind: "shared" }));
    const entering = enterValidationLane("test", { kind: "shared", directory, status: createStatusLine((text) => { written += text; }, () => undefined), pollMs: 5 });
    const admitted = await Promise.race([entering.then(() => true), Bun.sleep(20).then(() => false)]);
    // A run that still waits must be let in before the test ends, or it polls a removed directory.
    rmSync(holder);
    const leave = await entering;
    try {
      expect(admitted).toBe(true);
      expect(written).toBe("");
      expect(liveTickets(directory).map(({ label, kind }) => [label, kind])).toEqual([["test", "shared"]]);
    } finally {
      leave();
    }
  });

  it("removes dead tickets and waits for the earliest live holder to leave", async () => {
    const directory = laneDir();
    const dead = ticketName(1_000, DEAD_PID);
    let written = "";
    const holder = ticketName(Date.now() - 10_000, process.ppid);
    writeFileSync(join(directory, dead), JSON.stringify({ label: "build", pid: DEAD_PID }));
    writeFileSync(join(directory, holder), JSON.stringify({ label: "lint", pid: process.ppid }));
    expect(liveTickets(directory).map((ticket) => ticket.label)).toEqual(["lint"]);
    expect(existsSync(join(directory, dead))).toBe(false);
    let admitted = false;
    const entering = enterValidationLane("test", { directory, status: createStatusLine((text) => { written += text; }, () => undefined), pollMs: 5 }).then((leave) => {
      admitted = true;
      return leave;
    });
    await Bun.sleep(20);
    const waiting = !admitted;
    const shownWhileWaiting = sanitizeTerminalOutput(written);
    rmSync(join(directory, holder));
    const leave = await entering;
    try {
      expect(waiting).toBe(true);
      expect(shownWhileWaiting).toMatch(/^validation lane: test waiting for lint \(pid \d+, \d+s in\)$/);
      expect(sanitizeTerminalOutput(written)).toMatch(/^validation lane: admitted test after \d+s\n$/);
      expect(liveTickets(directory)).toHaveLength(1);
    } finally {
      leave();
    }
    expect(liveTickets(directory)).toHaveLength(0);
  });

  it("admits immediately when the lane is empty and says nothing", async () => {
    const directory = laneDir();
    let written = "";
    const leave = await enterValidationLane("lint", { directory, status: createStatusLine((text) => { written += text; }) });
    try {
      expect(written).toBe("");
      expect(liveTickets(directory).map((ticket) => ticket.pid)).toEqual([process.pid]);
    } finally {
      leave();
    }
  });
});
