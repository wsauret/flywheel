import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js";
import type { StoredFact } from "../../../infra/substrate/store/event-store-types.js";
import { isRetiredFactVersion } from "../../../infra/substrate/store/fact-retention-registry.js";
import type { UsageEntry } from "../../../infra/providers/llm/usage/usage-entry.js";
import { Log } from "../../../infra/diagnostics/log.js";
import { parseSessionRuntimeFact } from "../../../infra/substrate/runtime-facts/runtime-fact-parser.js";
import { SESSION_RUNTIME_FACT_DEFINITIONS, type UsageMeasurement } from "../../../infra/substrate/runtime-facts/runtime-fact-types.js";

const log = Log.create({ service: "durable-usage" });

const KNOWN_USAGE_MEASURED_VERSIONS: ReadonlySet<number> = new Set(
  SESSION_RUNTIME_FACT_DEFINITIONS.flatMap((definition) => definition.type === "model.usage.measured" ? [definition.version] : []),
);
const warnedUnknownVersions = new Set<number>();

/** Reads one `model.usage.measured` fact as the settled measurement of one attempt. A version that this build does
 *  not know returns undefined. One that a newer build wrote gives one warning per version for each process; a retired
 *  one gives none, because the deletion of old chats accounts for it. Invalid facts of a known version throw. */
export function settledUsageMeasurement(event: StoredFact): UsageMeasurement | undefined {
  if (!KNOWN_USAGE_MEASURED_VERSIONS.has(event.version)) {
    if (!isRetiredFactVersion(event.type, event.version) && !warnedUnknownVersions.has(event.version)) {
      warnedUnknownVersions.add(event.version);
      log.warn("usage fact version is unknown to this build; its usage is not counted", { version: event.version, sessionId: event.sessionId });
    }
    return undefined;
  }
  const fact = parseProjectionFact(event, parseSessionRuntimeFact);
  return fact.type === "model.usage.measured" ? fact.payload : undefined;
}

/** Returns canonical committed UsageEntry records in fact order, read through `settledUsageMeasurement`. */
export function usageEntriesFromFacts(events: readonly StoredFact[]): UsageEntry[] {
  return events.flatMap((event) => {
    if (event.type !== "model.usage.measured") return [];
    const measurement = settledUsageMeasurement(event);
    if (measurement === undefined) return [];
    const { parentToolUseId: _parentToolUseId, budgetStreamId: _budgetStreamId, requestPurpose: _requestPurpose, ...entry } = measurement;
    return [entry];
  });
}
