import type {
  ExperimentMeasuredBaseline,
  ExperimentProxyStanding,
  ExperimentProxyValue,
  ExperimentReference,
  ExperimentResultLabel,
  ExperimentRun,
  ExperimentRunAssessment,
  ExperimentSegmentAnalysis,
  MetricDirection,
} from "./types.js";

/** Whether a run's metric is a measurement of its idea. A crash or failed
 *  checks gave no result, whatever metric the run carries. */
export function isMeasured(run: ExperimentRun): boolean {
  return run.status === "keep" || run.status === "discard";
}

/** The one status that logs a result which failed its measurement or its checks. */
export const FAILED_RESULT_STATUS = { measurement_failed: "crash", checks_failed: "checks_failed" } as const;

export function isBetter(current: number, best: number, direction: MetricDirection): boolean {
  return direction === "lower" ? current < best : current > best;
}

export function sortedMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  // SAFETY: values is non-empty, so mid and mid - 1 (only read for even lengths >= 2) are in range.
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

/** The best kept gain over the baseline as a multiple of the median absolute
 *  deviation of the segment's metrics, for a segment whose noise floor is
 *  unknown. Null with fewer than three metrics or no spread. */
function madConfidence(values: readonly number[], baseline: number, bestKept: number): number | null {
  if (values.length < 3) return null;
  const median = sortedMedian(values);
  const mad = sortedMedian(values.map((value) => Math.abs(value - median)));
  if (mad === 0) return null;
  if (bestKept === baseline) return null;
  return Math.abs(bestKept - baseline) / mad;
}

/** The spread of the baseline samples in metric units, or null when one
 *  sample cannot show any spread. */
export function measuredNoiseFloor(samples: readonly number[]): number | null {
  if (samples.length < 2) return null;
  return Math.max(...samples) - Math.min(...samples);
}

/** Labels a full result against the reference. Without a measured noise
 *  floor, the labels compare the raw values. */
export function labelResult(
  metric: number,
  reference: number,
  noiseFloor: number | null,
  direction: MetricDirection,
): ExperimentResultLabel {
  const improvement = direction === "lower" ? reference - metric : metric - reference;
  const floor = noiseFloor ?? 0;
  if (improvement > floor) return "gain";
  if (-improvement > floor) return "regression";
  return "within_noise";
}

/** The key of one reference tree's proxy value. */
export function proxyReferenceKey(commit: string, identity: string): string {
  return `${identity}:${commit}`;
}

/** The proxy value of the reference tree on one proxy identity, when it is known. */
export function referenceProxyValue(analysis: ExperimentSegmentAnalysis, identity: string): number | undefined {
  const commit = analysis.reference?.commit;
  return commit == null ? undefined : analysis.proxy.references.get(proxyReferenceKey(commit, identity));
}

/** True while the proxy in use is one that inverted in this segment. */
export function isProxySuspect(proxy: ExperimentProxyStanding): boolean {
  return proxy.current !== null && proxy.inverted.has(proxy.current);
}

const NO_PROXY: ExperimentProxyStanding = { references: new Map(), inversions: 0, used: false, current: null, inverted: new Set() };

/** The analysis of a segment that `experiment.initialized` just started. */
export function emptySegmentAnalysis(segment: number, direction: MetricDirection): ExperimentSegmentAnalysis {
  return { segment, direction, measuredBaseline: null, noiseFloor: null, baseline: null, best: null, reference: null, confidence: null, madMetrics: [], proxy: NO_PROXY };
}

/** The segment with its measured baseline: the median of the samples is the
 *  baseline and the first reference, and their spread is the noise floor. */
export function withMeasuredBaseline(analysis: ExperimentSegmentAnalysis, measured: ExperimentMeasuredBaseline): ExperimentSegmentAnalysis {
  const baseline = sortedMedian(measured.samples);
  return {
    ...analysis,
    measuredBaseline: measured,
    noiseFloor: measuredNoiseFloor(measured.samples),
    baseline,
    reference: analysis.reference ?? { commit: measured.commit, metric: baseline },
  };
}

