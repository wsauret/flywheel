import { MONEY_SPENT, SUBSCRIPTION_VALUE, type BudgetView } from "../session/budget-protocol-types.js"
import type { RuntimeAuthView } from "../auth/auth-status-protocol-types.js"
import { paidModeAwaitsAnswer } from "../auth/subscription-spend-consent-protocol-types.js"
import { Schema } from "effect"
import { reportedUsageFraction, SubscriptionUsageMetricSchema, SubscriptionUsageSpendSourceSchema } from "../../infra/providers/llm/usage/subscription-usage.js"
import { RequestPurposeSchema, type RequestPurpose } from "../../infra/providers/llm/usage/request-purpose.js"
import { RuntimeAuthStatusScopeSchema } from "../auth/auth-status-protocol-schemas.js"
import { defineProtocolModule, defineProtocolMutation, defineProtocolQuery, type ModuleRow } from "../protocol-module.js"
import { formatGenerationSpeed, GenerationStatisticsSchema, type GenerationStatistics } from "../session/generation-statistics.js"
import { firstReadWords, newerWords, type Ellipsis } from "../runtime/reading.js"


export const USAGE_HISTORY_RANGES = ["24h", "7d", "Month", "All"] as const
export type UsageHistoryRange = (typeof USAGE_HISTORY_RANGES)[number]

/** The authority incarnation that metadata states while the ledger does not open, which no ledger has. */
export const USAGE_LEDGER_UNAVAILABLE = "unavailable"

export type UsageProtocolMetadata = typeof UsageProtocolMetadataSchema.Type

/** Current usage revision, and whether a provider check has ended, without aggregating recorded activity or checking providers. */
export interface UsageMetadataResult extends UsageProtocolMetadata { readonly kind: "usage.metadata" }

export type UsageTokens = typeof UsageTokensSchema.Type

/** How complete the usage evidence of a set of requests is. `attempts` counts measured requests, whose tokens the
 *  totals hold. `unmeasuredAttempts` were served without a usage report and add no tokens or money.
 *  `partialAttempts` are measured requests whose report ended early, so their tokens are lower bounds.
 *  `cacheComplete` is false when some measured request did not report its cache reads, so the cache totals and any
 *  hit rate are unknown. */
export type UsageCoverageCounts = Pick<UsageModelSummary, keyof typeof UsageCoverageCountsFields>

export type UsageModelSummary = typeof UsageModelSummarySchema.Type
export type UsageQuotaAccounting = typeof UsageQuotaAccountingSchema.Type
export type UsageSubscriptionObservation = typeof UsageSubscriptionObservationSchema.Type

/** Identity distinguishes accounts in one profile. A subscription can have a Flywheel cap on a pooled metric
 *  with no provider limit. A metered key has an observation only when its provider reports a balance. */
export type UsageAccountSource = typeof UsageAccountSourceSchema.Type

/** ledgerHeldFrom is the time of the last ledger answer while the ledger is unavailable. */
export type UsageAccountsResult = typeof UsageAccountsResultSchema.Type

/** The logins that distinguish active accounts of one provider. Count before filtering by spend range. */
export function accountLogins(sources: Iterable<Pick<UsageAccountSource, "providerId" | "sourceId" | "identity">>) {
  const logins = new Map<string, { identity: string }>()
  for (const group of Map.groupBy(sources, source => source.providerId).values()) {
    if (group.length < 2) continue
    for (const source of group) if (source.identity) logins.set(source.sourceId, { identity: source.identity })
  }
  return logins
}

export type UsageSpendSource = typeof UsageSpendSourceSchema.Type
export type UsageSpendResult = typeof UsageSpendResultSchema.Type

export type UsageStatsSummary = Omit<UsageModelSummary, "model">

/** The requests of one kind that Flywheel sent by itself, which the totals also hold. */
export type UsageOwnRequests = UsageSessionStats["ownRequests"][number]

export type UsageToolStats = typeof UsageToolStatsSchema.Type

/** A rebuild can publish verified session totals before the request breakdown is ready. */
export type UsageStatsReading = UsageSessionStats | typeof UsageStatsLoadingSchema.Type

export type UsageSessionStats = typeof UsageSessionStatsSchema.Type

/** Provider-reported prompt volume. Writes are uncached input, not cache hits;
 * output is kept separate because reasoning can overlap it. No input has no rate. */
export function usageTokenBreakdown(tokens: Pick<UsageTokens, "input" | "output" | "cacheRead" | "cacheWrite">) {
  const input = tokens.input + tokens.cacheRead + tokens.cacheWrite
  return {
    input,
    cached: tokens.cacheRead,
    uncached: tokens.input + tokens.cacheWrite,
    cacheWrite: tokens.cacheWrite,
    output: tokens.output,
    cacheHitRate: input > 0 ? tokens.cacheRead / input : null,
  }
}

/** Why cache detail reads as unavailable: history from before per-request accounting, or a provider that did not
 *  report cache reads for some request. */
const USAGE_CACHE_UNAVAILABLE_REASON = "not reported for every request"

const number = (value: number) => value.toLocaleString("en-US")

/** Request coverage beside a token reading, such as `12 measured requests (1 partial) · 2 unmeasured`. A partial
 *  request is a measured one, so it appears inside the measured count. Each qualifier appears only when it is not 0. */
export function usageCoverageText(counts: UsageCoverageCounts): string {
  const partial = counts.partialAttempts > 0 ? ` (${counts.partialAttempts.toLocaleString("en-US")} partial)` : ""
  return [
    `${counts.attempts.toLocaleString("en-US")} measured request${counts.attempts === 1 ? "" : "s"}${partial}`,
    ...(counts.unmeasuredAttempts > 0 ? [`${counts.unmeasuredAttempts.toLocaleString("en-US")} unmeasured`] : []),
  ].join(" · ")
}

/** Adds the coverage of several readings. */
export function sumUsageCoverage(values: readonly UsageCoverageCounts[]): UsageCoverageCounts {
  return values.reduce((sum, value) => ({
    attempts: sum.attempts + value.attempts,
    unmeasuredAttempts: sum.unmeasuredAttempts + value.unmeasuredAttempts,
    partialAttempts: sum.partialAttempts + value.partialAttempts,
    cacheComplete: sum.cacheComplete && value.cacheComplete,
  }), { attempts: 0, unmeasuredAttempts: 0, partialAttempts: 0, cacheComplete: true })
}

/** Separate the two amounts even when one rounds to zero. */
export function usageAmounts(summary: Pick<UsageStatsSummary, "estimatedBilledUsd" | "includedValueUsd">) {
  return { spent: formatUsd(summary.estimatedBilledUsd), value: `${SUBSCRIPTION_VALUE.mark}${formatUsd(summary.includedValueUsd)}` }
}

