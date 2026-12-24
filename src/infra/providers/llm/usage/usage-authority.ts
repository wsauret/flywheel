import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { Database } from "bun:sqlite";
import { Schema } from "effect";
import { Log } from "../../../diagnostics/log.js";
import { authProfileId } from "../../../platform/auth-profile-id.js";
import { writeFileAtomic } from "../../../platform/files/atomic-write.js";
import { applySqliteBusyTimeout, applySqliteDurabilityPragmas } from "../../../platform/files/sqlite-durability.js";
import { subscriptionUsageAuthorityDbFile } from "../../../platform/files/paths.js";
import { createSubscriptionUsageStore, type SubscriptionUsageAccount, type SubscriptionUsageStore } from "./subscription-usage-store.js";
import { decodeUsageEntry, type UsageEntry } from "./usage-entry.js";
import { selectSubscriptionUsageResetCredit, SubscriptionUsageMetricSchema } from "./subscription-usage.js";
import { canonicalUsageEntry, initializeUsageLedger, INSERT_USAGE_LEDGER_ROW, ledgerRowFlags, type RawUsageLedgerEntry, USAGE_AUTHORITY_PROTOCOL_VERSION, USAGE_LEDGER_HOURLY, usageLedgerRow, usageRangeBounds } from "./usage-authority-codec.js";
import { initializeSubscriptionUsageAuthority, statedUsageAuthority } from "./subscription-usage-store-schema.js";
export type { SubscriptionUsageAccountRef } from "./subscription-usage-store.js";

const log = Log.create({ service: "usage-authority" });

export class UsageEntryConflictError extends Error {
  readonly _tag = "UsageEntryConflictError" as const;
  constructor(readonly attemptId: string) { super(`Usage attempt ${attemptId} conflicts with its existing ledger entry`); }
}

export interface UsageAuthorityOptions {
  readonly profileDir?: string;
  readonly dbFile?: string;
  readonly profileId?: string;
  readonly now?: () => number;
  /** How long the open and each later statement wait for another process's lock, which blocks the thread of the authority.
   *  By default a wait that an event loop can hold: 250 ms for the open and 100 ms for a statement. */
  readonly lockWaitMs?: number;
}
/** Coverage of a set of settled attempts: `attempts` counts the measured ones, whose tokens the sums hold;
 *  `unmeasuredAttempts` were served with no usage report and add no tokens or money; `partialAttempts` are measured
 *  attempts whose report ended early, so their tokens are lower bounds; `cacheComplete` is false when a measured
 *  attempt did not report cache reads. */
interface UsageCoverage { readonly attempts: number; readonly unmeasuredAttempts: number; readonly partialAttempts: number; readonly cacheComplete: boolean }
export interface UsageLedgerGroup extends UsageCoverage { readonly providerId: string; readonly instanceId?: string; readonly spendMode: UsageEntry["spendMode"]; readonly credentialLineage: string; readonly model: string; readonly classification: UsageEntry["classification"]; readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadTokens: number; readonly cacheWriteTokens: number; readonly reasoningTokens: number; readonly estimatedUsd: number; readonly priceUnavailable: boolean }
export interface UsageRangeEntries { readonly start: string; readonly end: string; readonly groups: readonly UsageLedgerGroup[] }
/** A ledger group cut by the hour its attempts occurred in, for spend over time. */
type UsageHourlySpendGroup = UsageLedgerGroup & { readonly hourStartMs: number }
export interface UsageHourlySpend { readonly start: string; readonly end: string; readonly groups: readonly UsageHourlySpendGroup[] }
interface UsageQuotaSummary extends UsageCoverage { readonly inputTokens: number; readonly outputTokens: number; readonly cacheReadTokens: number; readonly cacheWriteTokens: number; readonly reasoningTokens: number; readonly includedValueUsd: number; readonly priceUnavailable: boolean }
type UsageQuotaWindowAccounting =
  | ({ readonly state: "available"; readonly metricKey: string; readonly startMs: number; readonly endMs: number; readonly trackingStartMs: number; readonly partial: boolean } & UsageQuotaSummary)
  | { readonly state: "window-unavailable"; readonly metricKey: string }
