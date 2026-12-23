import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test";
import { createDebouncedWriter } from "../../../../src/infra/async/debounced-writer";

describe("createDebouncedWriter", () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it("writes only the latest value one full interval after the last schedule", () => {
    const write = mock(async (_value: string) => {});
    const writer = createDebouncedWriter(write, { intervalMs: 15 });
    writer.schedule("first");
    jest.advanceTimersByTime(8);
    writer.schedule("latest");
    jest.advanceTimersByTime(14);
    expect(write).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(write.mock.calls).toEqual([["latest"]]);
  });

  it("flush writes pending data immediately, cancels the timer and leaves no work for another flush", async () => {
    const write = mock(async (_value: string) => {});
    const writer = createDebouncedWriter(write);
    writer.schedule("pending");
    await writer.flush();
    expect(write.mock.calls).toEqual([["pending"]]);
    expect(jest.getTimerCount()).toBe(0);
    await writer.flush();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("rejects when an immediate flush write fails", async () => {
    const writer = createDebouncedWriter(async () => { throw new Error("write failed"); });
    writer.schedule("data");
    await expect(writer.flush()).rejects.toThrow("write failed");
  });

  it("surfaces a completed timer write failure on the next flush only", async () => {
    const failure = new Error("timer write failed");
    const writer = createDebouncedWriter(async () => { throw failure; }, { intervalMs: 5 });
    writer.schedule("data");
    jest.advanceTimersByTime(5);
    jest.useRealTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await expect(writer.flush()).rejects.toBe(failure);
    await writer.flush();
  });

  function scheduleDuringWrite() {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const events: string[] = [];
    const writer = createDebouncedWriter(async (value: string) => {
      events.push(value);
      await (value === "first" ? first : second).promise;
      events.push(`${value} done`);
    }, { intervalMs: 5 });
    writer.schedule("first");
    jest.advanceTimersByTime(5);
    writer.schedule("second");
    return { writer, first, second, events };
  }

  it("completes a timer-queued write after the first write without a flush", async () => {
    const { first, second, events } = scheduleDuringWrite();
    jest.advanceTimersByTime(5);
    expect(events).toEqual(["first"]);
    second.resolve();
    first.resolve();
    jest.useRealTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events).toEqual(["first", "first done", "second", "second done"]);
  });

  it("flush waits for both the in-flight write and the pending write", async () => {
    const { writer, first, second, events } = scheduleDuringWrite();
    const flushed = writer.flush().then(() => events.push("flushed"));
    expect(events).toEqual(["first"]);
    first.resolve();
    jest.useRealTimers();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(events).toEqual(["first", "first done", "second"]);
    second.resolve();
    await flushed;
    expect(events).toEqual(["first", "first done", "second", "second done", "flushed"]);
  });

  it("rejects flush waiters when an in-flight write fails", async () => {
    const gate = Promise.withResolvers<void>();
    const writer = createDebouncedWriter(() => gate.promise, { intervalMs: 5 });
    writer.schedule("data");
    jest.advanceTimersByTime(5);
    const flushed = writer.flush();
    gate.reject(new Error("in-flight write failed"));
    await expect(flushed).rejects.toThrow("in-flight write failed");
  });

  it("disposes once, discards pending data and ignores later schedules", () => {
    const write = mock(async (_value: string) => {});
    const writer = createDebouncedWriter(write);
    writer.schedule("before");
    writer.dispose();
    expect(jest.getTimerCount()).toBe(0);
    writer.dispose();
    writer.schedule("after");
    // Not runAllTimers: the event-loop lag sampler, which an earlier file can
    // leave running, re-arms itself forever under fake timers.
    jest.runOnlyPendingTimers();
    expect(write).not.toHaveBeenCalled();
  });
});