/** The share of reported input that came from cache, or why it has no rate. */
function cacheShare(summary: UsageStatsSummary): string {
  const rate = usageTokenBreakdown(summary.tokens).cacheHitRate
  if (!summary.cacheComplete) return "cache use unavailable"
  return rate === null ? "" : `${(rate * 100).toFixed(1)}% from cache`
}

/** Counts for one model or a whole session. Only a missing measurement needs a coverage note. */
export function statsTokenLines(summary: UsageStatsSummary, tools?: readonly UsageToolStats[]) {
  const { input, output, cacheWrite } = usageTokenBreakdown(summary.tokens)
  const share = cacheShare(summary)
  const calls = tools?.reduce((sum, tool) => sum + tool.calls, 0)
  const failed = tools?.reduce((sum, tool) => sum + tool.errors, 0)
  return [
    { label: "Requests", value: summary.partialAttempts || summary.unmeasuredAttempts ? usageCoverageText(summary) : number(summary.attempts) },
    { label: "Input", value: `${number(input)} tokens${share ? `, ${share}` : ""}` },
    ...(cacheWrite ? [{ label: "Cache writes", value: `${number(cacheWrite)} tokens` }] : []),
    { label: "Output", value: `${number(output)} tokens` },
    ...(calls === undefined ? [] : [{ label: "Tool calls", value: `${number(calls)}, ${number(failed ?? 0)} failed` }]),
  ]
}

/** The selected scope, and its cost split only when work below it made requests. */
export function statsCosts(stats: UsageSessionStats, agent?: boolean): ReturnType<typeof detailedCosts>
export function statsCosts(stats: UsageStatsReading, agent?: boolean): ReturnType<typeof detailedCosts> | undefined
export function statsCosts(stats: UsageStatsReading, agent?: boolean) {
  if (!stats.loading) return detailedCosts(stats, agent)
  const { budget } = stats
  if (!budget) return undefined
  const amounts = usageAmounts({ estimatedBilledUsd: budget.totalBilledCost, includedValueUsd: budget.totalCost - budget.totalBilledCost })
  return { scope: "Including subagents and workflows", updating: stats.updating, rows: [{ label: "Total", ...amounts }] }
}

function detailedCosts(stats: UsageSessionStats, agent = stats.agent) {
  const direct = agent ? "This agent" : "This session"
  const below = agent ? "Subagents" : "Subagents and workflows"
  return {
    updating: stats.updating,
    scope: agent ? "This agent with its subagents" : "This session with its subagents and workflows",
    rows: [
      { label: "Total", ...usageAmounts(stats.totals) },
      ...(stats.descendants.attempts + stats.descendants.unmeasuredAttempts > 0 ? [
        { label: direct, ...usageAmounts(stats.direct) },
        { label: below, ...usageAmounts(stats.descendants) },
      ] : []),
    ],
  }
}
/** Never infer request counts or cache use from the verified token total. */
export function statsOverview(stats: UsageStatsReading, ellipsis?: Ellipsis) {
  if (!stats.loading) return { details: stats, priceUnavailable: stats.totals.priceUnavailable }
  const { budget } = stats
  return {
    priceUnavailable: budget?.priceUnavailable,
    pending: budget ? `${number(budget.totalTokens)} tokens · ${firstReadWords("Loading details", ellipsis)}` : firstReadWords("Loading statistics", ellipsis),
  }
}

/** Shared comparison readings and coverage copy for descendant-scoped Stats. */
export function generationSpeedLines(generation: GenerationStatistics) {
  const { totals } = generation
  const rows = totals.measuredRequests === 0 ? [] : generation.models.map((model) => ({
    // A request of a model that takes no effort records "off", which is no effort to name (PI-MODEL-044).
    label: model.reasoningEffort === "off" ? model.model : `${model.model} · ${model.reasoningEffort ?? "not recorded"}`,
    value: formatGenerationSpeed(model.averageTokensPerSecond) || "Not measured",
  }))
  if (!rows.length && totals.averageTokensPerSecond !== null) rows.push({ label: "Average", value: formatGenerationSpeed(totals.averageTokensPerSecond) })
  const count = (value: number, unit: string) => value ? `${value.toLocaleString("en-US")} ${unit}${value === 1 ? "" : "s"}` : ""
  const coverageLines = [[
    count(totals.measuredRequests, "measured request"),
    count(totals.unmeasuredRequests, "unmeasured request"),
    count(totals.excludedBlocks, "excluded output block"),
  ].filter(Boolean).join(" · ")]
  if (!generation.coverageComplete) coverageLines.push("Some output could not be timed. Older requests may have no measurements.")
  return {
    rows, coverageLines,
    basisLine: "O200kBase comparison tokens for streamed text and tool arguments, not billed tokens.",
  }
}

const OWN_REQUEST_LABELS = {
  compaction: "Compaction",
  "session-title": "Titles",
  "learning-review": "Learning reviews",
  "side-call": "Side questions",
  "script-call": "Script model calls",
  "catch-up-summary": "Catch-ups",
} satisfies { readonly [purpose in RequestPurpose]: string }

/** The heading and rows that every client shows for the requests that Flywheel sent by itself, or undefined
 *  when there is none. */
export function ownRequestLines({ ownRequests }: Pick<UsageSessionStats, "ownRequests">) {
  if (ownRequests.length === 0) return undefined
  return {
    heading: "Sent by Flywheel, included above",
    rows: ownRequests.map((own) => {
      const count = own.attempts + own.unmeasuredAttempts
      const unmeasured = own.unmeasuredAttempts > 0 ? ` (${own.unmeasuredAttempts.toLocaleString("en-US")} unmeasured)` : ""
      const { spent, value } = usageAmounts(own)
      const amount = own.includedValueUsd === 0 ? spent : own.estimatedBilledUsd === 0 ? value : `${MONEY_SPENT.label} ${spent} · ${SUBSCRIPTION_VALUE.label} ${value}`
      const cost = own.priceUnavailable ? `${amount} · price unavailable` : amount
      return {
        purpose: own.purpose,
        label: OWN_REQUEST_LABELS[own.purpose],
        value: `${count.toLocaleString("en-US")} ${count === 1 ? "request" : "requests"}${unmeasured} · ${cost}`,
      }
    }),
  }
}

/** Sum reported buckets before deriving ratios, so large requests carry their
 * actual weight. The total field keeps its existing accounting meaning. */
export function sumUsageTokens(values: readonly UsageTokens[]): UsageTokens {
  return values.reduce((sum, value) => ({
    input: sum.input + value.input,
    output: sum.output + value.output,
    cacheRead: sum.cacheRead + value.cacheRead,
    cacheWrite: sum.cacheWrite + value.cacheWrite,
    reasoning: sum.reasoning + value.reasoning,
    total: sum.total + value.total,
  }), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0 })
}