export type UsageQuotaAccounting =
  | { readonly state: "available"; readonly windows: readonly UsageQuotaWindowAccounting[] }
  | { readonly state: "window-unavailable" }
  | { readonly state: "ledger-unavailable" };
interface UsageQuotaAccountIdentity { readonly sourceId: string; readonly providerId: string; readonly instanceId: string; readonly identity: string }
interface UsageAccountsQuotaRead { readonly asOf: number; readonly revision: number; readonly results: readonly { readonly sourceId: string; readonly quotaAccounting: UsageQuotaAccounting }[] }
type AppendResult = { readonly kind: "appended" | "duplicate" };
interface UsageResetCheckpoint { readonly providerId: string; readonly instanceId: string; readonly subjectDigest: string; readonly actionId: string; readonly creditId: string; readonly providerKey: string; readonly reviewedIncarnation: string; readonly reviewedRevision: number }
type UsageResetPreparation = { readonly kind: "prepared"; readonly checkpoint: UsageResetCheckpoint } | { readonly kind: "stale" } | { readonly kind: "no-credit" };

export interface UsageAuthority extends Omit<SubscriptionUsageStore, "dbFile" | "profileId" | "revision" | "dispose"> {
  readonly dbFile: string;
  readonly profileId: string;
  readonly trackingStart: string;
  revision(): number;
  incarnation(): string;
  append(entry: UsageEntry): AppendResult;
  rangeEntries(bounds: { readonly startMs: number; readonly endMs: number }): UsageRangeEntries;
  /** The same groups as `rangeEntries`, cut by hour, so spend can be drawn over time. */
  hourlySpend(bounds: { readonly startMs: number; readonly endMs: number }): UsageHourlySpend;
  accountsQuotaAccounting(input: { readonly accounts: readonly UsageQuotaAccountIdentity[]; readonly asOf: number }): UsageAccountsQuotaRead;
  prepareReset(input: { readonly account: SubscriptionUsageAccount; readonly expectedIncarnation: string; readonly expectedRevision: number; readonly actionId: string; readonly providerKey: string }): UsageResetPreparation;
  completeReset(checkpoint: UsageResetCheckpoint): boolean;
  dispose(): void;
}



type LedgerSumsRow = { attempts: number; unmeasured_attempts: number; partial_attempts: number; cache_read_unreported_attempts: number; input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number; reasoning_tokens: number; estimated_usd: number; price_unavailable: number }
type LedgerGroupRow = LedgerSumsRow & { provider_id: string; instance_id: string | null; spend_mode: UsageEntry["spendMode"]; credential_lineage: string; model: string; classification: UsageEntry["classification"]; hour_start_ms: number }

function ledgerCoverage(row: LedgerSumsRow): UsageCoverage {
  return { attempts: row.attempts - row.unmeasured_attempts, unmeasuredAttempts: row.unmeasured_attempts, partialAttempts: row.partial_attempts, cacheComplete: row.cache_read_unreported_attempts === 0 };
}

function ledgerGroup(row: LedgerGroupRow): UsageLedgerGroup {
  return { providerId: row.provider_id, ...(row.instance_id === null ? {} : { instanceId: row.instance_id }), spendMode: row.spend_mode, credentialLineage: row.credential_lineage, model: row.model, classification: row.classification, ...ledgerCoverage(row), inputTokens: row.input_tokens, outputTokens: row.output_tokens, cacheReadTokens: row.cache_read_tokens, cacheWriteTokens: row.cache_write_tokens, reasoningTokens: row.reasoning_tokens, estimatedUsd: row.estimated_usd, priceUnavailable: row.price_unavailable === 1 }
}

const HOUR_MS = 3_600_000;
// A type alias, because bun:sqlite bindings need the implicit index signature an interface lacks.
type LedgerBindings = { readonly $profile: string; readonly $start: number; readonly $end: number; readonly $wholeStart: number; readonly $wholeEnd: number }
const LEDGER_FLAGS = ledgerRowFlags("usage_ledger");
const RAW_LEDGER_PART = `select provider_id, instance_id, spend_mode, credential_lineage, model, classification, (occurred_at_ms / ${HOUR_MS}) * ${HOUR_MS} hour_start_ms, 1 attempts, ${LEDGER_FLAGS.unmeasured} unmeasured_attempts, ${LEDGER_FLAGS.partial} partial_attempts, ${LEDGER_FLAGS.cacheReadUnreported} cache_read_unreported_attempts, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, coalesce(estimated_usd, 0) estimated_usd, ${LEDGER_FLAGS.priceUnavailable} price_unavailable from usage_ledger where profile_id = $profile`;

