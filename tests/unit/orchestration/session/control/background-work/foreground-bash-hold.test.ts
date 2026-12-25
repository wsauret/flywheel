import { describe, expect, it } from "bun:test";

import { createForegroundBashHoldController } from "../../../../../../src/orchestration/session/control/background-work/foreground-bash-hold.js";

describe("foreground Bash hold controller", () => {
  it("rejects duplicate registration and releases the original hold exactly once", async () => {
    const publications: (readonly string[])[] = [];
    const controller = createForegroundBashHoldController((ids) => publications.push(ids));
    const first = controller.register("duplicate");

    expect(() => controller.register("duplicate")).toThrow("duplicate");
    expect(publications).toEqual([["duplicate"]]);
    expect(controller.release("duplicate")).toBe(true);
    await expect(first.released).resolves.toBe("user_detach");
    expect(publications).toEqual([["duplicate"], []]);
    expect(controller.release("duplicate")).toBe(false);
    first.cleanup();
    controller.dispose();
  });

  // A planned replacement's cut interrupts the turn only after this settles,
  // because an interrupt ends a command that is still in its hold.
  it("moves every held command to the background for a replacement and settles once each is tracked", async () => {
    const publications: (readonly string[])[] = [];
    const controller = createForegroundBashHoldController((ids) => publications.push(ids));
    const first = controller.register("toolu_first");
    const second = controller.register("toolu_second");
    first.running();
    second.running();

    let settled = false;
    const transfer = controller.transferForReplacement().then(() => { settled = true; });
    await expect(first.released).resolves.toBe("replacement");
    await expect(second.released).resolves.toBe("replacement");
    expect(publications.at(-1)).toEqual([]);

    // Work admitted after the cut transfers at once and never shows Detach.
    const late = controller.register("toolu_late");
    await expect(late.released).resolves.toBe("replacement");
    expect(publications.at(-1)).toEqual([]);

    first.cleanup();
    await Bun.sleep(1);
    expect(settled).toBe(false);
    second.cleanup();
    await transfer;
    expect(controller.release("toolu_late")).toBe(false);

    // A later pass, such as the stop's, waits for the late command too once
    // it runs.
    late.running();
    let lateSettled = false;
    const stopTransfer = controller.transferForReplacement().then(() => { lateSettled = true; });
    await Bun.sleep(1);
    expect(lateSettled).toBe(false);
    late.cleanup();
    await stopTransfer;
    controller.dispose();
  });

  // A launch that has not started has nothing to move, so the move never
  // waits for it; the cut's interrupt cancels it.
  it("releases a hold whose launch has not started without waiting for it", async () => {
    const controller = createForegroundBashHoldController(() => {});
    const queued = controller.register("toolu_queued");

    await controller.transferForReplacement();
    await expect(queued.released).resolves.toBe("replacement");

    queued.running();
    let settled = false;
    const stopTransfer = controller.transferForReplacement().then(() => { settled = true; });
    await Bun.sleep(1);
    expect(settled).toBe(false);
    queued.cleanup();
    await stopTransfer;
  });

  // The call of a command that exited still prepares its result, and its row
  // still shows the call as running.
  it("keeps the hold of a settled command until cleanup, with nothing left to move", async () => {
    const publications: (readonly string[])[] = [];
    const controller = createForegroundBashHoldController((ids) => publications.push(ids));
    const detached = controller.register("toolu_detached");
    const held = controller.register("toolu_held");
    const moving = controller.register("toolu_moving");
    const [detachedEnded, heldEnded, movingEnded] = [detached, held, moving].map(hold => hold.running());
    detachedEnded?.();
    heldEnded?.();
    expect(publications.at(-1)).toEqual(["toolu_detached", "toolu_held", "toolu_moving"]);

    expect(controller.release("toolu_detached")).toBe(true);
    await expect(detached.released).resolves.toBe("user_detach");
    expect(publications.at(-1)).toEqual(["toolu_held", "toolu_moving"]);

    // A replacement waits only for the command that still runs, and its exit ends that wait.
    let settled = false;
    const transfer = controller.transferForReplacement().then(() => { settled = true; });
    await Bun.sleep(1);
    expect(settled).toBe(false);
    movingEnded?.();
    await transfer;
    expect(publications.at(-1)).toEqual([]);

    for (const hold of [detached, held, moving]) hold.cleanup();
    controller.dispose();
  });

  it("returns idempotent cleanup that cannot remove a later registration", () => {
    const publications: (readonly string[])[] = [];
    const controller = createForegroundBashHoldController((ids) => publications.push(ids));
    const first = controller.register("reused");

    first.cleanup();
    first.cleanup();
    const second = controller.register("reused");
    first.cleanup();

    expect(publications).toEqual([["reused"], [], ["reused"]]);
    expect(controller.release("reused")).toBe(true);
    second.cleanup();
    expect(publications).toEqual([["reused"], [], ["reused"], []]);
  });

  it("waits for natural settlement and rejects disposal while a hold is live", async () => {
    const controller = createForegroundBashHoldController(() => {});
    const hold = controller.register("live");

    expect(() => controller.dispose()).toThrow("live");
    let settled = false;
    const settlement = controller.awaitSettlement().then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    hold.cleanup();
    await settlement;
    controller.dispose();
    expect(() => controller.register("late")).toThrow("disposed");
  });
});
