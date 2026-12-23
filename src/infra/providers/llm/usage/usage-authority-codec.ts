import type { Database } from "bun:sqlite";
import type { UsageEntry } from "./usage-entry.js";

/** The one protocol that this build reads. A database of an older protocol is set aside. */
export const USAGE_AUTHORITY_PROTOCOL_VERSION = 7;

/** One row per settled attempt. A measured attempt has its tokens and price availability; an unmeasured attempt has zero
 *  tokens and no price, and its coverage says the zeros are not a measurement. `coverage` is `complete`, `partial`, or
 *  `unmeasured`; `cache_read_unreported` is 1 for a measured attempt whose provider did not report cache reads, whose
 *  `cache_read_tokens` is then 0. The entry codec validates both on append. */
const CREATE_USAGE_LEDGER = `
  create table if not exists usage_ledger (
    attempt_id text primary key,
    occurred_at_ms integer not null check (occurred_at_ms >= 0),
    profile_id text not null check (length(profile_id) > 0),
    attribution_kind text not null check (attribution_kind in ('candidate', 'unattributed')),
    provider_id text,
    instance_id text,
    spend_mode text not null check (spend_mode in ('included', 'prepaid', 'automatic', 'direct_api', 'aggregator')),
    credential_lineage text not null check (length(credential_lineage) > 0),
    model text not null check (length(model) > 0),
    classification text not null check (classification in ('subscription_equivalent', 'real_spend')),
    input_tokens integer not null check (input_tokens >= 0),
    output_tokens integer not null check (output_tokens >= 0),
    cache_read_tokens integer not null check (cache_read_tokens >= 0),
    cache_write_tokens integer not null check (cache_write_tokens >= 0),
    reasoning_tokens integer not null check (reasoning_tokens >= 0),
    price_available integer not null check (price_available in (0, 1)),
    estimated_usd real,
    entry_json text not null check (length(entry_json) > 0),
    coverage text not null default 'complete',
    cache_read_unreported integer not null default 0,
    check ((attribution_kind = 'candidate' and provider_id is not null) or (attribution_kind = 'unattributed' and provider_id is null and instance_id is null)),
    check ((price_available = 1 and estimated_usd is not null) or (price_available = 0 and estimated_usd is null))
  )
`;

const CREATE_USAGE_RANGE_INDEX = "create index if not exists usage_ledger_range_idx on usage_ledger (profile_id, occurred_at_ms, attribution_kind, provider_id, instance_id, classification)";
const CREATE_USAGE_QUOTA_INDEX = "create index if not exists usage_ledger_quota_idx on usage_ledger (profile_id, attribution_kind, provider_id, instance_id, spend_mode, classification, occurred_at_ms)";

/** The 0 or 1 flags of one ledger row (named `row` in the statement) that the summary and every read sum into
 *  coverage counts and price availability. An unmeasured row has no price, which does not make a price unavailable. */
export function ledgerRowFlags(row: string) {
  return {
    unmeasured: `${row}.coverage = 'unmeasured'`,
    partial: `${row}.coverage = 'partial'`,
    cacheReadUnreported: `${row}.cache_read_unreported`,
    priceUnavailable: `(${row}.coverage <> 'unmeasured' and ${row}.price_available = 0)`,
  };
}

/** The hourly summary of `usage_ledger` that range reads use for whole hours.
 *  Provider and instance store '' for NULL, which the ledger never
 *  holds as a real value, because a primary key upsert treats NULLs as distinct.
 *  The ledger read summed USD with SQLite `sum()`, which compensates rounding
 *  (Kahan-Babuska-Neumaier), so each row carries its own Neumaier compensation
 *  and a read sums it back in to give the USD that read gave. `attempts` counts
 *  every settled attempt; `unmeasured_attempts` the ones with no usage report,
 *  `partial_attempts` the ones that ended before the final report, and
 *  `cache_read_unreported_attempts` the measured ones whose provider did not
 *  report cache reads. */
export const USAGE_LEDGER_HOURLY = "usage_ledger_hourly_v2";
const CREATE_USAGE_LEDGER_HOURLY = `
  create table if not exists ${USAGE_LEDGER_HOURLY} (
    profile_id text not null, hour_start_ms integer not null, attribution_kind text not null, provider_id text not null, instance_id text not null,
    spend_mode text not null, credential_lineage text not null, model text not null, classification text not null,
    attempts integer not null, unmeasured_attempts integer not null, partial_attempts integer not null, cache_read_unreported_attempts integer not null,
    input_tokens integer not null, output_tokens integer not null, cache_read_tokens integer not null,
    cache_write_tokens integer not null, reasoning_tokens integer not null, estimated_usd real not null, estimated_usd_compensation real not null, price_unavailable integer not null,
    primary key (profile_id, hour_start_ms, attribution_kind, provider_id, instance_id, spend_mode, credential_lineage, model, classification)
  ) without rowid
`;
/** New ledgers start empty. v0.1.2 to v0.1.7 read this table at each open and each range read of a profile that they share
 *  with this build, and fail without it. Compatibility: last written by v0.1.7. */