const LEDGER_SUMS = "coalesce(sum(attempts), 0) attempts, coalesce(sum(unmeasured_attempts), 0) unmeasured_attempts, coalesce(sum(partial_attempts), 0) partial_attempts, coalesce(sum(cache_read_unreported_attempts), 0) cache_read_unreported_attempts, coalesce(sum(input_tokens), 0) input_tokens, coalesce(sum(output_tokens), 0) output_tokens, coalesce(sum(cache_read_tokens), 0) cache_read_tokens, coalesce(sum(cache_write_tokens), 0) cache_write_tokens, coalesce(sum(reasoning_tokens), 0) reasoning_tokens, coalesce(sum(estimated_usd), 0) estimated_usd, coalesce(max(price_unavailable), 0) price_unavailable";

/** The parts of the ledger that every sum over a range reads, as the table `parts`; `filter` narrows them to some rows.
 *  Whole hours inside the range come from the hourly summary and the partial hour at each edge from the ledger, so the
 *  cost follows the hours in the range, not the ledger rows. Each summary compensation enters the one compensated
 *  `sum()` as its own USD part, which gives the same USD as `sum()` over the ledger rows; adding the compensations
 *  afterwards does not. */
function ledgerParts(filter = ""): string {
  return `with whole as (
    select provider_id, nullif(instance_id, '') instance_id, spend_mode, credential_lineage, model, classification, hour_start_ms, attempts, unmeasured_attempts, partial_attempts, cache_read_unreported_attempts, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, estimated_usd, estimated_usd_compensation, price_unavailable
      from ${USAGE_LEDGER_HOURLY} where profile_id = $profile and hour_start_ms >= $wholeStart and hour_start_ms < $wholeEnd ${filter}
  ), parts as (
    select provider_id, instance_id, spend_mode, credential_lineage, model, classification, hour_start_ms, attempts, unmeasured_attempts, partial_attempts, cache_read_unreported_attempts, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, estimated_usd, price_unavailable from whole
    union all select provider_id, instance_id, spend_mode, credential_lineage, model, classification, hour_start_ms, 0, 0, 0, 0, 0, 0, 0, 0, 0, estimated_usd_compensation, 0 from whole
    union all ${RAW_LEDGER_PART} ${filter} and occurred_at_ms >= $start and occurred_at_ms < $wholeStart
    union all ${RAW_LEDGER_PART} ${filter} and occurred_at_ms >= $wholeEnd and occurred_at_ms < $end
  )`;
}

function ledgerBindings(profileId: string, bounds: { readonly startMs: number; readonly endMs: number }): LedgerBindings {
  const wholeStartMs = Math.ceil(bounds.startMs / HOUR_MS) * HOUR_MS;
  const wholeEndMs = Math.floor(bounds.endMs / HOUR_MS) * HOUR_MS;
  // An empty whole span at the range end makes the leading ledger part cover the whole range.
  const whole = wholeStartMs > wholeEndMs ? { startMs: bounds.endMs, endMs: bounds.endMs } : { startMs: wholeStartMs, endMs: wholeEndMs };
  return { $profile: profileId, $start: bounds.startMs, $end: bounds.endMs, $wholeStart: whole.startMs, $wholeEnd: whole.endMs };
}

/** The grouped ledger read behind `rangeEntries` and `hourlySpend`: one SQL text, with the hour bucket added to the
 *  select and the grouping when asked, so the two reads cannot drift apart in what they attribute. */
function ledgerGroups(db: Database, profileId: string, bounds: { readonly startMs: number; readonly endMs: number }, hourColumn: "" | "hour_start_ms"): LedgerGroupRow[] {
  const hourSelect = hourColumn === "" ? "" : ", hour_start_ms";
  return db.query<LedgerGroupRow, LedgerBindings>(`${ledgerParts()}
  select provider_id, instance_id, spend_mode, credential_lineage, model, classification, ${LEDGER_SUMS}${hourSelect}
  from parts group by provider_id, instance_id, spend_mode, credential_lineage, model, classification${hourSelect}
  order by provider_id, instance_id, credential_lineage, model, classification, spend_mode${hourSelect}`).all(ledgerBindings(profileId, bounds));
}

