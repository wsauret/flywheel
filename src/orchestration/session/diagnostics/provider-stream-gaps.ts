import { searchEvents, type EventSearchQuery } from "../../../infra/substrate/store/search/event-search.js"
import type { StoredFact } from "../../../infra/substrate/store/event-store-types.js"
import { formatDuration } from "../../../protocol/client/format.js"
import { parseProjectionFact } from "../../../infra/substrate/projection/event-projection.js"
import { parseProviderRequestAuditFact } from "../runtime-facts/provider-request-audit-facts.js"
import type { ProviderStreamSummary } from "../runtime-facts/provider-request-audit-types.js"

// Analyzes durable stream telemetry summaries. Debug-log rows never enter this
// functional projection.

type Provider = "anthropic" | "openai" | "unknown"

interface GapStats {
  count: number
  mean: number
  p50: number
  p90: number
  p99: number
  max: number
  ge1s: number
  ge2s: number
  ge5s: number
  ge10s: number
}

// The stored summary fact's inter-delta block is the canonical per-millisecond
// gap distribution; the accumulator folds many of these into one combined view.
type SummaryGapStats = ProviderStreamSummary["interDelta"]

interface StatsAccumulator {
  summaries: { count: number; p50: number; p90: number; p99: number }[]
  count: number
  sum: number
  max: number
  ge1s: number
  ge2s: number
  ge5s: number
  ge10s: number
}

function createStatsAccumulator(): StatsAccumulator {
  return { summaries: [], count: 0, sum: 0, max: 0, ge1s: 0, ge2s: 0, ge5s: 0, ge10s: 0 }
}

function addSummary(acc: StatsAccumulator, stats: SummaryGapStats): void {
  if (stats.count === 0) return
  acc.count += stats.count
  acc.sum += stats.meanMs * stats.count
  acc.max = Math.max(acc.max, stats.maxMs)
  acc.ge1s += stats.ge1s
  acc.ge2s += stats.ge2s
  acc.ge5s += stats.ge5s
  acc.ge10s += stats.ge10s
  acc.summaries.push({ count: stats.count, p50: stats.p50Ms, p90: stats.p90Ms, p99: stats.p99Ms })
}

function addMaxOnlySummary(acc: StatsAccumulator, count: number, max: number): void {
  addSummary(acc, {
    count,
    meanMs: max,
    p50Ms: max,
    p90Ms: max,
    p99Ms: max,
    maxMs: max,
    ge1s: max >= 1000 ? count : 0,
    ge2s: max >= 2000 ? count : 0,
    ge5s: max >= 5000 ? count : 0,
    ge10s: max >= 10000 ? count : 0,
  })
}

function finishStats(acc: StatsAccumulator): GapStats {
  if (acc.count === 0) return computeStats([])
  return {
    count: acc.count,
    mean: acc.sum / acc.count,
    p50: approximatePercentile(acc, "p50"),
    p90: approximatePercentile(acc, "p90"),
    p99: approximatePercentile(acc, "p99"),
    max: acc.max,
    ge1s: acc.ge1s,
    ge2s: acc.ge2s,
    ge5s: acc.ge5s,
    ge10s: acc.ge10s,
  }
}

function computeStats(values: number[]): GapStats {
  if (values.length === 0) {
    return { count: 0, mean: 0, p50: 0, p90: 0, p99: 0, max: 0, ge1s: 0, ge2s: 0, ge5s: 0, ge10s: 0 }
  }
  const sorted = [...values].sort((a, b) => a - b)
  const sum = sorted.reduce((acc, value) => acc + value, 0)
  return {
    count: sorted.length,
    mean: sum / sorted.length,
    p50: percentile(sorted, 0.5),
    p90: percentile(sorted, 0.9),
    p99: percentile(sorted, 0.99),
    max: sorted[sorted.length - 1] ?? 0,
    ge1s: sorted.filter((value) => value >= 1000).length,
    ge2s: sorted.filter((value) => value >= 2000).length,
    ge5s: sorted.filter((value) => value >= 5000).length,
    ge10s: sorted.filter((value) => value >= 10000).length,
  }
}

function approximatePercentile(acc: StatsAccumulator, key: "p50" | "p90" | "p99"): number {
  let weighted = 0
  for (const summary of acc.summaries) weighted += summary[key] * summary.count
  return Math.round(weighted / acc.count)
}

function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0
  const index = Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))
  return sorted[index] ?? 0
}