/** One cache reading and recovery destination shared by client Status views. */
export function usageStatsStatusRow(stats: UsageStatsReading | undefined): ModuleRow {
  let value = "Unavailable"
  if (stats?.loading) value = "Unavailable · Open Stats"
  else if (stats) {
    const rate = usageTokenBreakdown(stats.totals.tokens).cacheHitRate
    value = stats.totals.cacheComplete
      ? `${rate === null ? "No usage yet" : `${Math.round(rate * 100)}% of input from cache`}${stats.partial ? " · partial" : ""}`
      : `Unavailable · ${USAGE_CACHE_UNAVAILABLE_REASON}`
    if (stats.updating) value += " · last known"
  }
  return { id: USAGE_STATS_SURFACE, label: "Cache", value, action: { kind: "surface", id: USAGE_STATS_SURFACE } }
}



/** What one hour of the ledger cost on a source: what was billed and what a subscription covered. */
export type UsageSpendPoint = typeof UsageSpendPointSchema.Type

/** Spend points are oldest first. A metered account has only these, without quota windows. */
export type UsageHistorySource = typeof UsageHistorySourceSchema.Type

export type UsageHistoryResult = typeof UsageHistoryResultSchema.Type

export type UsageMutationResult = { readonly ok: true; readonly usage: UsageProtocolMetadata } | { readonly ok: false; readonly error: string }
export type UsageApplyResetResult = { readonly kind: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed" | "uncertain" | "stale" }


const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
const NonNegativeFinite = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))
const ProviderStatusSchema = Schema.Literals(["ok", "warning", "exhausted", "unknown"])
const SpendModeSchema = Schema.Literals(["included", "prepaid", "automatic", "direct_api", "aggregator"])

const UsageProtocolMetadataSchema = Schema.Struct({
  profileId: Schema.NonEmptyString,
  authorityIncarnation: Schema.NonEmptyString,
  revision: NonNegativeInt,
  generation: NonNegativeInt,
  asOf: NonNegativeInt,
  /** No provider check has answered for the accounts of `generation` yet. A check that fails or finds nothing new ends
   *  this without a new revision. */
  checking: Schema.optionalKey(Schema.Literal(true)),
})

const UsageTokensSchema = Schema.Struct({ input: NonNegativeInt, output: NonNegativeInt, cacheRead: NonNegativeInt, cacheWrite: NonNegativeInt, reasoning: NonNegativeInt, total: NonNegativeInt })
const UsageCoverageCountsFields = { attempts: NonNegativeInt, unmeasuredAttempts: NonNegativeInt, partialAttempts: NonNegativeInt, cacheComplete: Schema.Boolean }
const UsageModelSummarySchema = Schema.Struct({ model: Schema.NonEmptyString, ...UsageCoverageCountsFields, tokens: UsageTokensSchema, estimatedBilledUsd: NonNegativeFinite, includedValueUsd: NonNegativeFinite, priceUnavailable: Schema.Boolean })
const UsageStatsSummarySchema = Schema.Struct({ ...UsageCoverageCountsFields, tokens: UsageTokensSchema, estimatedBilledUsd: NonNegativeFinite, includedValueUsd: NonNegativeFinite, priceUnavailable: Schema.Boolean })
const UsageToolStatsSchema = Schema.Struct({ name: Schema.NonEmptyString, calls: NonNegativeInt, errors: NonNegativeInt, blocked: NonNegativeInt, cancelled: NonNegativeInt, interrupted: NonNegativeInt, stopped: NonNegativeInt })
const UsageStatsLoadingSchema = Schema.Struct({
  sessionId: Schema.NonEmptyString, asOf: NonNegativeInt, loading: Schema.Literal(true), updating: Schema.optionalKey(Schema.Literal(true)),
  budget: Schema.optionalKey(Schema.Struct({
    totalCost: NonNegativeFinite, totalBilledCost: NonNegativeFinite, totalTokens: NonNegativeInt, priceUnavailable: Schema.Boolean,
  })),
})
const UsageSessionStatsSchema = Schema.Struct({
  loading: Schema.optionalKey(Schema.Literal(false)),
  /** A completed reading while newer work is being counted. */
  updating: Schema.optionalKey(Schema.Literal(true)),
  agent: Schema.optionalKey(Schema.Boolean), sessionId: Schema.NonEmptyString, asOf: NonNegativeInt, partial: Schema.Boolean, descendantCount: NonNegativeInt,
  direct: UsageStatsSummarySchema, descendants: UsageStatsSummarySchema, totals: UsageStatsSummarySchema,
  models: Schema.Array(UsageModelSummarySchema), tools: Schema.Array(UsageToolStatsSchema),
  /** One entry per purpose, in fixed order. Requests without a purpose count in the totals alone. */
  ownRequests: Schema.Array(Schema.Struct({ purpose: RequestPurposeSchema, ...UsageStatsSummarySchema.fields })),
  generation: GenerationStatisticsSchema,
})
const UsageAccountWindowSummarySchema = Schema.Struct({ ...UsageCoverageCountsFields, tokens: UsageTokensSchema, includedValueUsd: NonNegativeFinite, priceUnavailable: Schema.Boolean })
const UsagePeriodMetadataSchema = Schema.Struct({ startMs: NonNegativeInt, endMs: NonNegativeInt, trackingStartMs: NonNegativeInt, partial: Schema.Boolean, incomplete: Schema.Boolean })
const AvailableUsageAccountActivitySchema = UsageAccountWindowSummarySchema
  .pipe(Schema.fieldsAssign(UsagePeriodMetadataSchema.fields), Schema.fieldsAssign({ state: Schema.Literal("available"), estimatedBilledUsd: NonNegativeFinite }))
  .pipe(Schema.refine((value): value is typeof value => value.startMs <= value.endMs, { message: "expected an ordered half-open activity range" }))
