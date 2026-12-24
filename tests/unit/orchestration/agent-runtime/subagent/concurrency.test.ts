import { afterEach, describe, expect, it, spyOn } from "bun:test";

import type { AgentRunResult, Agent } from "../../../../../src/orchestration/agent-runtime/types.js";
import { createBackgroundWorkRegistry } from "../../../../../src/orchestration/session/control/background-work/background-work.js";
import { createChildSlotRegistry } from "../../../../../src/orchestration/agent-runtime/request/module-services/child-slot-registry.js";
import { createChildSlot } from "../../../../../src/orchestration/modules/subagents/execution/child-slot.js";
import { createSubagentDispatch } from "../../../../../src/orchestration/modules/subagents/execution/tool.js";
import { createNotificationCapture, makeContext, makeDeps, settleDispatchedWork, TEST_RATIONALE } from "./_fixtures.js";

interface ControlledRunner {
  runner: Agent;
  resolve: (result: AgentRunResult) => void;
}

function createControlledRunner(): ControlledRunner {
  const { promise, resolve, reject } = Promise.withResolvers<AgentRunResult>();
  return {
    runner: {
      send(): void {},
      abort(): void {
        reject(new DOMException("The operation was aborted", "AbortError"));
      },
      done: promise,
    },
    resolve,
  };
}

function completedResult(): AgentRunResult {
  return { servedRequests: 0, durationMs: 1, providerSessionKey: "controlled", terminal: { kind: "completed" } };
}

const DISPATCH = {
  persona: "explorer",
  rationale: TEST_RATIONALE,
  prompt: "inspect the relevant code",
};

describe("subagent concurrency reservation", () => {
  afterEach(settleDispatchedWork);

  it("queues at cap and starts automatically when a slot frees", async () => {
    const slots = createChildSlotRegistry(1);
    const controls: ControlledRunner[] = [];
    const secondStarted = Promise.withResolvers<void>();
    const tool = createSubagentDispatch(makeDeps({
      childSlots: slots,
      createRunner: () => {
        const control = createControlledRunner();
        controls.push(control);
        if (controls.length === 2) secondStarted.resolve();
        return control.runner;
      },
    }));

    const first = await tool.execute(DISPATCH, makeContext());
    const second = await tool.execute(DISPATCH, makeContext());

    expect(first.outcome).toBe("ok");
    expect(JSON.parse(first.content).status).toBe("running");
    expect(second.outcome).toBe("ok");
    const queuedAck = JSON.parse(second.content);
    expect(queuedAck.status).toBe("queued");
    expect(queuedAck.queue_position).toBe(1);
    expect(controls).toHaveLength(1);

    controls[0]!.resolve(completedResult());
    await secondStarted.promise;

    expect(controls).toHaveLength(2);
    controls[1]!.resolve(completedResult());
  });

  it("keeps the order of the queue around a cancel, and searches no other request for it", async () => {
    const searched = (waiting: number): number => {
      const slots = createChildSlotRegistry(1);
      const held = slots.acquire();
      const granted: number[] = [];
      const queued = Array.from({ length: waiting }, (_, n) => {
        const request = slots.acquire();
        if (request.status !== "queued") throw new Error("the only slot is held");
        void request.reservation.then(() => { granted.push(n); }, () => {});
        return request;
      });
      let steps = 0;
      using _search = spyOn(Array.prototype, "indexOf").mockImplementation(function (this: unknown[], item: unknown) {
        for (const [index, value] of this.entries()) { steps += 1; if (value === item) return index; }
        return -1;
      });
      queued.at(-1)?.cancel();
      queued.at(-1)?.cancel();
      if (held.status === "acquired") held.reservation.release();
      return steps;
    };
    expect(searched(300)).toBe(searched(30));

    const slots = createChildSlotRegistry(1);
    const first = slots.acquire();
    const [second, third, fourth] = [slots.acquire(), slots.acquire(), slots.acquire()];
    if (first.status !== "acquired" || second?.status !== "queued" || third?.status !== "queued" || fourth?.status !== "queued") throw new Error("one slot serves four requests");
    third.cancel();
    await expect(third.reservation).rejects.toThrow("cancelled while queued");
    first.reservation.release();
    (await second.reservation).release();
    expect(await fourth.reservation).toBeDefined();
  });

  it("checks one wait of a script for each new wait, and lends the slot once", () => {
    const checks = (others: number): number => {
      let checked = 0;
      let foreground = false;
      const slots = createChildSlotRegistry(1);
      const slot = createChildSlot(slots, () => { checked += 1; return foreground; });
      const held = slots.acquire();
      if (held.status === "acquired") slot.hold(held.reservation);
      const ends = Array.from({ length: others }, () => slot.nested.scriptWaits("a background script"));
      expect(slot.lent).toBe(false);
      checked = 0;
      foreground = true;
      ends.push(slot.nested.scriptWaits("a foreground script"));
      expect(slot.lent).toBe(true);
      expect(slots.acquire().status).toBe("acquired");
      for (const end of ends) end();
      return checked;
    };
    expect(checks(30)).toBe(1);
    expect(checks(300)).toBe(1);
  });

  it("lends the slot of a parked child only while one of its scripts waits", () => {
    const slots = createChildSlotRegistry(1);
    const slot = createChildSlot(slots, () => false);
    const held = slots.acquire();
    if (held.status === "acquired") slot.hold(held.reservation);
    slot.nested.scriptWaits("a script that ended")();
    slot.park(true);
    expect(slot.lent).toBe(false);
    slot.park(false);
    slot.nested.scriptWaits("a background script");
    expect(slot.lent).toBe(false);
    slot.park(true);
    expect(slot.lent).toBe(true);
  });

  it("cancels a queued dispatch on teardown without starting it", async () => {
    const slots = createChildSlotRegistry(1);
    const controls: ControlledRunner[] = [];
    const backgroundTasks = createBackgroundWorkRegistry({ kind: "workflow", enqueueNotification: () => {} });
    const tool = createSubagentDispatch(makeDeps({
      backgroundTasks,
      childSlots: slots,
      createRunner: () => {
        const control = createControlledRunner();
        controls.push(control);
        return control.runner;
      },
    }));

    await tool.execute(DISPATCH, makeContext());
    const second = await tool.execute(DISPATCH, makeContext());
    expect(JSON.parse(second.content).status).toBe("queued");

    await backgroundTasks.terminateAll();

    expect(controls).toHaveLength(1);
    const next = await tool.execute(DISPATCH, makeContext());
    expect(JSON.parse(next.content).status).toBe("running");
    controls[1]!.resolve(completedResult());
  });

  it("releases a slot when a child fails", async () => {
    const slots = createChildSlotRegistry(1);
    const controls: ControlledRunner[] = [];
    const notification = createNotificationCapture();
    const tool = createSubagentDispatch(makeDeps({
      backgroundTasks: notification.backgroundTasks,
      childSlots: slots,
      createRunner: () => {
        const control = createControlledRunner();
        controls.push(control);
        return control.runner;
      },
    }));

    await tool.execute(DISPATCH, makeContext());
    controls[0]!.resolve({ servedRequests: 0, durationMs: 1, terminal: { kind: "api_error", message: "provider crashed", recovery: { kind: "none" } } });
    expect(await notification.next).toContain("<status>failed</status>");

    const next = await tool.execute(DISPATCH, makeContext());
    expect(JSON.parse(next.content).status).toBe("running");
    controls[1]!.resolve(completedResult());
  });
});