const STREAM_SUMMARY_TYPE = "model.stream.summary.recorded"
const BIG_GAP_MS = 5000
const BUCKET_MS = 2000

interface HistogramBucket {
  startMs: number
  count: number
}

interface TransitionCount {
  transition: string
  count: number
}

export interface StreamGapReport {
  storeFound: boolean
  dbPath: string
  requests: number
  // Time-to-first-visible-token per turn (request sent -> first visible delta).
  warmup: GapStats
  warmupByProvider: { provider: Provider; stats: GapStats }[]
  warmupHistogram: HistogramBucket[]
  timeoutCluster: { startMs: number; count: number; share: number } | null
  // Gaps between consecutive visible deltas within a single stream.
  interDelta: GapStats
  bigGapTransitions: TransitionCount[]
  watchdogStalls: GapStats
}

export function analyzeStreamGaps(scope: Pick<EventSearchQuery, "stateDir" | "sessionId" | "requestId" | "sinceTimestamp" | "untilTimestamp">): StreamGapReport {
  const result = searchEvents({
    ...scope,
    typePatterns: [STREAM_SUMMARY_TYPE],
    limit: 0,
  })
  if (!result.storeFound) return emptyReport(result.dbPath)

  // Versions 1 and 2 are only in chats that the project's open deleted for
  // their format (ARCH-SUBSTRATE-052). Their rows stay until the idle erase.
  const summaries = result.matches.flatMap((row) => row.source === "store" && row.fact.version > 2 ? [parseSummaryFact(row.fact)] : [])
  const warmups: number[] = []
  const warmupBuckets = new Map<Provider, number[]>()
  const interDelta = createStatsAccumulator()
  const watchdog = createStatsAccumulator()
  const bigTransitions = new Map<string, number>()

  for (const summary of summaries) {
    addSummaryGaps(summary, warmups, warmupBuckets, interDelta, watchdog, bigTransitions)
  }

  const warmupHistogram = histogram(warmups)
  return {
    storeFound: true,
    dbPath: result.dbPath,
    requests: summaries.length,
    warmup: computeStats(warmups),
    warmupByProvider: [...warmupBuckets.entries()]
      .map(([provider, values]) => ({ provider, stats: computeStats(values) }))
      .sort((a, b) => b.stats.count - a.stats.count),
    warmupHistogram,
    timeoutCluster: detectTimeoutCluster(warmupHistogram, warmups.length),
    interDelta: finishStats(interDelta),
    bigGapTransitions: [...bigTransitions.entries()]
      .map(([transition, count]) => ({ transition, count }))
      .sort((a, b) => b.count - a.count),
    watchdogStalls: finishStats(watchdog),
  }
}

function addSummaryGaps(
  summary: ProviderStreamSummary,
  warmups: number[],
  warmupBuckets: Map<Provider, number[]>,
  interDelta: ReturnType<typeof createStatsAccumulator>,
  watchdog: ReturnType<typeof createStatsAccumulator>,
  bigTransitions: Map<string, number>,
): void {
  const provider = detectProvider(summary.countsByKind)
  if (summary.firstVisibleDeltaMs !== undefined) addWarmup(warmups, warmupBuckets, provider, summary.firstVisibleDeltaMs)
  addSummary(interDelta, summary.interDelta)
  if (summary.watchdog.thinkingStallCount > 0 && summary.watchdog.maxStallMs !== undefined) {
    addMaxOnlySummary(watchdog, summary.watchdog.thinkingStallCount, summary.watchdog.maxStallMs)
  }
  for (const transition of summary.bigGapTransitions) {
    bigTransitions.set(transition.transition, (bigTransitions.get(transition.transition) ?? 0) + transition.count)
  }
}

function addWarmup(
  warmups: number[],
  warmupBuckets: Map<Provider, number[]>,
  provider: Provider,
  elapsedMs: number,
): void {
  warmups.push(elapsedMs)
  const bucket = warmupBuckets.get(provider) ?? []
  bucket.push(elapsedMs)
  warmupBuckets.set(provider, bucket)
}

// A row that the strict decode refuses is a writer bug, so the reader surfaces
// it as an InvariantViolation rather than letting the analyzer silently drop
// the row (ARCH-BOUNDARIES-004, ARCH-SUBSTRATE-012).
function parseSummaryFact(event: StoredFact): ProviderStreamSummary {
  const fact = parseProjectionFact(event, parseProviderRequestAuditFact)
  if (fact.type !== STREAM_SUMMARY_TYPE) {
    throw new Error(`expected ${STREAM_SUMMARY_TYPE} fact, got ${fact.type}`)
  }
  return fact.payload
}

