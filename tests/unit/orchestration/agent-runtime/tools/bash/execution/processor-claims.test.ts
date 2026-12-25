import { afterEach, describe, expect, it, jest, setSystemTime } from "bun:test";
import type { CommandHandover } from "../../../../../../../src/infra/supervision/launch/command-handover.js";
import type { HandoverAnswer } from "../../../../../../../src/infra/supervision/launch/owned-subprocess.js";
import { armUnheldDeadline } from "../../../../../../../src/orchestration/agent-runtime/tools/bash/execution/processor-claims.js";
import { freshProcessorClaims } from "../../../../../../helpers/processor-claims.js";
import { makeMockOwnedProcess, type OwnedExit } from "../_bash-fixtures.js";

const EXIT: OwnedExit = { code: 0, signal: null, statusOf: "payload", ownership: "surrendered" };
const REQUEST: CommandHandover = { channel: "channel", recordPath: "/scratch/record.json", userDataRoot: "/scratch/account" };

function running(token: string, handOver?: (request: CommandHandover) => Promise<HandoverAnswer>) {
  const exit = Promise.withResolvers<OwnedExit>();
  return { exit, owned: makeMockOwnedProcess({ token, exited: exit.promise, ...(handOver ? { handOver } : {}) }) };
}

/** The container waits for its turn, beside three others, and was held for
 *  `heldMs` before now. */
const turn = (token: string, heldMs = 0) => ({ token, others: 3, held: true, heldMs });

