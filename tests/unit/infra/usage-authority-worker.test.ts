import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { rmSync, writeFileSync } from "node:fs";
import { subscriptionUsageAuthorityDbFile } from "../../../src/infra/platform/files/paths.js";
import { usageAuthorityHere, usageAuthorityOnWorker } from "../../../src/infra/providers/llm/usage/usage-authority-host.js";
import type { MeasuredUsageEntry } from "../../../src/infra/providers/llm/usage/usage-entry.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();
const occurredAt = "2025-01-15T12:00:00.000Z";
const range = { startMs: Date.parse(occurredAt), endMs: Date.parse(occurredAt) + 1 };

function entry(attempt: number, overrides: Partial<MeasuredUsageEntry> = {}): MeasuredUsageEntry {
  return {
    attemptId: `00000000-0000-4000-8000-${String(attempt).padStart(12, "0")}`,
    occurredAt,
    profileId: "default",
    currency: "USD", coverage: "complete",
    attribution: { kind: "candidate", providerId: "anthropic_api" },
    spendMode: "direct_api",
    credentialLineage: "00000000-0000-4000-8000-000000000002",
    model: "claude-sonnet-4",
    tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 0 },
    classification: "real_spend",
    price: { kind: "priced", estimatedUsd: 0.25, rateCard: { inputPerMillionUsd: 3 }, provenance: "live" },
    ...overrides,
  };
}

function profile() {
  const directory = temporaryDirectory("usage-authority-worker-");
  return { id: "default", directory, dbFile: subscriptionUsageAuthorityDbFile(directory) };
}

/** Every Worker that starts until the scope ends. */
function recordWorkers() {
  const original = globalThis.Worker;
  const started: Worker[] = [];
  const Recording = class extends original {
    constructor(specifier: string | URL, options?: WorkerOptions) {
      super(specifier, options);
      started.push(this);
    }
  };
  Object.defineProperty(globalThis, "Worker", { configurable: true, writable: true, value: Recording });
  return { started, [Symbol.dispose]: () => { Object.defineProperty(globalThis, "Worker", { configurable: true, writable: true, value: original }); } };
}

/** Holds the write lock of the database, as a write of another process does. */
function writeLock(dbFile: string) {
  const db = new Database(dbFile);
  db.exec("begin immediate");
  return { [Symbol.dispose]: () => { db.close(); } };
}

/** The message of the failure. A Bun matcher that waits for a promise itself can hang on one that a Worker message
 *  settles, so every case here awaits first and asserts after. */
const refusal = (call: Promise<unknown>) => call.then(() => "no refusal", (error: Error) => error.message);

function ledgerAttempts(directory: string): number {
  const db = new Database(subscriptionUsageAuthorityDbFile(directory), { readonly: true });
  try {
    return db.query<{ attempts: number }, []>("select count(*) attempts from usage_ledger").get()!.attempts;
  } finally {
    db.close();
  }
}

describe("usage authority on a Worker", () => {
  test("takes the same entry again as a no-op and refuses a different entry of the same attempt", async () => {
    await using cleanup = new AsyncDisposableStack();
    const authority = cleanup.adopt(usageAuthorityOnWorker(profile()), (hosted) => hosted.close());
    expect(await authority.call("append", entry(1))).toEqual({ kind: "appended" });
    expect(await authority.call("append", entry(1))).toEqual({ kind: "duplicate" });
    expect(await refusal(authority.call("append", entry(1, { model: "different" })))).toBe(`Usage attempt ${entry(1).attemptId} conflicts with its existing ledger entry`);
    expect((await authority.call("rangeEntries", range)).groups).toMatchObject([{ model: "claude-sonnet-4", attempts: 1 }]);
  });

  test("refuses each call with the reason while the file does not open, on one Worker, and opens it once the fault is gone", async () => {
    using workers = recordWorkers();
    await using cleanup = new AsyncDisposableStack();
    const captured = profile();
    writeFileSync(captured.dbFile, "this is not a database file, and the authority must not replace it");
    const authority = cleanup.adopt(usageAuthorityOnWorker(captured), (hosted) => hosted.close());
    for (let attempt = 0; attempt < 8; attempt += 1) expect(await refusal(authority.call("append", entry(1)))).toContain("file is not a database");
    rmSync(captured.dbFile);
    expect(await authority.call("append", entry(1))).toEqual({ kind: "appended" });
    expect(workers.started).toHaveLength(1);
  });

  test("a Worker that ends fails the call that it holds, and a new Worker serves the next call", async () => {
    using workers = recordWorkers();
    await using cleanup = new AsyncDisposableStack();
    const captured = profile();
    const authority = cleanup.adopt(usageAuthorityOnWorker(captured), (hosted) => hosted.close());
    await authority.call("append", entry(1));
    const held = (() => {
      using _lock = writeLock(captured.dbFile);
      const call = refusal(authority.call("append", entry(2)));
      workers.started[0]!.terminate();
      return call;
    })();
    expect(await held).toBe("the usage-authority Worker ended before it answered");
    // The caller cannot know whether the ledger took the entry, so it appends the entry again.
    await authority.call("append", entry(2));
    expect(workers.started).toHaveLength(2);
    expect((await authority.call("rangeEntries", range)).groups).toMatchObject([{ attempts: 2 }]);
  });

  test("close resolves after the appends already made, and the ledger holds all of them", async () => {
    const captured = profile();
    const authority = usageAuthorityOnWorker(captured);
    const settled: string[] = [];
    const append = async (attempt: number) => { settled.push((await authority.call("append", entry(attempt))).kind); };
    const appends = Array.from({ length: 20 }, (_, index) => append(index + 1));
    await authority.close();
    expect(settled).toEqual(Array.from({ length: 20 }, () => "appended"));
    await Promise.all(appends);
    expect(ledgerAttempts(captured.directory)).toBe(20);
    expect(await refusal(authority.call("append", entry(21)))).toBe("the usage-authority Worker is closed");
  });

  test("waits for the lock of another process longer than an authority on the calling thread does", async () => {
    await using cleanup = new AsyncDisposableStack();
    const captured = profile();
    const onWorker = cleanup.adopt(usageAuthorityOnWorker(captured), (hosted) => hosted.close());
    const here = cleanup.adopt(usageAuthorityHere(captured), (hosted) => hosted.close());
    await onWorker.call("metadata");
    await here.call("metadata");
    const { waiting, refused } = (() => {
      using _lock = writeLock(captured.dbFile);
      // The append on this thread blocks it for its whole lock wait, and the Worker waits for the same lock meanwhile.
      return { waiting: onWorker.call("append", entry(1)), refused: refusal(here.call("append", entry(2))) };
    })();
    expect(await refused).toContain("database is locked");
    expect(await waiting).toEqual({ kind: "appended" });
  });
});
