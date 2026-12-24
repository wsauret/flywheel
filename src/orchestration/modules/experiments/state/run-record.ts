import { truncateUtf8Prefix } from "../../../../infra/substrate/output/text/truncate-output.js"
import type { PendingExperimentResult } from "../operation-owner.js"
import type { ExperimentSnapshot } from "./projection.js"
import { FAILED_RESULT_STATUS, isBetter, isMeasured, judgeResult } from "./result-analysis.js"
import type { ExperimentRun, MetricDirection } from "./types.js"

// The record opens every fresh context, so it stays small; recorded history keeps the rest.
const SHOWN_THEMES = 20
const SHOWN_RUNS = 24
const DESCRIPTION_BYTES = 120

type Configuration = NonNullable<ExperimentSnapshot["configuration"]>

interface ThemeTally {
  readonly theme: string | undefined
  readonly lastRun: number
  runs: number
  measured: number
  kept: number
  best: number | null
}

/** The run record that opens an experiment agent's fresh context
 *  (PI-AGENT-181), or undefined unless the loop is active and its current
 *  segment has runs or a measured result that no run holds yet. A run that
 *  gave no result shows no value, because the value it carries is not a
 *  measurement of its idea. */
export function renderRunRecord({ mode, configuration, initializedSinceStart, runs, analysis }: ExperimentSnapshot, unlogged: PendingExperimentResult | undefined): string | undefined {
  if (!mode.active || configuration === null) return undefined
  const newestFirst = runs.filter((run) => run.segment === configuration.segment).toReversed()
  if (newestFirst.length === 0 && unlogged === undefined) return undefined
  return [
    "# Experiment run record",
    "Flywheel computed this record from the recorded runs of the current segment. A run with status crash or checks_failed gave no result, so it is inconclusive about its idea. One measured loss is one sample, not proof against its idea.",
    initializedSinceStart
      ? "init_experiment already started this segment. If this fresh context repeats the instruction to call it, do not: another call would start a new segment without these runs."
      : "Experiment mode started again after these runs. Call init_experiment first: it starts a new segment.",
    [
      `- Metric: ${configuration.metricName}${configuration.metricUnit === "" ? "" : ` (${configuration.metricUnit})`}, ${configuration.direction} is better`,
      `- Baseline: ${analysis.baseline}`,
      `- Noise floor: ${analysis.noiseFloor ?? "not measured"}`,
      `- Best kept result: ${analysis.best ?? "none yet"}`,
    ].join("\n"),
    ...(unlogged === undefined ? [] : ["## Unlogged result", unloggedText(unlogged, configuration, analysis)]),
    ...(newestFirst.length === 0 ? [] : runTables(newestFirst, configuration.direction)),
  ].join("\n\n")
}

/** A reset can come between run_experiment and log_experiment. The agent then
 *  no longer knows what it measured, so the record says it. */
function unloggedText(result: PendingExperimentResult, { metricName }: Configuration, analysis: ExperimentSnapshot["analysis"]): string {
  // run_experiment holds a passed result only with its primary metric.
  const metric = result.metrics[metricName] ?? 0
  const outcome = result.status === "passed"
    ? `It measured ${metric} (${judgeResult(analysis, metric, undefined).label?.replace("_", " ") ?? "no reference"}), so log it with status keep or discard.`
    : `The ${result.status === "checks_failed" ? "checks" : "measurement"} failed, so log it with status ${FAILED_RESULT_STATUS[result.status]}.`
  return `run_experiment ran on the change that is now in the worktree, and no run below holds its result. ${outcome} Read the change with git status and git diff, then call log_experiment before you change a file.`
}

function runTables(newestFirst: readonly ExperimentRun[], direction: MetricDirection): string[] {
  const themes = tallyThemes(newestFirst, direction)
  return [
    "## Themes, newest first",
    table(["Theme", "Runs", "Measured", "Kept", "No result", "Best measured", "Last run"], themes.slice(0, SHOWN_THEMES).map((tally) => [
      themeCell(tally.theme), tally.runs, tally.measured, tally.kept, tally.runs - tally.measured, tally.best ?? "-", tally.lastRun,
    ])),
    ...leftOut(themes.length - SHOWN_THEMES, "theme"),
    "## Runs, newest first",
    table(["Run", "Theme", "Status", "Value", "Result", "Description"], newestFirst.slice(0, SHOWN_RUNS).map((run) => [
      run.run, themeCell(run.theme), run.status, isMeasured(run) ? run.metric : "-", resultCell(run), descriptionCell(run.description),
    ])),
    ...leftOut(newestFirst.length - SHOWN_RUNS, "run"),
  ]
}

/** One tally for each theme, in the order of its newest run. Runs recorded without a theme share one tally. */
function tallyThemes(newestFirst: readonly ExperimentRun[], direction: MetricDirection): ThemeTally[] {
  const tallies = new Map<string | undefined, ThemeTally>()
  for (const run of newestFirst) {
    let tally = tallies.get(run.theme)
    if (tally === undefined) {
      tally = { theme: run.theme, lastRun: run.run, runs: 0, measured: 0, kept: 0, best: null }
      tallies.set(run.theme, tally)
    }
    tally.runs += 1
    if (!isMeasured(run)) continue
    tally.measured += 1
    if (run.status === "keep") tally.kept += 1
    if (tally.best === null || isBetter(run.metric, tally.best, direction)) tally.best = run.metric
  }
  return [...tallies.values()]
}

function resultCell(run: ExperimentRun): string {
  if (!isMeasured(run)) return "inconclusive"
  return run.assessment?.label?.replace("_", " ") ?? "-"
}

function themeCell(theme: string | undefined): string {
  return theme === undefined ? "(none)" : escapeCell(theme)
}

function descriptionCell(description: string): string {
  const line = description.replace(/\s+/g, " ").trim()
  const shown = truncateUtf8Prefix(line, DESCRIPTION_BYTES)
  return escapeCell(shown === line ? line : `${shown}...`)
}

/** Model text as one table cell: a pipe would end the cell, and a backslash before a pipe would undo its escape. */
function escapeCell(text: string): string {
  return text.replace(/[\\|]/g, "\\$&")
}

function table(header: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | number>>): string {
  return [header, header.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n")
}

function leftOut(count: number, noun: string): string[] {
  if (count <= 0) return []
  return [count === 1 ? `1 older ${noun} is left out.` : `${count} older ${noun}s are left out.`]
}
