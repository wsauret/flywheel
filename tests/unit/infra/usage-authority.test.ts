import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { createUsageAuthority, UsageEntryConflictError } from "../../../src/infra/providers/llm/usage/usage-authority.js";
import type { MeasuredUsageEntry, UsageEntry } from "../../../src/infra/providers/llm/usage/usage-entry.js";
import { subscriptionUsageAuthorityDbFile } from "../../../src/infra/platform/files/paths.js";
import { Log } from "../../../src/infra/diagnostics/log.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function entry(overrides: Partial<MeasuredUsageEntry> = {}): MeasuredUsageEntry {
  return {
    attemptId: "00000000-0000-4000-8000-000000000001",
    occurredAt: "2025-01-15T12:00:00.000Z",
    profileId: "default",
    currency: "USD", coverage: "complete",
    attribution: { kind: "candidate", providerId: "anthropic_api" },
    spendMode: "direct_api",
    credentialLineage: "00000000-0000-4000-8000-000000000002",
    model: "claude-sonnet-4",
    tokens: { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, reasoning: 0 },
    classification: "real_spend",
    price: { kind: "priced", estimatedUsd: 0.25, rateCard: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 }, provenance: "live" },
    ...overrides,
  };
}

/** A served attempt with no usage report. */
function unmeasured(attemptId: string, occurredAt: string): UsageEntry {
  const { tokens: _tokens, price: _price, currency: _currency, ...attempt } = entry({ attemptId, occurredAt });
  return { ...attempt, coverage: "unmeasured" };
}

function authority(now = Date.parse("2025-01-20T00:00:00.000Z")) {
  const root = mkdtempSync(join(tmpdir(), "usage-authority-"));
  roots.push(root);
  return { root, store: createUsageAuthority({ profileDir: root, profileId: "default", now: () => now }) };
}

