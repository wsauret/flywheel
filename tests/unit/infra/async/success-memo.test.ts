import { describe, expect, it } from "bun:test";
import { memoizeSuccess } from "../../../../src/infra/async/success-memo.js";

describe("memoizeSuccess", () => {
  it("evicts a rejection, shares the pending retry and caches its success synchronously", async () => {
    const cache = new Map<string, number | Promise<number>>();
    const failed = memoizeSuccess(cache, "key", () => Promise.reject(new Error("read failed")));
    await expect(failed).rejects.toThrow("read failed");
    expect(cache.has("key")).toBe(false);

    const load = Promise.withResolvers<number>();
    let loads = 0;
    const start = (): Promise<number> => {
      loads += 1;
      return load.promise;
    };

    const first = memoizeSuccess(cache, "key", start);
    const second = memoizeSuccess(cache, "key", start);

    expect(second).toBe(first);
    expect(loads).toBe(1);
    load.resolve(7);
    expect(await first).toBe(7);
    expect(cache.get("key")).toBe(7);
    expect(memoizeSuccess(cache, "key", start)).toBe(7);
    expect(loads).toBe(1);
  });

  it("never overwrites an entry that a newer load replaced", async () => {
    const cache = new Map<string, number | Promise<number>>();
    const older = Promise.withResolvers<number>();
    const pending = memoizeSuccess(cache, "key", () => older.promise);

    cache.delete("key");
    const newer = memoizeSuccess(cache, "key", () => Promise.resolve(9));
    expect(await newer).toBe(9);
    older.resolve(7);
    expect(await pending).toBe(7);

    expect(cache.get("key")).toBe(9);
  });

  it("never deletes an entry that a newer load replaced when the older load rejects", async () => {
    const cache = new Map<string, number | Promise<number>>();
    const older = Promise.withResolvers<number>();
    const pending = memoizeSuccess(cache, "key", () => older.promise);

    cache.set("key", 9);
    older.reject(new Error("read failed"));
    await expect(pending).rejects.toThrow("read failed");

    expect(cache.get("key")).toBe(9);
  });
});