function detectProvider(countsByKind: StringMap<number>): Provider {
  for (const kind of Object.keys(countsByKind)) {
    if (kind.startsWith("content_block") || kind === "message_start") return "anthropic"
    if (kind.startsWith("response.")) return "openai"
  }
  return "unknown"
}

function histogram(values: number[]): HistogramBucket[] {
  const counts = new Map<number, number>()
  for (const value of values) {
    const start = Math.floor(value / BUCKET_MS) * BUCKET_MS
    counts.set(start, (counts.get(start) ?? 0) + 1)
  }
  return [...counts.entries()]
    .map(([startMs, count]) => ({ startMs, count }))
    .sort((a, b) => a.startMs - b.startMs)
}

// A fixed timeout/retry shows up as a pile-up in a single high bucket rather
// than the smooth decay of natural latency. Flag the largest bucket at or above
// 10s when it holds a disproportionate share of turns.
function detectTimeoutCluster(
  buckets: readonly HistogramBucket[],
  total: number,
): { startMs: number; count: number; share: number } | null {
  if (total === 0) return null
  let candidate: HistogramBucket | null = null
  for (const bucket of buckets) {
    if (bucket.startMs < 10000) continue
    if (!candidate || bucket.count > candidate.count) candidate = bucket
  }
  if (!candidate) return null
  const clusterShare = candidate.count / total
  return clusterShare >= 0.1 ? { startMs: candidate.startMs, count: candidate.count, share: clusterShare } : null
}

function emptyReport(dbPath: string): StreamGapReport {
  const empty = computeStats([])
  return {
    storeFound: false,
    dbPath,
    requests: 0,
    warmup: empty,
    warmupByProvider: [],
    warmupHistogram: [],
    timeoutCluster: null,
    interDelta: empty,
    bigGapTransitions: [],
    watchdogStalls: empty,
  }
}

export function formatStreamGapReport(report: StreamGapReport, options: { json: boolean }): string {
  if (options.json) return JSON.stringify(report)

  const lines: string[] = []
  lines.push(`stream gap analysis over ${report.requests} request(s) in ${report.dbPath}`, "", "warmup (request sent -> first visible token):", `  ${formatStatsLine(report.warmup)}`)
  for (const { provider, stats } of report.warmupByProvider) {
    lines.push(`    ${provider.padEnd(9)} ${formatStatsLine(stats)}`)
  }
  if (report.timeoutCluster) {
    const { startMs, count, share: clusterShare } = report.timeoutCluster
    lines.push(
      `  ⚠ pile-up at ${formatDuration(startMs)}-${formatDuration(startMs + BUCKET_MS)}: ` +
        `${count} turns (${(clusterShare * 100).toFixed(1)}%), likely a fixed timeout/retry, not server latency`,
    )
  }
  lines.push("", "inter-delta gaps (visible delta -> next visible delta, same stream):", `  ${formatStatsLine(report.interDelta)}`)
  if (report.bigGapTransitions.length > 0) {
    lines.push(`  transitions straddled by gaps >= ${formatDuration(BIG_GAP_MS)}:`)
    for (const { transition, count } of report.bigGapTransitions) lines.push(`    ${count}× ${transition}`)
  }
  lines.push("", "watchdog stalls (silence the watchdog flagged):", `  ${formatStatsLine(report.watchdogStalls)}`)
  return lines.join("\n")
}

function formatStatsLine(stats: GapStats): string {
  if (stats.count === 0) return "no samples"
  return (
    `n=${stats.count} mean=${formatDuration(Math.round(stats.mean))} ` +
    `p50=${formatDuration(stats.p50)} p90=${formatDuration(stats.p90)} ` +
    `p99=${formatDuration(stats.p99)} max=${formatDuration(stats.max)} | ` +
    `≥1s ${share(stats.ge1s, stats.count)} ≥2s ${share(stats.ge2s, stats.count)} ` +
    `≥5s ${share(stats.ge5s, stats.count)} ≥10s ${share(stats.ge10s, stats.count)}`
  )
}

function share(part: number, total: number): string {
  if (total === 0) return "0 (0%)"
  return `${part} (${((part / total) * 100).toFixed(1)}%)`
}
interface StringMap<T> { [key: string]: T }