describe("usage authority", () => {
  test("appends idempotently, rejects conflicts, and aggregates the requested UTC month", () => {
    const { store } = authority();
    expect(store.append(entry())).toEqual({ kind: "appended" });
    expect(store.append(entry())).toEqual({ kind: "duplicate" });
    expect(() => store.append(entry({ model: "different" }))).toThrow(UsageEntryConflictError);
    expect(store.rangeEntries({ startMs: Date.parse("2025-01-01T00:00:00.000Z"), endMs: Date.parse("2025-02-01T00:00:00.000Z") }).groups).toEqual([expect.objectContaining({ model: "claude-sonnet-4", attempts: 1, inputTokens: 10, outputTokens: 5, estimatedUsd: 0.25, providerId: "anthropic_api", priceUnavailable: false })]);
    store.dispose();
  });

  test("preserves the immutable ledger while an older writer stays open", () => {
    const { root, store } = authority();
    store.append(entry());
    const incarnation = store.incarnation();
    const trackingStart = store.trackingStart;
    const revision = store.revision();
    const observation = {
      providerId: "chatgpt", instanceId: "account-a", identity: "subject-a", providerStatus: "ok",
      observedAtMs: Date.parse("2025-01-20T01:00:00.000Z"),
      metrics: [{ metricKey: "primary_window", label: "Primary window", scope: { kind: "account" }, rank: 0, timing: { kind: "unavailable" }, usedFraction: 0.5 }],
    } as const;
    const old = new Database(store.dbFile);
    const ledger = old.query<unknown, []>("select *, hex(entry_json) as entry_bytes from usage_ledger order by attempt_id");
    const ledgerBefore = ledger.all();
    expect(ledgerBefore).toHaveLength(1);
    expect(old.query<{ protocol_version: number }, []>("select protocol_version from subscription_usage_authority").get()?.protocol_version).toBe(7);
    store.dispose();

    const reopened = createUsageAuthority({ profileDir: root, profileId: "default", now: () => observation.observedAtMs });
    try {
      expect(reopened.dbFile).toBe(subscriptionUsageAuthorityDbFile(root));
      expect(reopened.incarnation()).toBe(incarnation);
      expect(reopened.trackingStart).toBe(trackingStart);
      expect(reopened.revision()).toBe(revision);
      expect(ledger.all()).toEqual(ledgerBefore);
      expect(reopened.current(observation)).toBeUndefined();
      expect(reopened.record(observation).kind).toBe("committed");
      expect(reopened.current(observation)?.metrics).toEqual(observation.metrics);
      expect(reopened.revision()).toBe(revision + 1);

      old.query("update subscription_usage_snapshots set label = 'overlapping older report'").run();
      expect(reopened.current(observation)?.label).toBe("overlapping older report");
      expect(reopened.record({ ...observation, observedAtMs: observation.observedAtMs + 1 }).kind).toBe("committed");
      expect(reopened.current(observation)?.label).toBeUndefined();
      expect(reopened.revision()).toBe(revision + 2);
      expect(ledger.all()).toEqual(ledgerBefore);
      expect(reopened.incarnation()).toBe(incarnation);
      expect(reopened.trackingStart).toBe(trackingStart);
      expect(reopened.append(entry())).toEqual({ kind: "duplicate" });
      expect(() => reopened.append(entry({ model: "different" }))).toThrow(UsageEntryConflictError);
    } finally {
      reopened.dispose();
      old.close();
    }
  });

  test("captures every current account window independently and uses the source-local quota index", () => {
    const { root, store } = authority(Date.parse("2025-01-20T00:00:00.000Z"));
    expect(() => store.append(entry({ attribution: { kind: "candidate", providerId: "chatgpt" }, spendMode: "included", classification: "subscription_equivalent" }))).toThrow("instance");
    store.append(entry({ occurredAt: "2025-01-02T12:00:00.000Z", attribution: { kind: "candidate", providerId: "chatgpt", instanceId: "account-a" }, spendMode: "included", classification: "subscription_equivalent", tokens: { input: 4, output: 2, cacheRead: 1, cacheWrite: 0, reasoning: 0 } }));
    store.append(entry({ attemptId: "00000000-0000-4000-8000-000000000003", attribution: { kind: "candidate", providerId: "chatgpt", instanceId: "account-a" }, spendMode: "included", classification: "subscription_equivalent", tokens: { input: 10, output: 5, cacheRead: 3, cacheWrite: 2, reasoning: 1 }, price: { kind: "unavailable", reason: "missing catalog price" } }));
    store.append(entry({ attemptId: "00000000-0000-4000-8000-000000000004", attribution: { kind: "candidate", providerId: "chatgpt", instanceId: "account-b" }, spendMode: "included", classification: "subscription_equivalent" }));
    store.record({ providerId: "chatgpt", instanceId: "account-a", identity: "subject-a", providerStatus: "ok", observedAtMs: Date.parse("2025-01-01T00:00:00.000Z"), metrics: [
      { metricKey: "short", label: "Short", scope: { kind: "account" }, rank: 0, timing: { kind: "exact", startMs: Date.parse("2025-01-10T00:00:00.000Z"), endMs: Date.parse("2025-01-21T00:00:00.000Z") }, usedFraction: 0.5 },
      { metricKey: "long", label: "Long", scope: { kind: "account" }, rank: 1, timing: { kind: "exact", startMs: Date.parse("2025-01-01T00:00:00.000Z"), endMs: Date.parse("2025-02-01T00:00:00.000Z") }, usedFraction: 0.25 },
      { metricKey: "unknown", label: "Unknown", scope: { kind: "account" }, rank: 2, timing: { kind: "unavailable", resetAtMs: Date.parse("2025-02-01T00:00:00.000Z") }, usedFraction: 0.1 },
      { metricKey: "feature", label: "Feature", scope: { kind: "feature", featureKey: "spark" }, rank: 3, timing: { kind: "exact", startMs: Date.parse("2025-01-01T00:00:00.000Z"), endMs: Date.parse("2025-02-01T00:00:00.000Z") }, usedFraction: 0.2 },
    ] });
    const result = store.accountsQuotaAccounting({ accounts: [{ sourceId: "chatgpt:a", providerId: "chatgpt", instanceId: "account-a", identity: "subject-a" }], asOf: Date.parse("2025-01-20T00:00:00.000Z") });
    expect(result).toMatchObject({ asOf: Date.parse("2025-01-20T00:00:00.000Z"), results: [{ sourceId: "chatgpt:a", quotaAccounting: { state: "available", windows: [
      { state: "available", metricKey: "short", attempts: 1, cacheReadTokens: 3, includedValueUsd: 0, priceUnavailable: true },
      { state: "available", metricKey: "long", attempts: 2, cacheReadTokens: 4, includedValueUsd: 0.25, priceUnavailable: true },
      { state: "window-unavailable", metricKey: "unknown" },
    ] } }] });
    expect(store.rangeEntries({ startMs: Date.parse("2025-01-15T12:00:00.000Z"), endMs: Date.parse("2025-01-15T12:00:00.001Z") }).groups.reduce((attempts, group) => attempts + group.attempts, 0)).toBe(2);
    expect(() => store.rangeEntries({ startMs: 1, endMs: 1 })).toThrow("range");

    const db = new Database(subscriptionUsageAuthorityDbFile(root));
    const plan = db.query<{ detail: string }, []>("explain query plan select count(*), sum(input_tokens) from usage_ledger where profile_id = 'default' and attribution_kind = 'candidate' and provider_id = 'chatgpt' and instance_id = 'account-a' and spend_mode = 'included' and classification = 'subscription_equivalent' and occurred_at_ms >= 0 and occurred_at_ms < 2000000000000").all().map(({ detail }) => detail).join(" ");
    expect(plan).toContain("usage_ledger_quota_idx");
    for (const term of ["profile_id=?", "attribution_kind=?", "provider_id=?", "instance_id=?", "spend_mode=?", "classification=?", "occurred_at_ms>?"]) expect(plan).toContain(term);
    db.close();
    store.dispose();
  });

  test("rejects non-finite estimated prices and rate-card values", () => {
    const { store } = authority();
    for (const invalid of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) {
      expect(() => store.append(entry({ price: { kind: "priced", estimatedUsd: invalid, rateCard: { inputPerMillionUsd: 3 }, provenance: "live" } }))).toThrow();
      expect(() => store.append(entry({ price: { kind: "priced", estimatedUsd: 0.25, rateCard: { inputPerMillionUsd: invalid }, provenance: "live" } }))).toThrow();
    }
    expect(store.rangeEntries({ startMs: Date.parse("2025-01-01T00:00:00.000Z"), endMs: Date.parse("2025-02-01T00:00:00.000Z") }).groups).toEqual([]);
    store.dispose();
  });

  test("releases partial acquisition resources before a retry", () => {
    const root = mkdtempSync(join(tmpdir(), "usage-authority-retry-"));
    roots.push(root);
    expect(() => createUsageAuthority({
      profileDir: root,
      profileId: "default",
      now: () => { throw new Error("forced ledger acquisition failure"); },
    })).toThrow("forced ledger acquisition failure");

    rmSync(root, { recursive: true });
    mkdirSync(root, { recursive: true });
    const reopened = createUsageAuthority({ profileDir: root, profileId: "default" });
    expect(reopened.pendingAlerts({ providerId: "provider", instanceId: "instance", subjectDigest: `v1:${"0".repeat(64)}` }, 1)).toEqual([]);
    reopened.dispose();
  });

  test("counts the usage that an earlier release recorded under a mixed-case profile id, and settles its replay once", () => {
    const { root, store } = authority();
    const prior = entry({ profileId: "work" });
    store.append(entry());
    store.dispose();
    const file = subscriptionUsageAuthorityDbFile(root);
    const db = new Database(file);
    const recorded = { attempt: entry().attemptId, json: JSON.stringify({ ...JSON.parse(db.query<{ entry_json: string }, []>("select entry_json from usage_ledger").get()!.entry_json), profileId: "Work" }) };
    db.query("update usage_ledger set profile_id = 'Work', entry_json = ? where attempt_id = ?").run(recorded.json, recorded.attempt);
    db.exec("update usage_ledger_hourly_v2 set profile_id = 'Work'; update subscription_usage_authority set profile_id = 'Work'");
    db.close();

    const range = { startMs: Date.parse("2025-01-01T00:00:00.000Z"), endMs: Date.parse("2025-02-01T00:00:00.000Z") };
    for (let open = 0; open < 2; open += 1) {
      const reopened = createUsageAuthority({ profileDir: root, profileId: "work", now: () => Date.parse("2025-01-20T00:00:00.000Z") });
      expect(reopened.profileId).toBe("work");
      expect(reopened.append(prior)).toEqual({ kind: "duplicate" });
      expect(reopened.append(entry({ profileId: "work", attemptId: "00000000-0000-4000-8000-000000000003" }))).toEqual({ kind: open === 0 ? "appended" : "duplicate" });
      expect(reopened.rangeEntries(range).groups).toEqual([expect.objectContaining({ attempts: 2, estimatedUsd: 0.5 })]);
      expect(reopened.hourlySpend(range).groups).toEqual([expect.objectContaining({ attempts: 2, estimatedUsd: 0.5 })]);
      reopened.dispose();
    }
    expect(() => createUsageAuthority({ profileDir: root, profileId: "personal" })).toThrow("does not match the active profile");
  });

  function protocolRoot(): string {
    const root = mkdtempSync(join(tmpdir(), "usage-authority-protocol-"));
    roots.push(root);
    return root;
  }

  /** Writes a database that states `protocol`, with one observed account, in place of the one that `root` holds. */
  function writeAuthority(root: string, protocol: number | string, { profileId = "default", revision = 7 } = {}): string {
    const file = subscriptionUsageAuthorityDbFile(root);
    for (const suffix of ["", "-wal", "-shm"]) rmSync(file + suffix, { force: true });
    const db = new Database(file, { create: true });
    db.exec("pragma journal_mode = wal; create table subscription_usage_authority (id integer primary key, protocol_version integer not null, profile_id text not null, revision integer not null, tracking_start text not null, incarnation text not null); create table subscription_usage_snapshots (provider_id text, instance_id text, primary key(provider_id, instance_id)); create index snapshots_idx on subscription_usage_snapshots (instance_id); insert into subscription_usage_snapshots values ('p','i')");
    db.query("insert into subscription_usage_authority values (0, ?, ?, ?, '2025-01-01T00:00:00.000Z', '00000000-0000-4000-8000-0000000000aa')").run(protocol, profileId, revision);
    db.close();
    return file;
  }

  // v0.1.0 and v0.1.1 wrote protocol 6.
  test.each(["default", "Work"])("sets a database of an older protocol, recorded under profile %s, aside with one warning that names it, and starts a new one", (recordedId) => {
    const profileId = recordedId.toLowerCase();
    const root = protocolRoot();
    const file = writeAuthority(root, 6, { profileId: recordedId });
    using warn = spyOn(Log.create({ service: "usage-authority" }), "warn").mockImplementation(() => {});

    const store = createUsageAuthority({ profileDir: root, profileId });
    expect(store.append(entry({ profileId }))).toEqual({ kind: "appended" });
    store.dispose();
    const reopened = createUsageAuthority({ profileDir: root, profileId });
    expect(reopened.append(entry({ profileId }))).toEqual({ kind: "duplicate" });
    reopened.dispose();

    const asides = readdirSync(root).filter((name) => name.includes(".protocol-6.")).map((name) => join(root, name));
    expect(asides).toHaveLength(1);
    expect(warn.mock.calls).toEqual([["a usage database of an earlier release cannot be read, so it was set aside and a new one was started", { profileId, protocol: 6, file: asides[0] }]]);
    const kept = new Database(asides[0]!);
    expect(kept.query("select id, protocol_version, profile_id, revision from subscription_usage_authority").all()).toEqual([{ id: 0, protocol_version: 6, profile_id: recordedId, revision: 7 }]);
    expect(kept.query("select * from subscription_usage_snapshots").all()).toEqual([{ provider_id: "p", instance_id: "i" }]);
    kept.close();
    const fresh = new Database(file);
    expect(fresh.query("select count(*) rows from subscription_usage_snapshots").get()).toEqual({ rows: 0 });
    fresh.close();
  });

  test("keeps the database that it set aside first when an earlier backup of the same protocol is restored", () => {
    const root = protocolRoot();
    using warn = spyOn(Log.create({ service: "usage-authority" }), "warn").mockImplementation(() => {});
    for (const revision of [7, 3]) {
      writeAuthority(root, 6, { revision });
      createUsageAuthority({ profileDir: root, profileId: "default" }).dispose();
    }

    const revisions = warn.mock.calls.map(([, fields]) => {
      const kept = new Database(String(fields?.file));
      try {
        return kept.query<{ revision: number }, []>("select revision from subscription_usage_authority").get()?.revision;
      } finally {
        kept.close();
      }
    });
    expect(revisions).toEqual([7, 3]);
  });

  test.each([
    { name: "a newer protocol", protocol: 8, profileId: "default", reason: "protocol 8 is not the one that this build reads" },
    { name: "another profile", protocol: 6, profileId: "other", reason: "does not match the active profile" },
    { name: "a protocol that is text", protocol: "invalid", profileId: "default", reason: "metadata is malformed" },
    { name: "a fractional protocol", protocol: 6.5, profileId: "default", reason: "metadata is malformed" },
  ])("refuses a database of $name and leaves it as it was", ({ protocol, profileId, reason }) => {
    const root = protocolRoot();
    const file = writeAuthority(root, protocol, { profileId });
    const before = readFileSync(file);
    expect(() => createUsageAuthority({ profileDir: root, profileId: "default" })).toThrow(reason);
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(root).filter((name) => name.includes("protocol-"))).toEqual([]);
  });

  const HOUR_MS = 3_600_000;
  const at = (time: string) => Date.parse(`2025-01-15T${time}Z`);
  const ledgerEntries: UsageEntry[] = [
    entry({ attemptId: "00000000-0000-4000-8000-000000000101", occurredAt: "2025-01-15T10:00:00.000Z" }),
    entry({ attemptId: "00000000-0000-4000-8000-000000000102", occurredAt: "2025-01-15T10:45:00.000Z", price: { kind: "priced", estimatedUsd: 0.5, rateCard: {}, provenance: "live" } }),
    entry({ attemptId: "00000000-0000-4000-8000-000000000103", occurredAt: "2025-01-15T11:15:00.000Z", attribution: { kind: "candidate", providerId: "provider" }, price: { kind: "unavailable", reason: "no rate card" } }),
    entry({ attemptId: "00000000-0000-4000-8000-000000000104", occurredAt: "2025-01-15T11:20:00.000Z", attribution: { kind: "candidate", providerId: "provider" }, price: { kind: "priced", estimatedUsd: 0.125, rateCard: {}, provenance: "live" } }),
    entry({ attemptId: "00000000-0000-4000-8000-000000000105", occurredAt: "2025-01-15T12:30:00.000Z", attribution: { kind: "candidate", providerId: "chatgpt", instanceId: "account-a" }, spendMode: "included", classification: "subscription_equivalent" }),
    entry({ attemptId: "00000000-0000-4000-8000-000000000106", occurredAt: "2025-01-15T13:59:59.999Z", tokens: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, reasoning: 4 } }),
    entry({ attemptId: "00000000-0000-4000-8000-000000000107", occurredAt: "2025-01-15T14:00:00.000Z", attribution: { kind: "candidate", providerId: "provider" }, price: { kind: "unavailable", reason: "no rate card" } }),
    // Plain addition makes 0.1 + 0.1 + 0.1 + 0.005 into 0.30500000000000005, which shows a cent less than the compensated sum().
    ...([["108", "10:05", 0.1], ["109", "10:15", 0.1], ["110", "10:25", 0.1], ["111", "10:35", 0.005], ["112", "11:40", 0.1], ["113", "11:50", 0.005], ["114", "13:10", 0.1]] as const).map(([id, time, estimatedUsd]) =>
      entry({ attemptId: `00000000-0000-4000-8000-000000000${id}`, occurredAt: `2025-01-15T${time}:00.000Z`, model: "claude-haiku-4", price: { kind: "priced", estimatedUsd, rateCard: {}, provenance: "live" } })),
    unmeasured("00000000-0000-4000-8000-000000000115", "2025-01-15T10:20:00.000Z"),
    entry({ attemptId: "00000000-0000-4000-8000-000000000116", occurredAt: "2025-01-15T12:10:00.000Z", coverage: "partial" }),
    entry({ attemptId: "00000000-0000-4000-8000-000000000117", occurredAt: "2025-01-15T12:20:00.000Z", tokens: { input: 12, output: 5, cacheRead: null, cacheWrite: 0, reasoning: 0 } }),
  ];
  const ranges = [
    { name: "hour-aligned", startMs: at("10:00:00.000"), endMs: at("14:00:00.000") },
    { name: "non-aligned", startMs: at("10:30:00.000"), endMs: at("13:30:00.000") },
    { name: "sub-hour", startMs: at("10:10:00.000"), endMs: at("10:50:00.000") },
    { name: "two partial hours", startMs: at("10:30:00.000"), endMs: at("11:30:00.000") },
    { name: "whole day", startMs: at("00:00:00.000"), endMs: at("23:59:59.999") },
  ];

  interface ExpectedGroup {
    hourStartMs?: number; providerId: string; instanceId?: string; spendMode: string; credentialLineage: string; model: string; classification: string;
    attempts: number; unmeasuredAttempts: number; partialAttempts: number; cacheComplete: boolean;
    inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; reasoningTokens: number; estimatedUsd: number; priceUnavailable: boolean;
  }

  /** The groups a plain GROUP BY over the given entries yields. Counts are
   *  summed here from the entries; USD is SQLite `sum()` over the group's
   *  ledger rows, which is what the read returned before the hourly summary. */
  function expectedGroups(ledger: Database, entries: readonly UsageEntry[], startMs: number, endMs: number, hourly: boolean): ExpectedGroup[] {
    const groups = new Map<string, { readonly group: Omit<ExpectedGroup, "estimatedUsd">; readonly attemptIds: string[] }>();
    for (const item of entries) {
      const occurredMs = Date.parse(item.occurredAt);
      if (occurredMs < startMs || occurredMs >= endMs) continue;
      const { providerId, instanceId } = item.attribution;
      const key = { ...(hourly ? { hourStartMs: Math.floor(occurredMs / HOUR_MS) * HOUR_MS } : {}), providerId, ...(instanceId === undefined ? {} : { instanceId }), spendMode: item.spendMode, credentialLineage: item.credentialLineage, model: item.model, classification: item.classification };
      const id = JSON.stringify(key);
      const found = groups.get(id) ?? { group: { ...key, attempts: 0, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, priceUnavailable: false }, attemptIds: [] };
      found.attemptIds.push(item.attemptId);
      groups.set(id, found);
      if (item.coverage === "unmeasured") {
        found.group.unmeasuredAttempts += 1;
        continue;
      }
      found.group.attempts += 1;
      if (item.coverage === "partial") found.group.partialAttempts += 1;
      if (item.tokens.cacheRead === null) found.group.cacheComplete = false;
      found.group.inputTokens += item.tokens.input;
      found.group.outputTokens += item.tokens.output;
      found.group.cacheReadTokens += item.tokens.cacheRead ?? 0;
      found.group.cacheWriteTokens += item.tokens.cacheWrite;
      found.group.reasoningTokens += item.tokens.reasoning;
      if (item.price.kind === "unavailable") found.group.priceUnavailable = true;
    }
    const usd = ledger.query<{ usd: number }, [string]>("select coalesce(sum(estimated_usd), 0) usd from usage_ledger where attempt_id in (select value from json_each(?))");
    const expected = [...groups.values()].map(({ group, attemptIds }) => ({ ...group, estimatedUsd: usd.get(JSON.stringify(attemptIds))!.usd }));
    return byKey(expected);
  }
  function byKey(groups: readonly ExpectedGroup[]): ExpectedGroup[] {
    const key = (group: ExpectedGroup) => JSON.stringify([group.hourStartMs, group.providerId, group.instanceId, group.spendMode, group.model]);
    return groups.toSorted((left, right) => key(left).localeCompare(key(right)));
  }
  function expectReadsMatch(store: ReturnType<typeof createUsageAuthority>, entries: readonly UsageEntry[]) {
    const ledger = new Database(store.dbFile, { readonly: true });
    try {
      for (const range of ranges) {
        expect(byKey(store.rangeEntries(range).groups), `range: ${range.name}`).toEqual(expectedGroups(ledger, entries, range.startMs, range.endMs, false));
        expect(byKey(store.hourlySpend(range).groups), `hourly: ${range.name}`).toEqual(expectedGroups(ledger, entries, range.startMs, range.endMs, true));
      }
    } finally {
      ledger.close();
    }
  }

  test("quota windows count unmeasured and partial attempts and report missing cache detail", () => {
    const { store } = authority(Date.parse("2025-01-20T00:00:00.000Z"));
    const included = { attribution: { kind: "candidate", providerId: "chatgpt", instanceId: "account-a" }, spendMode: "included", classification: "subscription_equivalent" } as const;
    store.append(entry({ ...included, tokens: { input: 4, output: 2, cacheRead: null, cacheWrite: 0, reasoning: 0 } }));
    store.append(entry({ ...included, attemptId: "00000000-0000-4000-8000-000000000003", coverage: "partial" }));
    store.append({ ...unmeasured("00000000-0000-4000-8000-000000000004", "2025-01-15T12:00:00.000Z"), ...included });
    store.record({ providerId: "chatgpt", instanceId: "account-a", identity: "subject-a", providerStatus: "ok", observedAtMs: Date.parse("2025-01-01T00:00:00.000Z"), metrics: [
      { metricKey: "long", label: "Long", scope: { kind: "account" }, rank: 0, timing: { kind: "exact", startMs: Date.parse("2025-01-01T00:00:00.000Z"), endMs: Date.parse("2025-02-01T00:00:00.000Z") }, usedFraction: 0.25 },
    ] });
    const result = store.accountsQuotaAccounting({ accounts: [{ sourceId: "chatgpt:a", providerId: "chatgpt", instanceId: "account-a", identity: "subject-a" }], asOf: Date.parse("2025-01-20T00:00:00.000Z") });
    expect(result.results[0]?.quotaAccounting).toMatchObject({ state: "available", windows: [{ metricKey: "long", attempts: 2, unmeasuredAttempts: 1, partialAttempts: 1, cacheComplete: false, inputTokens: 14 }] });
    store.dispose();
  });

  test("a quota window that cuts an hour at each bound sums exactly the included ledger rows of its account", () => {
    const { store } = authority();
    const startMs = at("10:30:00.000");
    const endMs = at("13:30:00.000");
    const included = { attribution: { kind: "candidate", providerId: "chatgpt", instanceId: "account-a" }, spendMode: "included", classification: "subscription_equivalent" } as const;
    let attempts = 0;
    const append = (atMs: number, overrides: Partial<MeasuredUsageEntry> = {}) => {
      attempts += 1;
      store.append(entry({ ...included, attemptId: `00000000-0000-4000-8000-${String(attempts).padStart(12, "0")}`, occurredAt: new Date(atMs).toISOString(), ...overrides }));
    };
    const priced = (estimatedUsd: number) => ({ price: { kind: "priced", estimatedUsd, rateCard: {}, provenance: "live" } }) as const;
    // Both sides of each bound, both sides of each hour that a bound cuts, and whole hours between them.
    const times = [startMs - 1, startMs, at("10:59:59.999"), at("11:00:00.000"), at("11:20:00.000"), at("12:10:00.000"), at("12:59:59.999"), at("13:00:00.000"), endMs - 1, endMs, at("13:59:59.999")];
    // Plain addition of these amounts is off by the rounding that the compensated sum() keeps.
    for (const [index, time] of times.entries()) for (const usd of [0.1, 0.1, 0.1, 0.005]) append(time, { ...priced(usd), model: index % 2 === 0 ? "gpt-a" : "gpt-b" });
    append(at("12:05:00.000"), { coverage: "partial" });
    append(at("12:06:00.000"), { tokens: { input: 7, output: 3, cacheRead: null, cacheWrite: 2, reasoning: 1 } });
    append(at("12:07:00.000"), { price: { kind: "unavailable", reason: "no rate card" } });
    append(at("12:08:00.000"), { credentialLineage: "00000000-0000-4000-8000-000000000099" });
    store.append({ ...unmeasured("00000000-0000-4000-8000-000000000900", "2025-01-15T12:09:00.000Z"), ...included });
    // Each of these differs from a row that counts in one filtered column.
    append(at("11:30:00.000"), { attribution: { ...included.attribution, providerId: "anthropic" } });
    append(at("11:30:00.000"), { attribution: { ...included.attribution, instanceId: "account-b" } });
    append(at("11:30:00.000"), { spendMode: "prepaid", classification: "real_spend" });
    const ledger = new Database(store.dbFile);
    try {
      // The entry codec refuses these two pairs, but the columns can hold them.
      for (const [index, [mode, classification]] of ([["included", "real_spend"], ["prepaid", "subscription_equivalent"]] as const).entries()) {
        ledger.query("insert into usage_ledger select ?, occurred_at_ms, profile_id, attribution_kind, provider_id, instance_id, ?, credential_lineage, model, ?, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, price_available, estimated_usd, entry_json, coverage, cache_read_unreported from usage_ledger where occurred_at_ms = ? limit 1").run(`direct-${index}`, mode, classification, at("11:20:00.000"));
      }
      store.record({ providerId: "chatgpt", instanceId: "account-a", identity: "subject-a", providerStatus: "ok", observedAtMs: startMs, metrics: [
        { metricKey: "window", label: "Window", scope: { kind: "account" }, rank: 0, timing: { kind: "exact", startMs, endMs }, usedFraction: 0.5 },
      ] });

      const rows = ledger.query<{ [column: string]: number }, [number, number]>(`select sum(coverage <> 'unmeasured') attempts, sum(coverage = 'unmeasured') unmeasuredAttempts, sum(coverage = 'partial') partialAttempts, sum(cache_read_unreported) = 0 cacheComplete,
        sum(input_tokens) inputTokens, sum(output_tokens) outputTokens, sum(cache_read_tokens) cacheReadTokens, sum(cache_write_tokens) cacheWriteTokens, sum(reasoning_tokens) reasoningTokens, sum(estimated_usd) includedValueUsd, max(coverage <> 'unmeasured' and price_available = 0) priceUnavailable
        from usage_ledger where profile_id = 'default' and attribution_kind = 'candidate' and provider_id = 'chatgpt' and instance_id = 'account-a' and spend_mode = 'included' and classification = 'subscription_equivalent' and occurred_at_ms >= ? and occurred_at_ms < ?`).get(startMs, endMs)!;
      // Eight of the eleven times are inside the window, and four single entries have usage.
      expect(rows).toMatchObject({ attempts: 8 * 4 + 4, unmeasuredAttempts: 1, partialAttempts: 1, cacheComplete: 0, priceUnavailable: 1 });
      const result = store.accountsQuotaAccounting({ accounts: [{ sourceId: "chatgpt:a", providerId: "chatgpt", instanceId: "account-a", identity: "subject-a" }], asOf: at("12:00:00.000") });
      expect(result.results).toEqual([{ sourceId: "chatgpt:a", quotaAccounting: { state: "available", windows: [
        expect.objectContaining({ ...rows, cacheComplete: false, priceUnavailable: true, startMs, endMs }),
      ] } }]);
    } finally {
      ledger.close();
      store.dispose();
    }
  });

  test("an interrupted protocol 7 upgrade counts the remaining attempts exactly once", () => {
    const { store, root } = authority();
    store.append(entry());
    store.dispose();
    const db = new Database(store.dbFile);
    try {
      db.exec("delete from usage_ledger_hourly_v2; insert into usage_ledger_hourly_v2_backlog values (0, 0, 1)");
    } finally {
      db.close();
    }
    for (const _open of [1, 2]) {
      const reopened = createUsageAuthority({ profileDir: root, profileId: "default" });
      try {
        expect(reopened.rangeEntries({ startMs: at("10:00:00.000"), endMs: at("14:00:00.000") }).groups).toMatchObject([{ attempts: 1, estimatedUsd: 0.25 }]);
      } finally {
        reopened.dispose();
      }
    }
  });

  test("range and hourly groups hold appends and the direct writes of an older build", () => {
    const { store } = authority();
    const [direct, ...appended] = ledgerEntries;
    try {
      for (const item of appended) store.append(item);
      const older = new Database(store.dbFile);
      try {
        older.query("insert into usage_ledger values ($attempt,$occurred,$profile,'candidate','anthropic_api',null,'direct_api',$lineage,$model,'real_spend',10,5,2,1,0,1,0.25,$json,'complete',0)").run({ $attempt: direct!.attemptId, $occurred: Date.parse(direct!.occurredAt), $profile: direct!.profileId, $lineage: direct!.credentialLineage, $model: direct!.model, $json: JSON.stringify(direct) });
        // v0.1.7 reads this table at each open and each range read, and fails without it.
        expect(older.query("select 1 from usage_ledger_hourly_v2_backlog").all()).toEqual([]);
      } finally {
        older.close();
      }
      expectReadsMatch(store, ledgerEntries);
    } finally {
      store.dispose();
    }
  });
});