const UsageAccountActivitySchema = Schema.Union([
  AvailableUsageAccountActivitySchema,
  Schema.Struct({ state: Schema.Literal("ledger-unavailable") }),
])
const AvailableUsageQuotaAccountingSchema = UsageAccountWindowSummarySchema.pipe(
  Schema.fieldsAssign({ state: Schema.Literal("available"), metricKey: Schema.NonEmptyString, startMs: NonNegativeInt, endMs: NonNegativeInt, trackingStartMs: NonNegativeInt, partial: Schema.Boolean }),
  Schema.refine((value): value is typeof value => value.startMs < value.endMs, { message: "expected a non-empty half-open quota window" }),
)
const UsageQuotaWindowAccountingSchema = Schema.Union([
  AvailableUsageQuotaAccountingSchema,
  Schema.Struct({ state: Schema.Literal("window-unavailable"), metricKey: Schema.NonEmptyString }),
])
const UsageQuotaAccountingSchema = Schema.Union([
  Schema.Struct({ state: Schema.Literal("available"), windows: Schema.Array(UsageQuotaWindowAccountingSchema) }),
  Schema.Struct({ state: Schema.Literal("ledger-unavailable") }),
  Schema.Struct({ state: Schema.Literal("window-unavailable") }),
])
const UsageSubscriptionObservationBaseSchema = Schema.Struct({ plan: Schema.optionalKey(Schema.String), tier: Schema.optionalKey(Schema.String), providerStatus: ProviderStatusSchema, observedAtMs: NonNegativeInt, metrics: Schema.Array(SubscriptionUsageMetricSchema), spendSources: Schema.Array(SubscriptionUsageSpendSourceSchema),
  /** The last saved reading, which no check has confirmed since the profile's accounts changed. A reset waits for that check. */
  checking: Schema.optionalKey(Schema.Literal(true)) })
const UsageSubscriptionObservationSchema = Schema.Union([
  UsageSubscriptionObservationBaseSchema.pipe(Schema.fieldsAssign({ state: Schema.Literal("supported") })),
  UsageSubscriptionObservationBaseSchema.pipe(Schema.fieldsAssign({ state: Schema.Literal("stale"), message: Schema.optionalKey(Schema.String) })),
  UsageSubscriptionObservationBaseSchema.pipe(Schema.fieldsAssign({ state: Schema.Literal("failure"), message: Schema.String })),
  Schema.Struct({ state: Schema.Literal("failure"), message: Schema.String }),
  Schema.Struct({ state: Schema.Literal("pending") }),
  Schema.Struct({ state: Schema.Literal("unsupported"), message: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ state: Schema.Literal("identity-unavailable"), message: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ state: Schema.Literal("expired-auth"), message: Schema.optionalKey(Schema.String) }),
])
const UsageBankedResetCreditSchema = Schema.Struct({ expiresAtMs: Schema.optionalKey(Schema.NullOr(NonNegativeInt)), title: Schema.optionalKey(Schema.String), description: Schema.optionalKey(Schema.String) })
const UsageBankedResetsSchema = Schema.Struct({ availableCount: NonNegativeInt, credits: Schema.Array(UsageBankedResetCreditSchema) })
const UsageAllowanceCapSchema = Schema.Struct({ metricKey: Schema.NonEmptyString, value: NonNegativeFinite })
const UsageAccountSourceBaseSchema = Schema.Struct({ sourceId: Schema.NonEmptyString, providerId: Schema.NonEmptyString, label: Schema.NonEmptyString, active: Schema.Literal(true), activity: UsageAccountActivitySchema, identity: Schema.optionalKey(Schema.NonEmptyString) })
const UsageAccountSourceSchema = Schema.Union([
  UsageAccountSourceBaseSchema.pipe(Schema.fieldsAssign({ kind: Schema.Literal("subscription"), quotaAccounting: UsageQuotaAccountingSchema, observation: UsageSubscriptionObservationSchema, bankedResets: Schema.optionalKey(UsageBankedResetsSchema), allowanceCap: Schema.optionalKey(UsageAllowanceCapSchema) })),
  UsageAccountSourceBaseSchema.pipe(Schema.fieldsAssign({ kind: Schema.Literal("metered"), spendMode: Schema.Literals(["direct_api", "aggregator"]), observation: Schema.optionalKey(UsageSubscriptionObservationSchema) })),
])
const UsageAccountsResultSchema = UsageProtocolMetadataSchema.pipe(Schema.fieldsAssign({ kind: Schema.Literal("usage.accounts"), ledgerHeldFrom: Schema.optionalKey(NonNegativeInt), sources: Schema.Array(UsageAccountSourceSchema) }))

const UsageSpendSourceBaseSchema = Schema.Struct({ identity: Schema.optionalKey(Schema.NonEmptyString), sourceId: Schema.NonEmptyString, label: Schema.NonEmptyString, active: Schema.Boolean, spendModes: Schema.Array(SpendModeSchema), ...UsageCoverageCountsFields, tokens: UsageTokensSchema, estimatedBilledUsd: NonNegativeFinite, includedValueUsd: NonNegativeFinite, priceUnavailable: Schema.Boolean, models: Schema.Array(UsageModelSummarySchema) })
const UsageSpendSourceSchema = Schema.Union([
  UsageSpendSourceBaseSchema.pipe(Schema.fieldsAssign({ kind: Schema.Literal("subscription"), providerId: Schema.NonEmptyString })),
  UsageSpendSourceBaseSchema.pipe(Schema.fieldsAssign({ kind: Schema.Literal("metered"), providerId: Schema.NonEmptyString })),
])
const UsageSpendResultSchema = UsageProtocolMetadataSchema.pipe(Schema.fieldsAssign(UsagePeriodMetadataSchema.fields), Schema.fieldsAssign({ kind: Schema.Literal("usage.spend"), range: Schema.Literals(USAGE_HISTORY_RANGES), estimatedBilledUsd: NonNegativeFinite, includedValueUsd: NonNegativeFinite, sources: Schema.Array(UsageSpendSourceSchema) }))

const UsageHistoryResetMarkerSchema = Schema.Struct({ metricName: Schema.NonEmptyString, resetId: Schema.NonEmptyString, resetAtMs: Schema.optionalKey(NonNegativeInt), observedAtMs: NonNegativeInt })
const UsageHistorySampleSchema = Schema.Struct({ hourStartMs: NonNegativeInt, observedAtMs: NonNegativeInt, plan: Schema.optionalKey(Schema.String), tier: Schema.optionalKey(Schema.String), providerStatus: ProviderStatusSchema, metrics: Schema.Array(SubscriptionUsageMetricSchema), spendSources: Schema.Array(SubscriptionUsageSpendSourceSchema) })
const UsageSpendPointSchema = Schema.Struct({ hourStartMs: NonNegativeInt, billedUsd: Schema.Number, includedUsd: Schema.Number })
const UsageHistorySourceSchema = Schema.Struct({ identity: Schema.optionalKey(Schema.NonEmptyString), sourceId: Schema.NonEmptyString, kind: Schema.Literals(["subscription", "metered"]), providerId: Schema.NonEmptyString, label: Schema.NonEmptyString, plan: Schema.optionalKey(Schema.String), tier: Schema.optionalKey(Schema.String), providerStatus: Schema.optionalKey(ProviderStatusSchema), spendSources: Schema.Array(SubscriptionUsageSpendSourceSchema), count: NonNegativeInt, samples: Schema.Array(UsageHistorySampleSchema), latest: Schema.Array(SubscriptionUsageMetricSchema), peak: Schema.Array(SubscriptionUsageMetricSchema), resetMarkers: Schema.Array(UsageHistoryResetMarkerSchema), spend: Schema.Array(UsageSpendPointSchema) })
const UsageHistoryResultSchema = UsageProtocolMetadataSchema.pipe(Schema.fieldsAssign({ kind: Schema.Literal("usage.history"), range: Schema.Literals(USAGE_HISTORY_RANGES), startMs: NonNegativeInt, endMs: NonNegativeInt, sources: Schema.Array(UsageHistorySourceSchema) }))