const INCLUDED_ACCOUNT_USE = "and attribution_kind = 'candidate' and provider_id = $provider and instance_id = $instance and spend_mode = 'included' and classification = 'subscription_equivalent'";

/** What one account used of its included allowance in a quota window. */
function includedAccountUse(db: Database, profileId: string, account: UsageQuotaAccountIdentity, bounds: { readonly startMs: number; readonly endMs: number }): LedgerSumsRow | null {
  return db.query<LedgerSumsRow, LedgerBindings & { readonly $provider: string; readonly $instance: string }>(`${ledgerParts(INCLUDED_ACCOUNT_USE)} select ${LEDGER_SUMS} from parts`)
    .get({ ...ledgerBindings(profileId, bounds), $provider: account.providerId, $instance: account.instanceId });
}

/** Moves the content of a database whose protocol is older than this build reads to a file beside it, and leaves
 *  `opened` empty for a new authority. Returns undefined for every other database. It runs inside the caller's immediate
 *  transaction and copies the content instead of renaming the file: another process can hold the database and its
 *  write-ahead log open, and a failure of the copy or of the transaction leaves the database as it was. The digest in the
 *  file name keeps an earlier copy with other content, and lets a retry after such a failure write the same file again. */
function setAsideOlderProtocol(opened: Database, dbFile: string, profileId: string): { readonly protocol: number; readonly file: string } | undefined {
  const stated = statedUsageAuthority(opened);
  if (stated?.profileId !== profileId || stated.protocolVersion >= USAGE_AUTHORITY_PROTOCOL_VERSION) return undefined;
  const { dir, name, ext } = path.parse(dbFile);
  const content = opened.serialize();
  const digest = createHash("sha256").update(content).digest("hex").slice(0, 16);
  const file = path.join(dir, `${name}.protocol-${stated.protocolVersion}.${digest}${ext}`);
  writeFileAtomic(file, content, { mode: 0o600, durableDirectorySync: true });
  // A dropped table takes its indexes and triggers with it.
  for (const table of opened.query<{ name: string }, []>("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all()) opened.exec(`drop table "${table.name}"`);
  return { protocol: stated.protocolVersion, file };
}

/** Opens the usage authority of one profile, and creates its database in one immediate transaction. A
 *  database of an older protocol than this build reads is set aside beside its place, with one warning that names it,
 *  and a new one starts. Throws, and changes nothing, on a database of a newer protocol or of another profile, and when
 *  the database is locked, damaged, or cannot be written. */
export function createUsageAuthority(options: UsageAuthorityOptions): UsageAuthority {
  if (options.profileDir === undefined && options.dbFile === undefined) throw new Error("Usage authority requires profileDir or dbFile");
  const profileDir = options.profileDir === undefined ? path.dirname(options.dbFile ?? "") : path.resolve(options.profileDir);
  const dbFile = options.dbFile ?? subscriptionUsageAuthorityDbFile(profileDir);
  const profileId = authProfileId(options.profileId ?? profileDir);
  const now = options.now ?? Date.now;

  const { db, metadata } = (() => {
    try {
      fs.mkdirSync(path.dirname(dbFile), { recursive: true });
      const opened = new Database(dbFile, { create: true });
      try {
      applySqliteDurabilityPragmas(opened, options.lockWaitMs ?? 250);
      const openedAtMs = now();
      const setAside = opened.transaction(() => {
        const aside = setAsideOlderProtocol(opened, dbFile, profileId);
        initializeSubscriptionUsageAuthority(opened, profileId, openedAtMs);
        initializeUsageLedger(opened);
        return aside;
      }).immediate();
      if (setAside !== undefined) log.warn("a usage database of an earlier release cannot be read, so it was set aside and a new one was started", { profileId, ...setAside });
      applySqliteBusyTimeout(opened, options.lockWaitMs ?? 100);
      const current = opened.query<{ profile_id: string; tracking_start: string; incarnation: string }, []>("select profile_id, tracking_start, incarnation from subscription_usage_authority where id = 0").get();
      if (current === null || typeof current.tracking_start !== "string" || typeof current.incarnation !== "string") throw new Error("Usage authority metadata is malformed");
      return { db: opened, metadata: current };
      } catch (error) {
        opened.close();
        throw error;
      }
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}; Usage authority failed while acquiring the database`, { cause: error });
    }
  })();
  // A ledger that an earlier release began spells the profile as its directory does, in every row. The rows keep that
  // spelling, so an open rewrites none of them (3 s on a 355k-row ledger) and an older build can still read the file.
  const ledgerProfileId = metadata.profile_id;
  const observations = createSubscriptionUsageStore({ ...options, database: db });
  let disposed = false;
  const handle = (): Database => { if (disposed) throw new Error("Usage authority is disposed"); return db; };

  function appendTo(opened: Database, value: UsageEntry): AppendResult {
    const entry = decodeUsageEntry(value);
    if (entry.profileId !== profileId) throw new Error("Usage entry belongs to a different profile");
    const json = canonicalUsageEntry(entry);
    const existing = opened.query<RawUsageLedgerEntry, [string]>("select entry_json from usage_ledger where attempt_id = ?").get(entry.attemptId);
    if (existing !== null) {
      // An earlier release spelled the profile in its entries as its directory does, and a settlement that it left
      // unfinished replays under the lowercase id. Compatibility: last written by v0.1.7.
      if (existing.entry_json === json || canonicalUsageEntry(decodeUsageEntry(JSON.parse(existing.entry_json))) === json) return { kind: "duplicate" };
      throw new UsageEntryConflictError(entry.attemptId);
    }
    opened.query(INSERT_USAGE_LEDGER_ROW).run(usageLedgerRow(entry, ledgerProfileId));
    opened.query("update subscription_usage_authority set revision = revision + 1 where id = 0").run();
    return { kind: "appended" };
  }

  const authority: UsageAuthority = {
    ...observations,
    dbFile, profileId, trackingStart: metadata.tracking_start,
    revision: () => handle().query<{ revision: number }, []>("select revision from subscription_usage_authority where id = 0").get()?.revision ?? 0,
    incarnation: () => metadata.incarnation,
    append: (entry) => handle().transaction(() => appendTo(handle(), entry)).immediate(),
    rangeEntries(input) {
      const bounds = usageRangeBounds(input.startMs, input.endMs);
      return { start: bounds.start, end: bounds.end, groups: ledgerGroups(handle(), ledgerProfileId, bounds, "").map(ledgerGroup) };
    },
    hourlySpend(input) {
      const bounds = usageRangeBounds(input.startMs, input.endMs);
      return { start: bounds.start, end: bounds.end, groups: ledgerGroups(handle(), ledgerProfileId, bounds, "hour_start_ms").map((row) => ({ hourStartMs: row.hour_start_ms, ...ledgerGroup(row) })) };
    },
    accountsQuotaAccounting(input) {
      if (!Number.isSafeInteger(input.asOf) || input.asOf < 0) throw new Error("Quota accounting asOf must be a non-negative safe integer");
      for (const account of input.accounts) if (!account.instanceId) throw new Error("Quota accounting requires an exact provider instance");
      return handle().transaction((): UsageAccountsQuotaRead => {
        const opened = handle();
        const captured = opened.query<{ revision: number; tracking_start: string }, []>("select revision, tracking_start from subscription_usage_authority where id = 0").get();
        if (captured === null) throw new Error("Usage authority metadata is malformed");
        const trackingStartMs = Date.parse(captured.tracking_start);
        if (!Number.isSafeInteger(trackingStartMs) || trackingStartMs < 0) throw new Error("Usage authority tracking start is malformed");
        const results = input.accounts.map((account) => {
          const key = observations.accountKey(account);
          const snapshot = opened.query<{ metrics_json: string }, [string, string, string]>("select metrics_json from subscription_usage_snapshots where provider_id = ? and instance_id = ? and subject_digest = ?").get(key.providerId, key.instanceId, key.subjectDigest);
          if (snapshot === null) return { sourceId: account.sourceId, quotaAccounting: { state: "window-unavailable" as const } };
          const metrics = Schema.decodeUnknownSync(Schema.Array(SubscriptionUsageMetricSchema), { onExcessProperty: "error" })(JSON.parse(snapshot.metrics_json));
          const currentMetrics = metrics.filter((metric) => metric.scope.kind === "account" && (metric.timing.kind === "unavailable" || (metric.timing.startMs <= input.asOf && input.asOf < metric.timing.endMs)))
            .toSorted((left, right) => left.rank - right.rank || left.metricKey.localeCompare(right.metricKey));
          if (currentMetrics.length === 0) return { sourceId: account.sourceId, quotaAccounting: { state: "window-unavailable" as const } };
          const windows: UsageQuotaWindowAccounting[] = [];
          for (const metric of currentMetrics) {
            if (metric.timing.kind === "unavailable") {
              windows.push({ state: "window-unavailable", metricKey: metric.metricKey });
              continue;
            }
            const { startMs, endMs } = metric.timing;
            const total = includedAccountUse(opened, ledgerProfileId, account, { startMs, endMs });
            if (total === null) return { sourceId: account.sourceId, quotaAccounting: { state: "ledger-unavailable" as const } };
            windows.push({ state: "available", metricKey: metric.metricKey, startMs, endMs, trackingStartMs, partial: trackingStartMs > startMs, ...ledgerCoverage(total), inputTokens: total.input_tokens, outputTokens: total.output_tokens, cacheReadTokens: total.cache_read_tokens, cacheWriteTokens: total.cache_write_tokens, reasoningTokens: total.reasoning_tokens, includedValueUsd: total.estimated_usd, priceUnavailable: total.price_unavailable === 1 });
          }
          return { sourceId: account.sourceId, quotaAccounting: { state: "available" as const, windows } };
        });
        return { asOf: input.asOf, revision: captured.revision, results };
      })();
    },
    prepareReset(input) {
      return handle().transaction((): UsageResetPreparation => {
        const opened = handle();
        const key = observations.accountKey(input.account);
        const existing = opened.query<{ provider_id: string; instance_id: string; subject_digest: string; action_id: string; credit_id: string; provider_key: string; reviewed_incarnation: string; reviewed_revision: number }, [string, string, string]>("select * from subscription_usage_reset_in_flight where provider_id = ? and instance_id = ? and subject_digest = ?").get(key.providerId, key.instanceId, key.subjectDigest);
        if (existing !== null) return { kind: "prepared", checkpoint: { providerId: existing.provider_id, instanceId: existing.instance_id, subjectDigest: existing.subject_digest, actionId: existing.action_id, creditId: existing.credit_id, providerKey: existing.provider_key, reviewedIncarnation: existing.reviewed_incarnation, reviewedRevision: existing.reviewed_revision } };
        const currentMetadata = opened.query<{ revision: number }, []>("select revision from subscription_usage_authority where id = 0").get();
        if (currentMetadata === null || metadata.incarnation !== input.expectedIncarnation || currentMetadata.revision !== input.expectedRevision) return { kind: "stale" };
        const snapshot = observations.current(key);
        const credit = selectSubscriptionUsageResetCredit(snapshot?.resetCredits);
        if (credit === undefined) return { kind: "no-credit" };
        const checkpoint: UsageResetCheckpoint = { ...key, actionId: input.actionId, creditId: credit.id, providerKey: input.providerKey, reviewedIncarnation: input.expectedIncarnation, reviewedRevision: input.expectedRevision };
        opened.query("insert into subscription_usage_reset_in_flight values (?, ?, ?, ?, ?, ?, ?, ?)").run(checkpoint.providerId, checkpoint.instanceId, checkpoint.subjectDigest, checkpoint.actionId, checkpoint.creditId, checkpoint.providerKey, checkpoint.reviewedIncarnation, checkpoint.reviewedRevision);
        return { kind: "prepared", checkpoint };
      }).immediate();
    },
    completeReset(checkpoint) {
      return handle().query("delete from subscription_usage_reset_in_flight where provider_id = ? and instance_id = ? and subject_digest = ? and provider_key = ? and credit_id = ?").run(checkpoint.providerId, checkpoint.instanceId, checkpoint.subjectDigest, checkpoint.providerKey, checkpoint.creditId).changes === 1;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      observations.dispose();
      db.close();
    },
  };
  return authority;
}