/** The segment after a new proxy identity screened a reference tree. */
export function withProxyReference(analysis: ExperimentSegmentAnalysis, commit: string, identity: string, value: number): ExperimentSegmentAnalysis {
  const references = new Map(analysis.proxy.references).set(proxyReferenceKey(commit, identity), value);
  return { ...analysis, proxy: { ...analysis.proxy, references, used: true, current: identity } };
}

/** How a full result compares with the segment's reference, and whether
 *  the proxy inverted on it: it ranked the candidate above the reference on
 *  the same identity while the full measurement is a regression. The label is
 *  null before the segment has a reference. */
export function judgeResult(
  analysis: ExperimentSegmentAnalysis,
  metric: number,
  proxy: ExperimentProxyValue | undefined,
): ExperimentRunAssessment {
  const { reference, direction } = analysis;
  if (reference === null) return { label: null, inversion: false };
  const label = labelResult(metric, reference.metric, analysis.noiseFloor, direction);
  const referenceProxy = proxy === undefined ? undefined : referenceProxyValue(analysis, proxy.identity);
  const inversion = proxy !== undefined && referenceProxy !== undefined && label === "regression" && isBetter(proxy.value, referenceProxy, direction);
  return { label, inversion };
}

/** One run judged against the segment as it stood before the run, and the
 *  segment after the run. The label compares the run with the reference; it is
 *  null for a run that gave no result and for the first run of a legacy
 *  segment, which sets the baseline. The inversion compares the run's proxy
 *  value with the reference's on the same identity, also when the checks
 *  failed, because they say nothing about how well the proxy ranks. */
export interface AdvancedSegment {
  readonly analysis: ExperimentSegmentAnalysis;
  readonly label: ExperimentResultLabel | null;
  readonly inversion: boolean;
}

/** Advances the segment by one run in constant work, except for the MAD
 *  confidence of a segment whose noise floor is unknown. */
export function advanceSegment(analysis: ExperimentSegmentAnalysis, run: ExperimentRun): AdvancedSegment {
  const { direction, reference } = analysis;
  const judged = judgeResult(analysis, run.metric, run.proxy);
  const label = isMeasured(run) ? judged.label : null;
  const inversion = run.status !== "crash" && judged.inversion;
  const kept = run.status === "keep";
  const improvesBest = kept && (analysis.best === null || isBetter(run.metric, analysis.best, direction));
  const best = improvesBest ? run.metric : analysis.best;
  const baseline = analysis.baseline ?? run.metric;
  const nextReference: ExperimentReference = improvesBest
    ? { commit: run.commit, metric: run.metric }
    : reference ?? { commit: kept ? run.commit : null, metric: run.metric };
  const madMetrics = analysis.noiseFloor === null && run.metric > 0 ? [...analysis.madMetrics, run.metric] : analysis.madMetrics;
  const next: ExperimentSegmentAnalysis = {
    ...analysis,
    baseline,
    best,
    reference: nextReference,
    madMetrics,
    confidence: confidence(analysis.noiseFloor, baseline, best, madMetrics, direction),
    proxy: advanceProxy(analysis.proxy, run, inversion),
  };
  return { analysis: next, label, inversion };
}

function advanceProxy(proxy: ExperimentProxyStanding, run: ExperimentRun, inversion: boolean): ExperimentProxyStanding {
  if (run.proxy === undefined) return proxy.current === null ? proxy : { ...proxy, current: null };
  const { identity, value } = run.proxy;
  return {
    references: run.status === "keep" ? new Map(proxy.references).set(proxyReferenceKey(run.commit, identity), value) : proxy.references,
    inversions: proxy.inversions + (inversion ? 1 : 0),
    used: true,
    current: identity,
    inverted: inversion && !proxy.inverted.has(identity) ? new Set(proxy.inverted).add(identity) : proxy.inverted,
  };
}

/** The best kept gain as a multiple of the measured noise floor, or the MAD
 *  estimate when the floor is unknown. */
function confidence(noiseFloor: number | null, baseline: number, best: number | null, madMetrics: readonly number[], direction: MetricDirection): number | null {
  if (best === null) return null;
  if (noiseFloor === null) return madConfidence(madMetrics, baseline, best);
  const gain = direction === "lower" ? baseline - best : best - baseline;
  return noiseFloor > 0 && gain > 0 ? gain / noiseFloor : null;
}