const UsageAccountsQueryFields = { scope: RuntimeAuthStatusScopeSchema, asOf: Schema.optionalKey(NonNegativeInt), freshnessMs: Schema.optionalKey(NonNegativeInt) }
const UsageSpendQueryFields = { scope: RuntimeAuthStatusScopeSchema, range: Schema.optionalKey(Schema.Literals(USAGE_HISTORY_RANGES)), asOf: Schema.optionalKey(NonNegativeInt) }
const UsageHistoryQueryFields = { scope: RuntimeAuthStatusScopeSchema, range: Schema.Literals(USAGE_HISTORY_RANGES), asOf: Schema.optionalKey(NonNegativeInt) }
const UsageOpenMutationFields = { scope: RuntimeAuthStatusScopeSchema, freshnessMs: Schema.optionalKey(NonNegativeInt) }
const UsageRefreshMutationFields = { scope: RuntimeAuthStatusScopeSchema }
const UsageApplyResetMutationFields = { scope: RuntimeAuthStatusScopeSchema, sourceId: Schema.NonEmptyString, authorityIncarnation: Schema.NonEmptyString, revision: NonNegativeInt, redeemRequestId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)) }
const UsageApplyResetResultSchema: Schema.Codec<UsageApplyResetResult> = Schema.Struct({ kind: Schema.Literals(["reset", "nothingToReset", "noCredit", "alreadyRedeemed", "uncertain", "stale"]) })
const UsageMutationResultSchema: Schema.Codec<UsageMutationResult> = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), usage: UsageProtocolMetadataSchema }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
])


/** The surface both clients open for profile-scoped accounting and provider observations. */
export const USAGE_SURFACE = "usage"
export const USAGE_COMMAND = "usage"
/** The command's one name, which its surface also heads with. */
export const USAGE_COMMAND_NAME = "Usage"
export const USAGE_STATS_SURFACE = "usage-stats"
export const USAGE_STATS_COMMAND = "stats"
export const USAGE_STATS_COMMAND_NAME = "Stats"
export const USAGE_SPEND_SURFACE = "usage-spend"

/** Usage reads are parameterized and have no live cursor. The module owns
 *  their codecs and policies alongside the mutations that refresh observations. */
export const subscriptionUsageProtocol = defineProtocolModule({
  id: "subscription-usage",
  quickAccess: {
    kind: "surface", id: USAGE_SURFACE, label: USAGE_COMMAND_NAME, scope: "profile",
    description: "Review account limits, spend and usage history.",
  },
  hostCommands: [{ key: "sessionStatistics", commandId: USAGE_STATS_COMMAND }],
  domains: [],
  queries: [
    defineProtocolQuery({ query: "usage.metadata", input: { scope: RuntimeAuthStatusScopeSchema }, result: UsageProtocolMetadataSchema.pipe(Schema.fieldsAssign({ kind: Schema.Literal("usage.metadata") })), deadline: "control" }),
    defineProtocolQuery({
      query: "usage.stats", input: { sessionId: Schema.NonEmptyString }, result: Schema.Union([UsageSessionStatsSchema, UsageStatsLoadingSchema]), deadline: "control", background: "delegated",
      withExactBudget(stats: UsageStatsReading, budget: Extract<BudgetView, { totalsLoading: false }>): UsageStatsReading {
        if (!stats.loading) return stats
        const { sessionId, asOf } = stats
        return { sessionId, asOf, loading: true, budget: { totalCost: budget.cost, totalBilledCost: budget.billedCost, totalTokens: budget.tokens, priceUnavailable: budget.priceUnavailable } }
      },
    }),
    defineProtocolQuery({ query: "usage.settledTokens", input: { sessionId: Schema.NonEmptyString }, result: UsageTokensSchema, deadline: "output", background: "delegated" }),
    defineProtocolQuery({ query: "usage.accounts", input: UsageAccountsQueryFields, result: UsageAccountsResultSchema, deadline: "control" }),
    defineProtocolQuery({ query: "usage.spend", input: UsageSpendQueryFields, result: UsageSpendResultSchema, deadline: "control" }),
    defineProtocolQuery({ query: "usage.history", input: UsageHistoryQueryFields, result: UsageHistoryResultSchema, deadline: "control" }),
  ],
  mutations: [
    defineProtocolMutation({ type: "usage.open", repeats: "connection", fields: UsageOpenMutationFields, result: UsageMutationResultSchema }),
    defineProtocolMutation({ type: "usage.refresh", fields: UsageRefreshMutationFields, result: UsageMutationResultSchema }),
    defineProtocolMutation({ type: "usage.apply_reset", fields: UsageApplyResetMutationFields, result: UsageApplyResetResultSchema }),
  ],
})

/** Current-month spend as one declarative status row. A missing reading has no
 *  row, so unavailable accounting never appears as zero. */
export function subscriptionUsageStatusRows(result: UsageSpendResult | undefined): readonly ModuleRow[] {
  if (!result) return []
  return [{ id: "subscription-usage", label: "Usage", value: `$${result.estimatedBilledUsd.toFixed(2)} this month`, action: { kind: "surface", id: USAGE_SURFACE } }]
}

/** Why the last read of a usage view did not land. `delayed`: a background
 *  check failed, or the connection explains the failure
 *  (`explainedByConnection`), so the reading on screen can be behind but
 *  nothing asks the person to act. `failed`: a read or refresh the person
 *  started failed for a reason of its own, which `cause` states. */
export type UsageReadFailure = { readonly kind: "delayed" } | { readonly kind: "failed"; readonly cause: string }

/** The line beside the usage view switch. `detail` is the first line of the
 *  cause, for the view's body, only when a read failed with no reading to show. */
export interface UsageStatusLine {
  readonly text: string
  readonly tone: "muted" | "warning"
  readonly detail?: string
}

