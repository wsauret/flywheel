import { expect, test } from "bun:test"
import type { OwnedCommandResult, OwnedCommandRunner } from "../../../../../../src/infra/owned-command.js"
import { measureExperimentBaseline } from "../../../../../../src/orchestration/modules/experiments/measurement/baseline.js"

function result(stdout: string, exitCode = 0): OwnedCommandResult {
  return { exitCode, stdout, stderr: "", stdoutBytes: new TextEncoder().encode(stdout), timedOut: false }
}

interface Measurement {
  readonly output: string
  /** What the measure command leaves behind: a new head or a changed status. */
  readonly effect?: { readonly head?: string; readonly status?: string }
}

/** A worktree whose head and status each measurement may change. */
function runner(measurements: readonly Measurement[], initialStatus = "") {
  const pending = [...measurements]
  let head = "abc1234"
  let status = initialStatus
  const commands: string[] = []
  const run: OwnedCommandRunner = async (command) => {
    commands.push(command.join(" "))
    if (command[0] === "git" && command.includes("rev-parse")) return result(`${head}\n`)
    if (command[0] === "git" && command.includes("status")) return result(status)
    const next = pending.shift()
    head = next?.effect?.head ?? head
    status = next?.effect?.status ?? status
    return result(next?.output ?? "")
  }
  return { run, commands }
}

const input = { platform: "linux" as const, workDir: "/repo", measureCommand: "measure", metricName: "latency" }

test("measures the unchanged commit the requested number of times through the recorded command", async () => {
  const { run, commands } = runner([{ output: "METRIC latency=10" }, { output: "METRIC latency=12" }, { output: "METRIC latency=11" }])

  expect(await measureExperimentBaseline({ ...input, samples: 3, run })).toEqual({ commit: "abc1234", samples: [10, 12, 11] })
  expect(commands.filter((command) => command.includes("measure"))).toEqual(["bash -lc measure", "bash -lc measure", "bash -lc measure"])
})

test("refuses a dirty start, a sample without the primary metric, and a sample that leaves the tree or the commit changed", async () => {
  await expect(measureExperimentBaseline({ ...input, samples: 1, run: runner([{ output: "METRIC latency=10" }], " M src/a.ts\n").run }))
    .rejects.toThrow("The experiment worktree has uncommitted changes.")
  await expect(measureExperimentBaseline({ ...input, samples: 2, run: runner([{ output: "METRIC latency=10" }, { output: "METRIC other=1" }]).run }))
    .rejects.toThrow("Baseline measurement 2 of 2 did not produce METRIC latency.")
  // A later sample would restore the file, but the check after each sample sees the change first.
  await expect(measureExperimentBaseline({ ...input, samples: 2, run: runner([{ output: "METRIC latency=10", effect: { status: " M src/a.ts\n" } }, { output: "METRIC latency=9", effect: { status: "" } }]).run }))
    .rejects.toThrow("during baseline measurement 1")
  await expect(measureExperimentBaseline({ ...input, samples: 3, run: runner([{ output: "METRIC latency=10" }, { output: "METRIC latency=10", effect: { head: "def5678" } }]).run }))
    .rejects.toThrow("during baseline measurement 2")
})
