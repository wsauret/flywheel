import { advanceSegment, emptySegmentAnalysis, withMeasuredBaseline, withProxyReference } from "./result-analysis.js";
import type {
  ExperimentMeasuredBaseline,
  ExperimentMetric,
  ExperimentMetricValues,
  ExperimentRun,
  ExperimentState,
  MetricDirection,
} from "./types.js";

function inferMetricUnit(name: string): string {
  if (name.endsWith("µs")) return "µs";
  if (name.endsWith("_ms")) return "ms";
  if (name.endsWith("_s") || name.endsWith("_sec")) return "s";
  if (name.endsWith("_kb")) return "kb";
  if (name.endsWith("_mb")) return "mb";
  return "";
}

function withSecondaryMetrics(
  known: readonly ExperimentMetric[],
  metrics: ExperimentMetricValues,
): readonly ExperimentMetric[] {
  const added = Object.keys(metrics).filter((name) => !known.some((metric) => metric.name === name));
  return added.length === 0 ? known : [...known, ...added.map((name) => ({ name, unit: inferMetricUnit(name) }))];
}

export function emptyExperimentState(): ExperimentState {
  return { results: [], secondaryMetrics: [], segment: emptySegmentAnalysis(0, "lower") };
}

/** Starts the analysis of an initialized segment: its secondary metrics,
 *  baseline, best, confidence, and proxy standing start empty. */
export function startExperimentSegment(state: ExperimentState, segment: number, direction: MetricDirection): void {
  state.secondaryMetrics = [];
  state.segment = emptySegmentAnalysis(segment, direction);
}

/** Records the current segment's measured baseline, which sets its baseline,
 *  its first reference, and its noise floor. */
export function recordExperimentBaseline(state: ExperimentState, segment: number, baseline: ExperimentMeasuredBaseline): void {
  if (segment === state.segment.segment) state.segment = withMeasuredBaseline(state.segment, baseline);
}

/** Records the proxy value of a reference tree on one proxy identity. */
export function recordProxyReference(state: ExperimentState, segment: number, commit: string, identity: string, value: number): void {
  if (segment === state.segment.segment) state.segment = withProxyReference(state.segment, commit, identity, value);
}

/** Adds one strictly decoded run and advances the current segment's analysis
 *  by it. A run of the current segment carries its assessment; its label
 *  stays null in a legacy segment, so history recorded before Flywheel
 *  measured baselines reads as it did. */
export function recordExperimentRun(state: ExperimentState, run: ExperimentRun): void {
  let assessed = run;
  if (run.segment === state.segment.segment) {
    const advanced = advanceSegment(state.segment, run);
    const label = state.segment.measuredBaseline === null ? null : advanced.label;
    assessed = { ...run, assessment: { label, inversion: advanced.inversion } };
    state.segment = advanced.analysis;
  }
  state.results = [...state.results, assessed];
  state.secondaryMetrics = withSecondaryMetrics(state.secondaryMetrics, run.metrics);
}