/** What the usage status line says, in every client (PI-MODEL-010): the time
 *  of the reading on screen, with its day unless that is today, that it
 *  updates, or that an update is delayed or a refresh failed. A delay or
 *  failure never replaces the reading's time, and only a failure the person
 *  caused reads as a warning. `waiting` is the
 *  client's text for a view without its first reading, `ellipsis` its
 *  ellipsis glyph, and `heldFrom` is what `usageHeldFrom` says of the accounts. */
export function usageStatusLine(input: { readonly loading: boolean; readonly asOf: number | undefined; readonly heldFrom?: number | undefined; readonly failure: UsageReadFailure | undefined; readonly waiting: string; readonly ellipsis: Ellipsis }): UsageStatusLine {
  const asOf = input.heldFrom ?? input.asOf
  const failure = input.failure ?? (input.heldFrom === undefined ? undefined : { kind: "delayed" as const })
  if (input.loading) return { text: asOf === undefined ? input.waiting : newerWords("reading", input.ellipsis), tone: "muted" }
  if (asOf === undefined) {
    if (failure?.kind === "failed") return { text: "Could not read usage", tone: "warning", detail: failure.cause.split("\n", 1)[0] ?? failure.cause }
    // A delayed first read is still a wait: the next check, or the connection's recovery, reads again.
    return { text: failure === undefined ? "" : input.waiting, tone: "muted" }
  }
  const day = new Date(asOf).toDateString() === new Date().toDateString() ? "" : `${shortDate(asOf)}, `
  const time = `As of ${day}${new Date(asOf).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`
  if (failure === undefined) return { text: time, tone: "muted" }
  return failure.kind === "delayed" ? { text: `${time} · update delayed`, tone: "muted" } : { text: `${time} · refresh failed`, tone: "warning" }
}

/** The oldest time that a part of `accounts` holds from, while the ledger does not open or no check has confirmed a reading
 *  for the present accounts. Undefined while nothing in it is held. */
export function usageHeldFrom(accounts: UsageAccountsResult): number | undefined {
  const times = accounts.sources.flatMap(({ observation }) => observation !== undefined && "checking" in observation && observation.checking ? [observation.observedAtMs] : [])
  if (accounts.ledgerHeldFrom !== undefined) times.push(accounts.ledgerHeldFrom)
  return times.length === 0 ? undefined : Math.min(...times)
}

/** Whether a banked reset of `source` waits. The runtime refuses one that was reviewed on a reading that no check
 *  confirmed, or that the ledger did not give. */
export function usageResetWaits(accounts: UsageAccountsResult, source: UsageAccountSource): boolean {
  const { observation } = source
  return accounts.authorityIncarnation === USAGE_LEDGER_UNAVAILABLE || (observation !== undefined && "checking" in observation && observation.checking === true)
}

/** Decides for one open surface when what the runtime states of its usage asks for another read. */
export function createUsageLedgerWatch() {
  /** Whether the ledger did not open when it was last asked. */
  let down = false
  const stateOf = ({ profileId, authorityIncarnation, revision, generation, checking }: UsageProtocolMetadata) => JSON.stringify([profileId, authorityIncarnation, revision, generation, checking])
  return {
    /** `shown` is the reading on screen, or undefined when its newest read failed. A failed read is tried again once when
     *  the ledger is back. Any other failure stays until the person acts. */
    asksRead(next: UsageProtocolMetadata, shown: UsageProtocolMetadata | undefined): boolean {
      const wasDown = down
      down = next.authorityIncarnation === USAGE_LEDGER_UNAVAILABLE
      return shown === undefined ? wasDown && !down : stateOf(next) !== stateOf(shown)
    },
  }
}

/** The auth view whose paid-use words belong to `accounts`. They are of one profile, so the words of the profile that was
 *  left stay beside its accounts until the next accounts arrive. */
export function usageAuthOf(previous: RuntimeAuthView | undefined, next: RuntimeAuthView | undefined, accounts: UsageAccountsResult | undefined): RuntimeAuthView | undefined {
  return previous?.profile.id === accounts?.profileId && next?.profile.id !== accounts?.profileId ? previous : next
}

/** Usage history as every client draws it: one series per window the
 *  provider still reports that saw use in the range, and spend over the
 *  range as one more series. The web charts a series as a line and the
 *  terminal as a sparkline, from the same points, so a window that is
 *  worth showing on one client is worth showing on the other. */

type UsageMetric = UsageHistorySource["latest"][number]
type Value = NonNullable<UsageMetric["used"]>
type ProviderStatus = NonNullable<UsageHistorySource["providerStatus"]>

type UsageSeriesTone = "warn" | "error"

interface HistoryPoint {
  readonly atMs: number
  readonly fraction: number
}

/** One window's use over a range: a point per hourly sample that carried a
 *  usable reading, the provider's resets inside the range, and the latest and
 *  peak readings as the person reads them. */
export interface HistorySeries {
  readonly metricKey: string
  readonly label: string
  readonly points: readonly HistoryPoint[]
  readonly resets: readonly number[]
  readonly latest: string
  readonly peak?: string
  readonly tone?: UsageSeriesTone
}

/** A window the provider classified as detail most readers never need; both
 *  clients hide it until asked. */
export function isDetailWindow(metric: Pick<UsageMetric, "detail">): boolean {
  return metric.detail === true
}

/** The total for a native count reading: the provider's matching limit, else the local cap. */
export function usageCountTotal(metric: UsageMetric, cap: number | undefined): number | undefined {
  if (metric.used?.kind !== "count") return undefined
  return metric.limit?.kind === "count" && metric.limit.unit === metric.used.unit ? metric.limit.value : cap
}

/** How much of a metric is used, between 0 and 1, from whichever pair the
 *  provider reported, else against a cap of Flywheel's own; nothing when
 *  neither gives a usable pair. */
export function usageFraction(metric: UsageMetric, cap: number | undefined): number | undefined {
  return reportedUsageFraction(metric) ?? (cap !== undefined && cap > 0 && metric.used?.kind === "count" ? Math.min(1, metric.used.value / cap) : undefined)
}

/** The time until a usage window resets, as every usage surface words it:
 *  whole hours below two days, then whole days, both rounded up. Undefined
 *  once the reset time has come. */
export function usageResetSpan(resetAtMs: number, now: number): string | undefined {
  if (resetAtMs <= now) return undefined
  const hours = Math.ceil((resetAtMs - now) / 3_600_000)
  if (hours < 48) return `${hours} ${hours === 1 ? "hour" : "hours"}`
  return `${Math.ceil(hours / 24)} days`
}

/** When a metric's window resets, as Usage shows it on every client. */
export function usageResetText(metric: UsageMetric, now: number): string | undefined {
  const resetAtMs = metric.timing.kind === "exact" ? metric.timing.endMs : metric.timing.resetAtMs
  if (resetAtMs === undefined) return metric.timing.kind === "unavailable" && metric.timing.resetId ? `Reset: ${metric.timing.resetId}` : undefined
  const span = usageResetSpan(resetAtMs, now)
  return span === undefined ? "Reset due" : `Resets in ${span}`
}

