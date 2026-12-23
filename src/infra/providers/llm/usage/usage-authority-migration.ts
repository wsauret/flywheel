import type { Database } from "bun:sqlite";
import { USAGE_LEDGER_COVERAGE_COLUMNS } from "./usage-authority-codec.js";
import type { UsageEntry } from "./usage-entry.js";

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

/** Adds the coverage columns that a protocol 6 ledger lacks. It rewrites no row, so the open costs the same at any
 *  ledger size. */
export function addMissingCoverageColumns(opened: Database): void {
  const columns = new Set(opened.query<{ name: string }, []>("pragma table_info(usage_ledger)").all().map(({ name }) => name));
  for (const column of USAGE_LEDGER_COVERAGE_COLUMNS) if (!columns.has(column.name)) opened.exec(`alter table usage_ledger add column ${column.definition}`);
}
