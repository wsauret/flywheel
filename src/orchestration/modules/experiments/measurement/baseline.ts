import type { OwnedCommandRunner } from "../../../../infra/owned-command.js"
import { readExperimentHead } from "../git/git-operations.js"
import type { ExperimentMeasuredBaseline } from "../state/types.js"
import { runExperimentCommands } from "./experiment-command-runner.js"

/** How many times a segment start measures the unchanged code, and the most
 *  it measures; the agent may choose fewer for a slow measurement. */
export const DEFAULT_BASELINE_SAMPLES = 3

/** Measures the unchanged, clean worktree `samples` times with the recorded
 *  measure command. The worktree must be clean at the same commit before the
 *  first sample and after every sample, so every sample describes the commit
 *  it is recorded for. Rejects otherwise, and when a measurement fails or
 *  omits the primary metric. An abort of `signal` ends the running command. */
export async function measureExperimentBaseline(input: {
  readonly platform: NodeJS.Platform
  readonly workDir: string
  readonly measureCommand: string
  readonly metricName: string
  readonly samples: number
  readonly run: OwnedCommandRunner
  readonly signal?: AbortSignal
}): Promise<ExperimentMeasuredBaseline> {
  const commit = await cleanHead(input.workDir, input.run)
  if (commit === undefined) throw new Error("The experiment worktree has uncommitted changes. The baseline measures the unchanged, committed code.")
  const samples: number[] = []
  for (let sample = 1; sample <= input.samples; sample += 1) {
    const result = await runExperimentCommands({
      platform: input.platform,
      cwd: input.workDir,
      measureCommand: input.measureCommand,
      checksCommand: null,
      run: input.run,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    const value = result.metrics[input.metricName]
    if (result.status !== "passed" || value === undefined) {
      throw new Error(`Baseline measurement ${sample} of ${input.samples} did not produce METRIC ${input.metricName}.\n${result.modelOutput}`)
    }
    if ((await cleanHead(input.workDir, input.run)) !== commit) {
      throw new Error(`The measure command changed the experiment worktree or its commit during baseline measurement ${sample}. It must leave both unchanged.`)
    }
    samples.push(value)
  }
  return { commit, samples }
}

/** The worktree's commit while it has no uncommitted or untracked change. */
async function cleanHead(workDir: string, run: OwnedCommandRunner): Promise<string | undefined> {
  const status = await run(["git", "-C", workDir, "status", "--porcelain", "--untracked-files=all"])
  if (status.exitCode !== 0 || status.stdout.length > 0) return undefined
  return readExperimentHead(workDir, run)
}