/** Formats a bounded share as a whole percentage without rounding a partial reading to full. */
export function formatUsagePercent(fraction: number): string {
  const rounded = Math.round(fraction * 100)
  return rounded === 100 && fraction < 1 ? "<100%" : `${rounded}%`
}

/** Format a reported value with its unit, in the same units as the usage history. */
export function formatUsageValue(value: Value): string {
  switch (value.kind) {
    case "percentage":
      return formatUsagePercent(value.value)
    case "money":
      return value.value.toLocaleString("en-US", { style: "currency", currency: value.currency })
    case "count":
      return `${value.value.toLocaleString("en-US")} ${value.unit}`
  }
}

/** A window's reading in words: its fraction when one is known, else the
 *  value the provider sent. */
function latestReading(metric: UsageMetric): string {
  const fraction = usageFraction(metric, undefined)
  if (fraction !== undefined) return `${formatUsagePercent(fraction)} used`
  if (metric.used !== undefined && metric.limit !== undefined) return `${formatUsageValue(metric.used)} of ${formatUsageValue(metric.limit)}`
  if (metric.remaining !== undefined) return `${formatUsageValue(metric.remaining)} left`
  if (metric.used !== undefined) return `${formatUsageValue(metric.used)} used`
  return "No reading"
}

/** Colors one window, never applying another window's exhaustion to its reading. */
export function usageWindowTone(metric: UsageMetric, fraction: number | undefined, status?: ProviderStatus): UsageSeriesTone | undefined {
  if (metric.providerStatus === "exhausted" || fraction === 1) return "error"
  if (metric.providerStatus === "warning" || status === "warning") return "warn"
  return undefined
}

/** What an account that pays for each request says when its provider reports no balance. */
export const PAY_PER_USE = "Pay per use, no plan limit"

/** The prepaid balances an observation reports, in the provider's order: what
 *  is left of each funded balance, else one line saying none is left. Empty
 *  when the provider reported no prepaid balance. An account row shows the
 *  first line; the open account shows them all. */
export function prepaidBalances(observation: UsageSubscriptionObservation): readonly string[] {
  if (!("spendSources" in observation)) return []
  const prepaid = observation.spendSources.filter((source) => source.kind === "prepaid")
  const funded = prepaid.flatMap((source) => source.availability === "funded" && source.remaining !== undefined ? [`${formatUsageValue(source.remaining)} left`] : [])
  if (funded.length > 0) return funded
  return prepaid.some((source) => source.availability === "empty") ? ["No balance left"] : []
}

function formatUsd(value: number): string {
  return value.toLocaleString("en-US", { style: "currency", currency: "USD" })
}

/** The windows a history source reports, over the range the result covers:
 *  the ones the provider named in its newest reading, because a key it has
 *  stopped using is a retired spelling, not a window, and among those the
 *  ones that saw any use in the range, because an untouched reserve window
 *  is an empty chart. The first window stays whatever it saw, so a source is
 *  never blank. */
export function historySeries(source: UsageHistorySource, showDetail: boolean): readonly HistorySeries[] {
  const current = new Set(source.samples.at(-1)?.metrics.map((metric) => metric.metricKey) ?? source.latest.map((metric) => metric.metricKey))
  const peakOf = (key: string) => {
    const peak = source.peak.find((candidate) => candidate.metricKey === key)
    return peak === undefined ? undefined : usageFraction(peak, undefined)
  }
  return source.latest
    .filter((metric) => current.has(metric.metricKey) && (showDetail || !isDetailWindow(metric)))
    .toSorted((left, right) => left.rank - right.rank)
    .filter((metric, index) => index === 0 || (peakOf(metric.metricKey) ?? 0) > 0)
    .map((metric): HistorySeries => {
      const points = source.samples.flatMap((sample): HistoryPoint[] => {
        const reading = sample.metrics.find((candidate) => candidate.metricKey === metric.metricKey)
        const fraction = reading === undefined ? undefined : usageFraction(reading, undefined)
        return fraction === undefined ? [] : [{ atMs: sample.hourStartMs, fraction }]
      })
      const fraction = usageFraction(metric, undefined)
      const peakFraction = peakOf(metric.metricKey)
      const seriesTone = usageWindowTone(metric, fraction, source.providerStatus)
      return {
        metricKey: metric.metricKey,
        label: metric.label,
        points,
        resets: source.resetMarkers.flatMap((marker) => (marker.metricName === metric.metricKey && marker.resetAtMs !== undefined ? [marker.resetAtMs] : [])),
        latest: latestReading(metric),
        ...(peakFraction === undefined ? {} : { peak: `${formatUsagePercent(peakFraction)} peak` }),
        ...(seriesTone === undefined ? {} : { tone: seriesTone }),
      }
    })
}

/** Spend over the range as a series: the billed total climbing hour by hour
 *  for a metered key, and for a subscription only when something was billed
 *  beyond the plan, since its windows already show the plan's use. Nothing
 *  when nothing was billed, so the client can say so instead. */
export function spendSeries(source: UsageHistorySource, startMs: number): readonly HistorySeries[] {
  const billed = source.spend.reduce((total, point) => total + point.billedUsd, 0)
  if (billed <= 0) return []
  let running = 0
  const points = source.spend.map((point): HistoryPoint => ({ atMs: point.hourStartMs, fraction: (running += point.billedUsd) / billed }))
  return [{
    metricKey: "spend",
    label: MONEY_SPENT.label,
    points: [{ atMs: startMs, fraction: 0 }, ...points],
    resets: [],
    latest: `${formatUsd(billed)} in range`,
  }]
}

export const INCOMPLETE_USAGE = "Some ended requests are not counted yet"

export const shortDate = (value: number) => new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric" })

/** Only a matching allowance cap applies to this metric. */
export function capFor(source: UsageAccountSource, metric: UsageMetric): number | undefined {
  return source.kind === "subscription" && source.allowanceCap?.metricKey === metric.metricKey ? source.allowanceCap.value : undefined
}

/** Credit Flywheel only for a cap that supplies the missing provider total. */
export function capNote(metric: UsageMetric, cap: number | undefined): string | undefined {
  return cap !== undefined && metric.used?.kind === "count" && usageCountTotal(metric, undefined) === undefined ? "Flywheel cap" : undefined
}

