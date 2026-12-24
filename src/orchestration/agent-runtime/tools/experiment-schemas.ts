const string = (description: string) => ({ type: "string", description } as const)

export const initExperimentSchema = {
  type: "object",
  properties: {
    name: string('Human-readable name for this experiment session (e.g. "Optimizing liquid for fastest execution and parsing")'),
    metric_name: string('Display name for the primary metric (e.g. "total_µs", "bundle_kb", "val_bpb"). Shown in dashboard headers.'),
    metric_unit: string('Unit for the primary metric. Use "µs", "ms", "s", "kb", "mb", or "" for unitless. Affects number formatting. Default: ""'),
    direction: { type: "string", enum: ["lower", "higher"], description: 'Whether "lower" or "higher" is better for the primary metric. Default: "lower".' },
    measure_command: string("Approved command that emits the declared METRIC lines."),
    checks_command: { type: ["string", "null"], description: "Approved checks command, or null when no checks are required." },
    work_dir: string("Dedicated Git worktree root for this experiment session."),
    max_iterations: { type: ["integer", "null"], minimum: 1, description: "Maximum experiment iterations, or null for the runtime limit." },
    protected_paths: { type: "array", items: { type: "string" }, description: "Path globs the experiment cannot write." },
    sealed_paths: { type: "array", items: { type: "string" }, description: "Path globs the experiment cannot read." },
    baseline_runs: { type: "integer", minimum: 1, maximum: 3, description: "How many times Flywheel measures the unchanged code to set the baseline and the noise floor. Default and maximum: 3. Use fewer only for a slow measurement; with 1 the noise floor is not measured." },
  },
  required: ["name", "metric_name", "measure_command", "work_dir"],
  additionalProperties: false,
} as const

export const runExperimentSchema = {
  type: "object",
  properties: {
    timeout_seconds: { type: "number", description: "Kill after this many seconds (default: 600)" },
    checks_timeout_seconds: { type: "number", description: "Kill the approved checks command after this many seconds (default: 300)." },
    proxy_command: string("Your fast proxy measure, if you use one. Flywheel runs it on this candidate and on the best kept tree, with the screened tree as its working directory, and compares its primary METRIC line. Pass it on every call while you use the proxy; omit it to stop."),
    proxy_files: { type: "array", items: { type: "string" }, description: "Files of the proxy, outside the measured tree. Their content is part of the proxy identity, so any change to them counts as a new proxy." },
  },
  additionalProperties: false,
} as const

/** The longest `theme` that `log_experiment` accepts, which keeps the run record small. */
export const EXPERIMENT_THEME_MAX_LENGTH = 60

export const logExperimentSchema = {
  type: "object",
  properties: {
    commit: string("Git commit hash (short, 7 chars)"),
    metric: { type: "number", description: "The primary optimization metric value (e.g. seconds, val_bpb). 0 for crashes." },
    status: { type: "string", enum: ["keep", "discard", "crash", "checks_failed"] },
    theme: string(`Short tag of the idea family this run belongs to, at most ${EXPERIMENT_THEME_MAX_LENGTH} characters, e.g. "row cache". Use the exact same tag for every run of the same idea: the run record that opens your context after a reset groups the runs by theme.`),
    description: string("Short description of what this experiment tried"),
    metrics: { type: "object", additionalProperties: { type: "number" }, description: 'Additional metrics to track as { name: value } pairs, e.g. { "compile_µs": 4200, "render_µs": 9800 }. These are shown alongside the primary metric for tradeoff monitoring.' },
    force: { type: "boolean", description: "Set to true to allow adding a new secondary metric that wasn't tracked before. Only use for metrics that have proven very valuable to watch." },
    asi: { type: "object", additionalProperties: true, description: "Actionable Side Information - structured diagnostics for this run. Free-form key/value pairs. Parsed ASI from run_experiment output is merged automatically; use this to add or override fields." },
    simplification: { type: "boolean", description: "Set to true when the change is a genuine simplification. Only a simplification may keep a result within the noise floor." },
  },
  required: ["commit", "metric", "status", "theme", "description"],
  additionalProperties: false,
} as const