describe("processor claims", () => {
  afterEach(() => {
    setSystemTime();
  });

  it("ends a claim when the next build takes the command, and keeps it when the handover is not acknowledged", async () => {
    const claims = await freshProcessorClaims();
    let answer: HandoverAnswer = { kind: "unacknowledged" };
    const { owned } = running("owned:a", async () => answer);
    const claimed = claims.claim(owned, { order: 1, exempt: false });
    await claimed.handOver?.(REQUEST);
    expect(claims.claims()).toHaveLength(1);
    answer = { kind: "handed_over" };
    await claimed.handOver?.(REQUEST);
    expect(claims.claims()).toEqual([]);
  });

  it("shows a command that takes turns until its turns end, and tells only the sessions whose commands began or ended them", async () => {
    setSystemTime(1_000);
    const claims = await freshProcessorClaims();
    const told: string[] = [];
    claims.onHoldsChanged((sessionId) => { told.push(sessionId); });
    claims.claim(running("owned:new").owned, { order: 20, exempt: false, sessionId: "s-1", toolUseId: "toolu_new" });
    claims.claim(running("owned:old").owned, { order: 10, exempt: false, sessionId: "s-1", toolUseId: "toolu_old" });
    claims.claim(running("owned:other").owned, { order: 30, exempt: false, sessionId: "s-2", toolUseId: "toolu_other" });
    const old = claims.heldTime("owned:old");

    claims.applyTurns([turn("owned:new"), turn("owned:old"), turn("owned:gone")]);
    expect(claims.heldToolCallIds("s-1")).toEqual(["toolu_old", "toolu_new"]);
    expect(claims.heldToolCallIds("s-2")).toEqual([]);
    expect(told).toEqual(["s-1"]);

    // A command that runs its turn still takes turns, so no status changes.
    setSystemTime(1_300);
    let waited = false;
    void old.wait()?.then(() => { waited = true; });
    claims.applyTurns([turn("owned:new"), { ...turn("owned:old", 300), others: 5, held: false }]);
    expect(claims.heldToolCallIds("s-1")).toEqual(["toolu_old", "toolu_new"]);
    expect(told).toEqual(["s-1"]);
    expect([old.hold(), old.others(), old.heldMs()]).toEqual([undefined, 5, 300]);

    // The next hold adds to the first, up to any earlier moment too.
    setSystemTime(2_000);
    claims.applyTurns([turn("owned:new"), turn("owned:old", 300)]);
    setSystemTime(2_100);
    expect([900, 1_100, 1_500, 2_050, 2_100].map((untilMs) => old.heldMs(untilMs))).toEqual([0, 100, 300, 350, 400]);
    claims.applyTurns([turn("owned:new"), { ...turn("owned:old", 400), held: false }]);
    setSystemTime(3_000);
    expect([900, 1_100, 1_500, 2_050, 3_000].map((untilMs) => old.heldMs(untilMs))).toEqual([0, 100, 300, 350, 400]);

    await Promise.resolve();
    expect(waited).toBe(false);
    // Its turns ended, and what it was held for still counts.
    claims.applyTurns([turn("owned:new"), { token: "owned:old", held: false, heldMs: 400 }]);
    await Promise.resolve();
    expect(waited).toBe(true);
    expect([old.wait(), old.heldMs()]).toEqual([undefined, 400]);
    expect(claims.heldToolCallIds("s-1")).toEqual(["toolu_new"]);
    expect(told).toEqual(["s-1", "s-1"]);
    expect(claims.heldTime("owned:unknown").heldMs()).toBe(0);
  });

  it("takes how long a command was held from the account, whenever its word arrives", async () => {
    setSystemTime(1_000);
    const claims = await freshProcessorClaims();
    claims.claim(running("owned:a").owned, { order: 1, exempt: false });
    const held = claims.heldTime("owned:a");
    // A stalled executor hears the start and the end of two holds at once.
    setSystemTime(9_000);
    for (const turns of [[turn("owned:a")], [{ ...turn("owned:a", 3_000), held: false }], [turn("owned:a", 3_000)], [{ ...turn("owned:a", 5_000), held: false }]]) claims.applyTurns(turns);
    expect(held.heldMs()).toBe(5_000);
    // A hold it learns of late, and one that it hears again.
    claims.applyTurns([turn("owned:a", 5_700)]);
    setSystemTime(9_200);
    expect(held.heldMs()).toBe(5_900);
    claims.applyTurns([turn("owned:a", 6_000)]);
    setSystemTime(9_300);
    expect(held.heldMs()).toBe(6_100);
  });

  it("keeps a container's place and hold under the host's exemption until owned exit", async () => {
    setSystemTime(2_000);
    const claims = await freshProcessorClaims();
    const { owned, exit } = running("owned:kept");
    claims.claim(owned, { order: 7, exempt: false, sessionId: "s-1", toolUseId: "toolu_kept" });
    expect(claims.claims()).toEqual([{ token: "owned:kept", pid: owned.pid, order: 7, exempt: false }]);
    claims.applyTurns([turn("owned:kept")]);
    setSystemTime(2_050);
    claims.claim(owned, { order: 99, exempt: true, sessionId: "s-1", toolUseId: "toolu_kept" });
    expect(claims.claims()).toEqual([{ token: "owned:kept", pid: owned.pid, order: 7, exempt: true }]);
    expect(claims.heldTime("owned:kept").heldMs()).toBe(50);
    expect(claims.heldToolCallIds("s-1")).toEqual(["toolu_kept"]);
    exit.resolve(EXIT);
    await exit.promise;
    expect(claims.claims()).toEqual([]);
    expect(claims.heldToolCallIds("s-1")).toEqual([]);
  });
});