/** Only a question that the account can answer outranks an accepted mode. */
export function consentStatus(auth: RuntimeAuthView | undefined, providerId: string, sourceId: string): string | undefined {
  const consent = auth?.subscriptionSpendConsent
  if (consent?.kind !== "available") return undefined
  const modes = consent.accounts.find(account => account.providerId === providerId && account.accountCorrelationId === sourceId)?.modes
  if (!modes?.length) return undefined
  if (modes.some(paidModeAwaitsAnswer)) return "Paid use needs your answer"
  return modes.some(mode => mode.decision === "accepted") ? "Paid use allowed" : "Paid use off"
}

function gaps(summary: UsageCoverageCounts & { readonly priceUnavailable: boolean }) {
  return [
    ...(summary.partialAttempts ? [`${number(summary.partialAttempts)} partial`] : []),
    ...(summary.unmeasuredAttempts ? [`${number(summary.unmeasuredAttempts)} unmeasured`] : []),
    ...(summary.priceUnavailable ? ["price unavailable"] : []),
  ]
}

/** The part of one provider limit attributed to Flywheel. No account-wide activity is attributed to a model limit. */
export function windowActivity(source: UsageAccountSource, metricKey: string): string | undefined {
  if (source.kind !== "subscription" || source.quotaAccounting.state !== "available") return undefined
  const window = source.quotaAccounting.windows.find(item => item.metricKey === metricKey)
  if (!window) return undefined
  if (window.state === "window-unavailable") return "Window usage unavailable"
  if (!window.attempts && !window.unmeasuredAttempts) return undefined
  const amount = window.priceUnavailable && !window.includedValueUsd ? "" : `, ${SUBSCRIPTION_VALUE.mark}${formatUsd(window.includedValueUsd)} at API prices`
  const details = gaps(window)
  if (window.attempts) details.unshift(`${number(window.tokens.total)} tokens${amount}`)
  return `Through Flywheel: ${details.join(" · ")}`
}

interface ActivityLine {
  readonly label: string
  readonly value?: string
  readonly tone?: "warn"
}

/** The current calendar month. State the start of tracking once, not once per limit. */
export function activityLines(source: UsageAccountSource): readonly ActivityLine[] {
  const activity = source.activity
  if (activity.state === "ledger-unavailable") return [{ label: "This month" }, { label: "Usage ledger unavailable", tone: "warn" }]
  const start = new Date(activity.startMs)
  const end = new Date(activity.endMs)
  const sameMonth = start.getFullYear() === end.getFullYear() && start.getMonth() === end.getMonth()
  const range = `${shortDate(activity.startMs)}–${sameMonth ? end.getDate() : shortDate(activity.endMs)}`
  const dates = activity.partial ? `${range}, counted since ${shortDate(activity.trackingStartMs)}` : range
  const { spent, value } = usageAmounts(activity)
  const lines: ActivityLine[] = [{ label: "This month", value: dates }]
  if (!activity.partial && source.kind === "subscription" && source.quotaAccounting.state === "available") {
    const partial = source.quotaAccounting.windows.find(window => window.state === "available" && window.partial)
    if (partial?.state === "available") lines.unshift({ label: `Partial windows counted since ${shortDate(partial.trackingStartMs)}` })
  }
  if (activity.attempts) {
    lines.push({ label: MONEY_SPENT.label, value: spent })
    if (source.kind === "subscription") lines.push({ label: SUBSCRIPTION_VALUE.label, value })
    lines.push({ label: "Tokens", value: number(activity.tokens.total) })
  } else if (!activity.unmeasuredAttempts && !activity.incomplete) lines.push({ label: "No usage recorded" })
  const notes = gaps(activity)
  if (notes.length) lines.push({ label: notes.join(" · "), tone: "warn" })
  if (activity.incomplete) lines.push({ label: INCOMPLETE_USAGE, tone: "warn" })
  if (source.kind === "subscription" && source.quotaAccounting.state === "ledger-unavailable") lines.push({ label: "Usage ledger unavailable", tone: "warn" })
  if (source.kind === "subscription" && source.quotaAccounting.state === "window-unavailable" && "metrics" in source.observation) lines.push({ label: "Window usage unavailable" })
  return lines
}

export interface SpendRow {
  readonly key: string
  readonly sourceId?: string
  readonly model?: string
  readonly label: string
  readonly identity?: string
  readonly summary: UsageStatsSummary
  readonly metered?: boolean
}

/** Narrow rows lead with the subscription value, or the bill for metered use. */
export function spendAmounts(row: SpendRow) {
  const { spent, value } = usageAmounts(row.summary)
  const tokens = number(row.summary.tokens.total)
  const primary = row.metered ? spent : value
  const secondary = `${row.metered ? "" : `${spent} spent · `}${tokens} tokens`
  return { spent, value, tokens, primary, secondary }
}

/** The total, then accounts with their models. A model belongs to its account, not to a global model list. */
export function spendRows(spend: UsageSpendResult): readonly SpendRow[] {
  const total: UsageStatsSummary = {
    ...sumUsageCoverage(spend.sources),
    estimatedBilledUsd: spend.estimatedBilledUsd, includedValueUsd: spend.includedValueUsd,
    priceUnavailable: spend.sources.some(source => source.priceUnavailable),
    tokens: sumUsageTokens(spend.sources.map(source => source.tokens)),
  }
  const label = spend.partial || spend.range === "All" ? `Total since ${shortDate(spend.trackingStartMs)}` : "Total"
  const rows: SpendRow[] = [{ key: "total", label, summary: total, metered: spend.sources.every(source => source.kind === "metered") }]
  for (const source of spend.sources) {
    const { sourceId, identity } = source
    const metered = source.kind === "metered"
    rows.push({ key: JSON.stringify([sourceId]), sourceId, metered, label: `${source.label}${source.active ? "" : " · inactive"}`, ...(identity ? { identity } : {}), summary: source })
    for (const summary of source.models) {
      const { model } = summary
      rows.push({ key: JSON.stringify([sourceId, model]), sourceId, metered, model, label: model, summary })
    }
  }
  return rows
}

/** One selectable row's measured activity and the gaps that qualify it. */
export function spendDetail(summary: UsageStatsSummary): string {
  const { input, output, cached, uncached, cacheWrite } = usageTokenBreakdown(summary.tokens)
  const writes = cacheWrite ? `${number(cacheWrite)} cache writes` : ""
  const breakdown = summary.cacheComplete
    ? [`${number(cached)} cached`, `${number(uncached)} uncached${writes ? ` (${writes})` : ""}`]
    : [writes]
  const requests = `${number(summary.attempts)} ${summary.unmeasuredAttempts ? "measured " : ""}request${summary.attempts === 1 ? "" : "s"}`
  return [requests, `${number(input)} input`, cacheShare(summary), ...breakdown, `${number(output)} output`, ...gaps(summary)].filter(Boolean).join(", ")
}
