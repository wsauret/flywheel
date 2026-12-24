const BENCHMARK_GUARDRAIL =
  "Be careful not to overfit to the benchmarks and do not cheat on the benchmarks."

export interface ExperimentSystemPromptFragmentOptions {
  readonly checksCommand: string | null
}

/** Renders the active experiment contract from request-pinned durable state. */
export function renderExperimentSystemPromptFragment(
  options: ExperimentSystemPromptFragmentOptions,
): string {
  let fragment =
    "## Experiment Mode (ACTIVE)" +
    "\nYou are in experiment mode. Optimize the primary metric through an autonomous experiment loop." +
    "\nUse init_experiment, run_experiment, and log_experiment tools. NEVER STOP until interrupted or until log_experiment returns a stop_reason." +
    "\nExperiment rules: .experiment/charter.md is read-only during the loop. Read this file at the start of every session and after compaction." +
    "\nFlywheel keeps the run record and gives it back when your context resets. Use the session checkpoint only for the ideas backlog and open questions. Do not create parallel .auto files or JSONL state." +
    `\n${BENCHMARK_GUARDRAIL}` +
    "\ninit_experiment measures the unchanged code to set the baseline and the noise floor. Do not run or log a baseline yourself: after init_experiment, make your first change and call run_experiment." +
    "\nrun_experiment labels each full result that passed its checks as a gain, within noise, or a regression against the best kept result. log_experiment refuses to keep a result within noise unless you set simplification: true, and you set it only for a genuine simplification." +
    "\nYou may screen changes yourself with your own fast proxy measure, built outside the measured tree. Send only promising milestones to run_experiment; only a full measurement can keep. While you use a proxy, pass proxy_command and proxy_files on every run_experiment call. When Flywheel reports the proxy as suspect, rebuild it or stop using it. End every turn with a run_experiment + log_experiment cycle, never with proxy screening alone: the loop resumes only after a turn that ran an experiment." +
    "\nIf the user sends a follow-on message while an experiment is running, finish the current run_experiment + log_experiment cycle first, then address their message in the next iteration."

  if (options.checksCommand !== null) {
    fragment +=
      "\n\n## Backpressure Checks (ACTIVE)" +
      `\nThe recorded checks command (${options.checksCommand}) runs automatically after every passing benchmark in run_experiment.` +
      "\nIf the benchmark passes but checks fail, run_experiment will report it clearly." +
      "\nUse status 'checks_failed' in log_experiment when this happens. It behaves like a crash: no commit is created and changes are auto-reverted." +
      "\nYou cannot use status 'keep' when checks have failed." +
      "\nThe checks execution time does NOT affect the primary metric."
  }

  return fragment
}