const CREATE_USAGE_LEDGER_HOURLY_BACKLOG = `create table if not exists ${USAGE_LEDGER_HOURLY}_backlog (id integer primary key check (id = 0), folded_through_rowid integer not null, through_rowid integer not null)`;

/** Folds each new ledger row into the summary by the Neumaier step, one row at
 *  a time, because a grouped `sum()` rounds away the compensation that the read
 *  needs. The summary is kept by a trigger in the database, not by the append
 *  code, so an older binary that inserts into the same ledger keeps it exact too. */
function hourlyInsert(row: "new" | "ledger"): string {
  const flags = ledgerRowFlags(row);
  return `
  insert into ${USAGE_LEDGER_HOURLY}
  select ${row}.profile_id, (${row}.occurred_at_ms / 3600000) * 3600000, ${row}.attribution_kind, coalesce(${row}.provider_id, ''), coalesce(${row}.instance_id, ''), ${row}.spend_mode, ${row}.credential_lineage, ${row}.model, ${row}.classification,
    1, ${flags.unmeasured}, ${flags.partial}, ${flags.cacheReadUnreported},
    ${row}.input_tokens, ${row}.output_tokens, ${row}.cache_read_tokens, ${row}.cache_write_tokens, ${row}.reasoning_tokens,
    coalesce(${row}.estimated_usd, 0), 0, ${flags.priceUnavailable}
  ${row === "new" ? "where true" : "from usage_ledger ledger where rowid > $after and rowid <= $through order by rowid"}
  on conflict (profile_id, hour_start_ms, attribution_kind, provider_id, instance_id, spend_mode, credential_lineage, model, classification) do update set
    attempts = attempts + 1, unmeasured_attempts = unmeasured_attempts + excluded.unmeasured_attempts, partial_attempts = partial_attempts + excluded.partial_attempts,
    cache_read_unreported_attempts = cache_read_unreported_attempts + excluded.cache_read_unreported_attempts,
    input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
    cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens, cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
    reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
    -- Every SET expression reads the row before the update, as the Neumaier step needs.
    estimated_usd_compensation = estimated_usd_compensation + case when abs(estimated_usd) > abs(excluded.estimated_usd)
      then (estimated_usd - (estimated_usd + excluded.estimated_usd)) + excluded.estimated_usd
      else (excluded.estimated_usd - (estimated_usd + excluded.estimated_usd)) + estimated_usd end,
    estimated_usd = estimated_usd + excluded.estimated_usd,
    price_unavailable = max(price_unavailable, excluded.price_unavailable);
  `;
}

/** The earlier writer may have exited after committing protocol 7 but before
 *  it counted all existing attempts. Finish only that recorded interval once,
 *  in the opening transaction. Compatibility: last written by v0.1.7. */
function finishInterruptedSummary(db: Database): void {
  const backlog = `${USAGE_LEDGER_HOURLY}_backlog`;
  const pending = db.query<{ folded_through_rowid: number; through_rowid: number }, []>(`select * from ${backlog}`).get();
  if (pending === null) return;
  db.query(hourlyInsert("ledger")).run({ $after: pending.folded_through_rowid, $through: pending.through_rowid });
  db.exec(`delete from ${backlog}`);
}

/** Initialize the ledger and its summary inside the profile's opening transaction. */
export function initializeUsageLedger(db: Database): void {
  db.exec(CREATE_USAGE_LEDGER);
  db.exec(CREATE_USAGE_LEDGER_HOURLY);
  db.exec(CREATE_USAGE_LEDGER_HOURLY_BACKLOG);
  finishInterruptedSummary(db);
  db.exec(`create trigger if not exists ${USAGE_LEDGER_HOURLY}_insert after insert on usage_ledger begin ${hourlyInsert("new")} end`);
  db.exec(CREATE_USAGE_RANGE_INDEX);
  db.exec(CREATE_USAGE_QUOTA_INDEX);
}


export const CREATE_USAGE_RESET_IN_FLIGHT = `
  create table if not exists subscription_usage_reset_in_flight (
    provider_id text not null,
    instance_id text not null,
    subject_digest text not null,
    action_id text not null check (length(action_id) > 0),
    credit_id text not null check (length(credit_id) > 0),
    provider_key text not null check (length(provider_key) > 0),
    reviewed_incarnation text not null check (length(reviewed_incarnation) > 0),
    reviewed_revision integer not null check (reviewed_revision >= 0),
    primary key (provider_id, instance_id, subject_digest)
  )
`;


