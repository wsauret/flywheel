import { describe, expect, it } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { enterValidationLane, liveTickets, ticketName } from "../../../scripts/validation-lane.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

// A pid no process holds: pid_max on every supported platform is far below it.
const DEAD_PID = 2_000_000_000;

function laneDir(): string {
  return temporaryDirectory("flywheel-validation-lane-");
}

describe("validation lane", () => {
  it("removes dead tickets and waits for the earliest live holder to leave", async () => {
    const directory = laneDir();
    const dead = ticketName(1_000, DEAD_PID);
    const reports: string[] = [];
    const holder = ticketName(Date.now() - 10_000, process.ppid);
    writeFileSync(join(directory, dead), JSON.stringify({ label: "build", pid: DEAD_PID }));
    writeFileSync(join(directory, holder), JSON.stringify({ label: "lint", pid: process.ppid }));
    expect(liveTickets(directory).map((ticket) => ticket.label)).toEqual(["lint"]);
    expect(existsSync(join(directory, dead))).toBe(false);
    let admitted = false;
    const entering = enterValidationLane("test", { directory, report: (line) => reports.push(line), pollMs: 5 }).then((leave) => {
      admitted = true;
      return leave;
    });
    await Bun.sleep(20);
    const waiting = !admitted;
    rmSync(join(directory, holder));
    const leave = await entering;
    try {
      expect(waiting).toBe(true);
      expect(reports[0]).toMatch(/^validation lane: test waiting for lint \(pid \d+, \d+s in\)$/);
      expect(reports[1]).toMatch(/^validation lane: admitted test after \d+s$/);
      expect(liveTickets(directory)).toHaveLength(1);
    } finally {
      leave();
    }
    expect(liveTickets(directory)).toHaveLength(0);
  });

  it("admits immediately when the lane is empty and says nothing", async () => {
    const directory = laneDir();
    const reports: string[] = [];
    const leave = await enterValidationLane("lint", { directory, report: (line) => reports.push(line) });
    try {
      expect(reports).toEqual([]);
      expect(liveTickets(directory).map((ticket) => ticket.pid)).toEqual([process.pid]);
    } finally {
      leave();
    }
  });
});