describe("a deadline that counts only time not held", () => {
  it("moves later by the hold, at the release of the hold", async () => {
    // The clock is faked, so a stall of a slow runner's event loop cannot use up the deadline that remains after the
    // release.
    jest.useFakeTimers();
    try {
      const claims = await freshProcessorClaims();
      const { owned } = running("owned:a");
      claims.claim(owned, { order: 1, exempt: false });
      claims.applyTurns([turn("owned:a")]);
      let expired = false;
      const cancel = armUnheldDeadline(Date.now() + 5, claims.heldTime("owned:a"), () => { expired = true; });
      try {
        jest.advanceTimersByTime(25);
        expect(expired).toBe(false);
        const released = claims.heldTime("owned:a").hold();
        claims.applyTurns([{ token: "owned:a", held: false, heldMs: 25 }]);
        // The deadline arms again when the release settles.
        await released;
        // 25 ms were held, so 5 ms of the deadline remain.
        jest.advanceTimersByTime(4);
        expect(expired).toBe(false);
        jest.advanceTimersByTime(1);
        expect(expired).toBe(true);
      } finally {
        cancel();
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it("counts the turns that a command runs between its holds", async () => {
    jest.useFakeTimers();
    try {
      const claims = await freshProcessorClaims();
      claims.claim(running("owned:a").owned, { order: 1, exempt: false });
      const heldTime = claims.heldTime("owned:a");
      let expired = false;
      const cancel = armUnheldDeadline(Date.now() + 2_500, heldTime, () => { expired = true; });
      try {
        // Each cycle holds the command for three seconds and runs it for one.
        for (let cycle = 0; cycle < 2; cycle += 1) {
          claims.applyTurns([turn("owned:a", cycle * 3_000)]);
          jest.advanceTimersByTime(3_000);
          const released = heldTime.hold();
          claims.applyTurns([{ ...turn("owned:a", (cycle + 1) * 3_000), held: false }]);
          await released;
          jest.advanceTimersByTime(1_000);
        }
        expect(expired).toBe(false);
        // Half a second is left, which it runs although its turns go on.
        jest.advanceTimersByTime(499);
        expect(expired).toBe(false);
        jest.advanceTimersByTime(1);
        expect(expired).toBe(true);
      } finally {
        cancel();
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it("does not expire when it falls due while the account cannot be heard, and counts the holds of that time once it can", async () => {
    jest.useFakeTimers();
    try {
      const claims = await freshProcessorClaims();
      claims.claim(running("owned:a").owned, { order: 1, exempt: false });
      claims.claim(running("owned:chat").owned, { order: 2, exempt: true });
      const expired: string[] = [];
      const arm = (token: string) => armUnheldDeadline(Date.now() + 4_000, claims.heldTime(token), () => { expired.push(token); });
      const cancels = [arm("owned:a"), arm("owned:chat")];
      try {
        jest.advanceTimersByTime(1_000);
        claims.accountDetached();
        // The account holds a for five of the next six seconds. A chat's own command is never held, so its deadline stands.
        jest.advanceTimersByTime(6_000);
        expect(expired).toEqual(["owned:chat"]);
        const heard = claims.heldTime("owned:a").hold();
        claims.applyTurns([{ ...turn("owned:a", 5_000), held: false }]);
        await heard;
        // It ran for two seconds, so two are left.
        jest.advanceTimersByTime(1_999);
        expect(expired).toEqual(["owned:chat"]);
        jest.advanceTimersByTime(1);
        expect(expired).toEqual(["owned:chat", "owned:a"]);
      } finally {
        for (const cancel of cancels) cancel();
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it("counts holds whose word arrives in a stalled event loop only after the timer of the deadline ran", async () => {
    jest.useFakeTimers();
    try {
      const claims = await freshProcessorClaims();
      claims.claim(running("owned:a").owned, { order: 1, exempt: false });
      let expired = false;
      const cancel = armUnheldDeadline(Date.now() + 4_000, claims.heldTime("owned:a"), () => { expired = true; });
      try {
        // The loop stalls for five seconds. The timer that fell due runs first, and the loop then reads the messages of
        // the stall together.
        jest.setSystemTime(Date.now() + 5_000);
        jest.advanceTimersByTime(4_000);
        expect(expired).toBe(false);
        for (const turns of [[turn("owned:a")], [{ ...turn("owned:a", 7_000), held: false }]]) claims.applyTurns(turns);
        // It ran for two of the nine seconds, so two are left.
        jest.advanceTimersByTime(1_999);
        expect(expired).toBe(false);
        jest.advanceTimersByTime(1);
        expect(expired).toBe(true);
      } finally {
        cancel();
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it("expires at once when a deadline not held is already past", async () => {
    let expired = false;
    armUnheldDeadline(Date.now() - 1, (await freshProcessorClaims()).heldTime("owned:none"), () => { expired = true; });
    expect(expired).toBe(true);
  });
});