export interface RawUsageLedgerEntry { readonly entry_json: string }

/** Serializes one validated entry in the stable byte order used for idempotent attempt comparison. */
export function canonicalUsageEntry(entry: UsageEntry): string {
  const attribution = entry.attribution.kind === "candidate"
    ? { kind: entry.attribution.kind, providerId: entry.attribution.providerId, ...(entry.attribution.instanceId === undefined ? {} : { instanceId: entry.attribution.instanceId }) }
    : { kind: entry.attribution.kind };
  const identity = { attemptId: entry.attemptId, occurredAt: entry.occurredAt, profileId: entry.profileId };
  const serving = { attribution, spendMode: entry.spendMode, credentialLineage: entry.credentialLineage, model: entry.model };
  if (entry.coverage === "unmeasured") return JSON.stringify({ ...identity, ...serving, classification: entry.classification, coverage: entry.coverage });
  const price = entry.price.kind === "priced"
    ? { kind: entry.price.kind, estimatedUsd: entry.price.estimatedUsd, rateCard: Object.fromEntries(Object.entries(entry.price.rateCard).sort(([left], [right]) => left.localeCompare(right))), provenance: entry.price.provenance }
    : { kind: entry.price.kind, reason: entry.price.reason };
  const { input, output, cacheRead, cacheWrite, cacheWrite1h, reasoning } = entry.tokens;
  const tokens = { input, output, cacheRead, cacheWrite, ...(cacheWrite1h === undefined ? {} : { cacheWrite1h }), reasoning };
  return JSON.stringify({ ...identity, currency: entry.currency, ...serving, tokens, classification: entry.classification, price, coverage: entry.coverage });
}

/** The bindings of one `usage_ledger` row, in its column order. `ledgerProfileId` is the profile as this ledger spells
 *  it. An unmeasured entry and an unreported cache read store 0 tokens, which the coverage columns mark as no
 *  measurement. */
export function usageLedgerRow(entry: UsageEntry, ledgerProfileId: string) {
  const measured = entry.coverage === "unmeasured" ? undefined : entry;
  return {
    $attempt: entry.attemptId, $occurred: Date.parse(entry.occurredAt), $profile: ledgerProfileId, $attribution: entry.attribution.kind,
    $provider: entry.attribution.kind === "candidate" ? entry.attribution.providerId : null,
    $instance: entry.attribution.kind === "candidate" ? entry.attribution.instanceId ?? null : null,
    $mode: entry.spendMode, $lineage: entry.credentialLineage, $model: entry.model, $classification: entry.classification,
    $input: measured?.tokens.input ?? 0, $output: measured?.tokens.output ?? 0, $cacheRead: measured?.tokens.cacheRead ?? 0,
    $cacheWrite: measured?.tokens.cacheWrite ?? 0, $reasoning: measured?.tokens.reasoning ?? 0,
    $available: measured?.price.kind === "priced" ? 1 : 0,
    $usd: measured?.price.kind === "priced" ? measured.price.estimatedUsd : null,
    $json: canonicalUsageEntry(entry),
    $coverage: entry.coverage,
    $cacheReadUnreported: measured !== undefined && measured.tokens.cacheRead === null ? 1 : 0,
  };
}

export const INSERT_USAGE_LEDGER_ROW = "insert into usage_ledger values ($attempt,$occurred,$profile,$attribution,$provider,$instance,$mode,$lineage,$model,$classification,$input,$output,$cacheRead,$cacheWrite,$reasoning,$available,$usd,$json,$coverage,$cacheReadUnreported)";


export interface UsageRangeBounds { readonly startMs: number; readonly endMs: number; readonly start: string; readonly end: string }

/** Validates a strict half-open ledger range. */
export function usageRangeBounds(startMs: number, endMs: number): UsageRangeBounds {
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs) || startMs < 0 || startMs >= endMs) throw new Error("Usage range must be a non-empty half-open range of non-negative safe integers");
  return { startMs, endMs, start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() };
}
/** Derives the current local calendar month as a strict half-open range. */
export function localMonthBounds(atMs: number): UsageRangeBounds {
  const at = new Date(atMs);
  if (!Number.isFinite(at.getTime())) throw new Error("Usage month timestamp must be finite");
  const start = new Date(at.getFullYear(), at.getMonth(), 1).getTime();
  const end = new Date(at.getFullYear(), at.getMonth() + 1, 1).getTime();
  return usageRangeBounds(start, end);
}
