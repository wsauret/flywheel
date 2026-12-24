export type MetricDirection = "lower" | "higher";

type ExperimentRunStatus = "keep" | "discard" | "crash" | "checks_failed";

export interface ExperimentMetric {
  name: string;
  unit: string;
}

/** Metric values keyed by metric name, as the measure command reported them. */
export interface ExperimentMetricValues {
  readonly [name: string]: number;
}

/** Actionable side information: free-form diagnostics recorded with one run. */
export interface ExperimentSideInformation {
  readonly [key: string]: unknown;
}

export interface ExperimentRun {
  segment: number;
  run: number;
  commit: string;
  metric: number;
  metrics: ExperimentMetricValues;
  status: ExperimentRunStatus;
  /** The family of ideas that the run belongs to. Absent on a run recorded before runs named a theme. */
  theme?: string;
  description: string;
  timestamp: number;
  confidence: number | null;
  durationMs: number | null;
  asi?: ExperimentSideInformation;
  /** The proxy's primary value on this run's candidate tree, when the run used a proxy. */
  proxy?: ExperimentProxyValue;
  /** The agent marked the change as a simplification, which may keep a result within noise. */
  simplification?: true;
  /** Derived by the fold from the facts before this run, never recorded. */
  assessment?: ExperimentRunAssessment;
}

/** One proxy screening value, bound to the proxy identity that produced it. */
export interface ExperimentProxyValue {
  readonly identity: string;
  readonly value: number;
}

/** How a full result compares with the segment's reference, given its noise floor. */
export type ExperimentResultLabel = "gain" | "within_noise" | "regression";

/** What the fold derives for one run. */
export interface ExperimentRunAssessment {
  /** Null for a crash, for failed checks, for the run that set a legacy
   *  segment's baseline, and for every run of a segment without a measured
   *  baseline, so history recorded before Flywheel measured baselines reads
   *  as it did. */
  readonly label: ExperimentResultLabel | null;
  /** The proxy ranked the candidate above the reference while the full
   *  measurement ranked it below the reference by more than the noise floor. */
  readonly inversion: boolean;
}

/** The unchanged code's repeated measurement at segment start. */
export interface ExperimentMeasuredBaseline {
  readonly commit: string;
  readonly samples: readonly number[];
}

/** What the next candidate of a segment is compared with: the best kept run,
 *  or before any keep the measured baseline, or in a legacy segment its first
 *  run. `commit` is null when that first run was not kept, so no tree exists
 *  to screen with a proxy. */
export interface ExperimentReference {
  readonly commit: string | null;
  readonly metric: number;
}

/** The proxy's standing in one segment. */
export interface ExperimentProxyStanding {
  /** Proxy values of reference trees, keyed by `proxyReferenceKey(commit, identity)`. */
  readonly references: ReadonlyMap<string, number>;
  readonly inversions: number;
  /** True once a run or a reference screening of the segment used a proxy. */
  readonly used: boolean;
  /** The identity in use: the newest screening's, or null after a run without a proxy. */
  readonly current: string | null;
  /** Every identity that inverted in the segment. */
  readonly inverted: ReadonlySet<string>;
}

/** The analysis of the current segment, the one owner of its reference,
 *  noise floor, best, and confidence. Each fact replaces it, so a snapshot
 *  keeps the analysis it was taken with. */
export interface ExperimentSegmentAnalysis {
  readonly segment: number;
  readonly direction: MetricDirection;
  /** Null for a legacy segment, which started before Flywheel measured baselines. */
  readonly measuredBaseline: ExperimentMeasuredBaseline | null;
  /** Spread of the measured baseline samples; null when fewer than two exist. */
  readonly noiseFloor: number | null;
  readonly baseline: number | null;
  readonly best: number | null;
  readonly reference: ExperimentReference | null;
  readonly confidence: number | null;
  /** The positive primary metrics of the segment's runs, kept only while the
   *  noise floor is unknown, because only the MAD confidence reads them. */
  readonly madMetrics: readonly number[];
  readonly proxy: ExperimentProxyStanding;
}

/** The analysis of the recorded runs, advanced one fact at a time. */
export interface ExperimentState {
  /** Every run in recording order. A new run replaces the array, so a
   *  snapshot that holds it keeps the runs it was taken with. */
  results: readonly ExperimentRun[];
  secondaryMetrics: readonly ExperimentMetric[];
  segment: ExperimentSegmentAnalysis;
}
