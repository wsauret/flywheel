import { expect, test } from "bun:test";
import { createSuspendedBytes } from "../../../../../src/orchestration/modules/code-mode/invocation/suspended-bytes.js";

const never = new AbortController().signal;

test("states that are loaded take their bytes in order, and one that is stopped first leaves them to the next", async () => {
  const share = createSuspendedBytes(100);
  const suspended = share();
  suspended.hold(60);
  const granted: string[] = [];
  const stop = new AbortController();
  const acquire = (name: string, bytes: number, signal = never) => {
    const own = share();
    return { own, taken: own.acquire(bytes, signal).then(() => { granted.push(name); }) };
  };
  const large = acquire("large", 50, stop.signal);
  const small = acquire("small", 30);
  await Promise.resolve();
  // The small state fits, but the large one came first.
  expect(granted).toEqual([]);
  expect(share().reserve(100)).toBe(40);

  const refused = large.taken.catch((error: Error) => error.message);
  stop.abort(new Error("stopped"));
  expect(await refused).toBe("stopped");
  expect(granted).toEqual([]);
  suspended.hold(0);
  await small.taken;
  const last = acquire("last", 40);
  small.own.hold(0);
  await last.taken;
  expect(granted).toEqual(["small", "last"]);
});
