import { emptySegmentAnalysis, withMeasuredBaseline, withProxyReference } from "../../../../../../src/orchestration/modules/experiments/state/result-analysis.js"
import { expect, test } from "bun:test"
import type { OwnedCommandRunner } from "../../../../../../src/infra/owned-command.js"
import { createRunExperimentTool } from "../../../../../../src/orchestration/modules/experiments/tools/run-experiment.js"
import { createExperimentOperation } from "../../../../../../src/orchestration/modules/experiments/operation-owner.js"
import type { ExperimentRun } from "../../../../../../src/orchestration/modules/experiments/state/types.js"
import type { ExperimentSnapshot } from "../../../../../../src/orchestration/modules/experiments/state/projection.js"
import { realpath, symlink } from "node:fs/promises"
import { join } from "node:path"
import type { ExperimentProxyMeasuredFact } from "../../../../../../src/orchestration/modules/experiments/state/facts.js"
import { temporaryDirectories, projectFolders } from "../../../../../helpers/directories.js"
import { experimentInterruptionMessage, makeContext, stoppableExperimentOperation, testExperimentOperation } from "../../../agent-runtime/tools/_fixtures.js"

const snapshot: ExperimentSnapshot = {
  mode: { active: true, workDir: "/experiment" },
  worktrees: [],
  pendingWorktree: null,
  configuration: {
    segment: 1,
    name: "speed",
    metricName: "latency",
    metricUnit: "ms",
    direction: "lower",
    measureCommand: "measure",
    checksCommand: "checks",
    workDir: "/experiment",
    maxIterations: 2,
    protectedPaths: [],
    sealedPaths: [],
  },
  segments: [],
  runs: [],
  currentSegment: 0,
  secondaryMetrics: [],
  resumedTurns: 0,
  analysis: { ...emptySegmentAnalysis(1, "lower"), baseline: 10, best: 10, reference: { commit: "abc", metric: 10 } },
  protectedPaths: [],
  sealedPaths: [],
  initializedSinceStart: true, guardRevision: 2,
}

const context = makeContext({ executionCwd: "/experiment", ...projectFolders("/experiment") })
const inDirectory = (workDir: string) => makeContext({ executionCwd: workDir, ...projectFolders(workDir) })

function cappedRun(runNumber: number): ExperimentRun {
  return { run: runNumber, segment: 1, commit: "abc", metric: 10, metrics: {}, status: "keep", description: "kept", timestamp: runNumber, confidence: null, durationMs: null }
}

test("refuses a run outside the worktree, then measures there and holds the result for settlement", async () => {
  const operation = testExperimentOperation()
  const commands: string[][] = []
  const responses = ["METRIC latency=9\nMETRIC memory=4", "ok"]
  const run: OwnedCommandRunner = async (command) => {
    commands.push([...command])
    const stdout = responses.shift()!
    return { exitCode: 0, stdout, stderr: "", stdoutBytes: new TextEncoder().encode(stdout), timedOut: false }
  }
  const captured: string[] = []
  const tool = createRunExperimentTool({ replay: async () => snapshot, operation, run, platform: "linux", scratchDir: "/scratch", prepareScratch: async () => {}, record: async () => {}, captureTree: async ({ cwd }) => { captured.push(cwd); return "tree-before" } })

  expect(await tool.execute({}, inDirectory("/repo"))).toEqual({ outcome: "error", content: "The session's current directory is not the experiment worktree /experiment. Call change_directory with that path first." })
  expect(operation.snapshot().status).toBe("idle")
  expect(commands).toEqual([])
  expect(captured).toEqual([])

  const response = await tool.execute({}, context)

  expect(response.outcome).toBe("ok")
  expect(commands).toEqual([["bash", "-lc", "measure"], ["bash", "-lc", "checks"]])
  expect(captured).toEqual(["/experiment", "/experiment"])
  expect(operation.snapshot()).toEqual({
    status: "pending",
    value: {
      status: "passed",
      metrics: { latency: 9, memory: 4 },
      durationMs: expect.any(Number),
      measuredTree: "tree-before",
      resultTree: "tree-before",
    },
  })
})

test("refuses an exhausted cap without running a command", async () => {
  let ran = false
  const tool = createRunExperimentTool({
    replay: async () => ({ ...snapshot, runs: [cappedRun(1), cappedRun(2)] }),
    operation: testExperimentOperation(),
    run: async () => {
      ran = true
      throw new Error("unexpected")
    },
    platform: "linux",
    scratchDir: "/scratch",
    prepareScratch: async () => {}, record: async () => {},
    captureTree: async () => "tree",
  })

  const response = await tool.execute({}, context)
  expect(response).toEqual({ outcome: "error", content: "Experiment iteration limit reached (2)." })
  expect(ran).toBe(false)
})

test("a successful command without the primary metric fails and interrupts the operation", async () => {
  const operation = testExperimentOperation()
  const tool = createRunExperimentTool({
    replay: async () => snapshot,
    operation,
    run: async () => ({ exitCode: 0, stdout: "METRIC memory=4", stderr: "", stdoutBytes: new Uint8Array(), timedOut: false }),
    platform: "linux",
    scratchDir: "/scratch",
    prepareScratch: async () => {}, record: async () => {},
    captureTree: async () => "tree",
  })

  const response = await tool.execute({}, context)
  expect(response).toEqual({ outcome: "error", content: 'Measurement succeeded but did not emit primary METRIC "latency".' })
  expect(operation.snapshot()).toEqual({ status: "interrupted" })
  expect(await operation.blocker()).toBe(experimentInterruptionMessage)
})

test("requires the primary metric even when later checks fail", async () => {
  const operation = testExperimentOperation()
  const responses = [
    { exitCode: 0, stdout: "METRIC memory=4", stderr: "", stdoutBytes: new Uint8Array(), timedOut: false },
    { exitCode: 1, stdout: "failed", stderr: "", stdoutBytes: new Uint8Array(), timedOut: false },
  ]
  const tool = createRunExperimentTool({
    replay: async () => snapshot,
    operation,
    run: async () => responses.shift()!,
    platform: "linux",
    scratchDir: "/scratch",
    prepareScratch: async () => {}, record: async () => {},
    captureTree: async () => "tree",
  })

  const response = await tool.execute({}, context)
  expect(response).toEqual({ outcome: "error", content: 'Measurement succeeded but did not emit primary METRIC "latency".' })
  expect(responses).toHaveLength(0)
  expect(operation.snapshot()).toEqual({ status: "interrupted" })
})

test.each([
  ["checks", 0, 1, "checks_failed"],
  ["measurement", 1, 0, "crash"],
] as const)("a better number whose %s failed reads as no result, never as a gain", async (failed, measureExit, checksExit, status) => {
  const exits = [measureExit, checksExit]
  const tool = createRunExperimentTool({
    replay: async () => snapshot,
    operation: testExperimentOperation(),
    run: async () => ({ exitCode: exits.shift() ?? 0, stdout: "METRIC latency=1", stderr: "", stdoutBytes: new Uint8Array(), timedOut: false }),
    platform: "linux",
    scratchDir: "/scratch",
    prepareScratch: async () => {}, record: async () => {},
    captureTree: async () => "tree",
  })

  const response = await tool.execute({}, context)

  expect(response.outcome).toBe("ok")
  expect(response.content).toContain(`Result: none, because the ${failed} failed. Log it with status ${status}.`)
  expect(response.content).not.toMatch(/gain|within noise|regression/)
})

test("records the operation marker before commands and blocks redispatch after an unknown outcome", async () => {
  const order: string[] = []
  const operation = createExperimentOperation({
    dropInFlight: async () => {},
    listInFlight: async () => [],
    putInFlight: async () => { order.push("marker") },
    record: async () => { throw new Error("unexpected experiment fact") },
  })
  const tool = createRunExperimentTool({
    replay: async () => snapshot,
    operation,
    run: async () => {
      order.push("command")
      throw new Error("command outcome unavailable")
    },
    platform: "linux",
    scratchDir: "/scratch",
    prepareScratch: async () => {}, record: async () => {},
    captureTree: async () => {
      order.push("tree")
      return "tree"
    },
  })

  expect(await tool.execute({}, context)).toEqual({ outcome: "error", content: "command outcome unavailable" })
  expect(order).toEqual(["marker", "tree", "command"])
  expect(operation.snapshot()).toEqual({ status: "interrupted" })
  expect(await operation.blocker()).toBe(experimentInterruptionMessage)
  expect(await tool.execute({}, context)).toEqual({ outcome: "error", content: experimentInterruptionMessage })
  expect(order).toEqual(["marker", "tree", "command"])
})

const temporary = temporaryDirectories()

/** A segment in `workDir` whose baseline was measured at abc1234 with a noise floor of 2. */
function measuredAt(workDir: string, sealedPaths: readonly string[] = []): ExperimentSnapshot {
  return {
    ...snapshot,
    mode: { active: true, workDir },
    configuration: { ...snapshot.configuration!, workDir, maxIterations: null, sealedPaths: [...sealedPaths] },
    currentSegment: 1,
    analysis: withMeasuredBaseline(emptySegmentAnalysis(1, "lower"), { commit: "abc1234", samples: [10, 12, 11] }),
  }
}

/** Answers Git, the measure and checks commands, and the proxy, which scores
 *  the candidate in `workDir` and the reference anywhere else. */
function proxyRunner(workDir: string, candidateMetric: number, proxyValues: { reference: number; candidate: number }, ignored = false, checksExit = 0) {
  const commands: string[] = []
  const run: OwnedCommandRunner = async (command, options) => {
    const line = command.join(" ")
    commands.push(line)
    const answer = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: "", stdoutBytes: new TextEncoder().encode(stdout), timedOut: false })
    if (line.includes("check-ignore")) return answer("", ignored ? 0 : 1)
    if (line.startsWith("git")) return answer("")
    if (line.endsWith("measure")) return answer(`METRIC latency=${candidateMetric}`)
    if (line.endsWith("checks")) return answer("checked", checksExit)
    const value = options?.cwd === workDir ? proxyValues.candidate : proxyValues.reference
    return answer(`METRIC latency=${value}`)
  }
  return { run, commands }
}

/** A real worktree directory and a proxy file outside it. */
async function proxySetup() {
  const workDir = await realpath(temporary("experiment-work-"))
  const proxyFile = join(await realpath(temporary("experiment-proxy-")), "proxy.sh")
  await Bun.write(proxyFile, "echo METRIC latency=1")
  return { workDir, proxyFile, scratchDir: temporary("experiment-scratch-") }
}

test("failed checks leave no result label but still show the proxy score and its inversion", async () => {
  const { workDir, proxyFile, scratchDir } = await proxySetup()
  const { run } = proxyRunner(workDir, 14, { reference: 50, candidate: 40 }, false, 1)
  const tool = createRunExperimentTool({ replay: async () => measuredAt(workDir), operation: testExperimentOperation(), run, platform: "linux", scratchDir, prepareScratch: async () => {}, record: async () => {}, captureTree: async () => "tree" })

  const { content } = await tool.execute({ proxy_command: `bash ${proxyFile}`, proxy_files: [proxyFile] }, inDirectory(workDir))

  expect(content).toContain("Result: none, because the checks failed.")
  expect(content).not.toMatch(/gain|within noise|regression/)
  expect(content).toContain("40 on this candidate, 50 on the reference")
  expect(content).toContain("Proxy inversion")
})

test("a new proxy identity screens the reference tree in a temporary worktree, records it, and reports an inversion", async () => {
  const { workDir, proxyFile, scratchDir } = await proxySetup()
  const measured = measuredAt(workDir)
  const recorded: ExperimentProxyMeasuredFact[] = []
  const { run, commands } = proxyRunner(workDir, 14, { reference: 50, candidate: 40 })
  const operation = testExperimentOperation()
  const tool = createRunExperimentTool({ replay: async () => measured, operation, run, platform: "linux", scratchDir, prepareScratch: async () => {}, record: async (fact) => { recorded.push(fact) }, captureTree: async () => "tree" })

  const response = await tool.execute({ proxy_command: `bash ${proxyFile}`, proxy_files: [proxyFile] }, inDirectory(workDir))

  expect(response.outcome).toBe("ok")
  expect(commands.filter((line) => line.includes("worktree"))).toEqual([
    expect.stringContaining("worktree add --detach"),
    expect.stringContaining("worktree remove --force"),
  ])
  expect(recorded.map((fact) => fact.payload)).toEqual([{ segment: 1, commit: "abc1234", identity: expect.any(String), value: 50 }])
  const identity = recorded[0]!.payload.identity
  expect(operation.snapshot()).toMatchObject({ status: "pending", value: { proxy: { identity, value: 40 } } })
  expect(response.content).toContain("Result: regression")
  expect(response.content).toContain("Proxy inversion")

  // The same proxy reuses the recorded reference; a changed proxy file is a new identity that screens it again.
  const known = { ...measured, analysis: withProxyReference(measured.analysis, "abc1234", identity, 50) }
  const second = proxyRunner(workDir, 10, { reference: 50, candidate: 40 })
  await createRunExperimentTool({ replay: async () => known, operation: testExperimentOperation(), run: second.run, platform: "linux", scratchDir, prepareScratch: async () => {}, record: async (fact) => { recorded.push(fact) }, captureTree: async () => "tree" })
    .execute({ proxy_command: `bash ${proxyFile}`, proxy_files: [proxyFile] }, inDirectory(workDir))
  expect(second.commands.some((line) => line.includes("worktree add"))).toBe(false)

  await Bun.write(proxyFile, "echo METRIC latency=2")
  const third = proxyRunner(workDir, 10, { reference: 50, candidate: 40 })
  await createRunExperimentTool({ replay: async () => known, operation: testExperimentOperation(), run: third.run, platform: "linux", scratchDir, prepareScratch: async () => {}, record: async (fact) => { recorded.push(fact) }, captureTree: async () => "tree" })
    .execute({ proxy_command: `bash ${proxyFile}`, proxy_files: [proxyFile] }, inDirectory(workDir))
  expect(third.commands.some((line) => line.includes("worktree add"))).toBe(true)
  expect(recorded.map((fact) => fact.payload.identity)).toEqual([identity, expect.not.stringMatching(identity)])
})

test("warns about an earlier inversion by the identity of this call, not the identity in use before it", async () => {
  const { workDir, proxyFile, scratchDir } = await proxySetup()
  const identityRun = proxyRunner(workDir, 11, { reference: 50, candidate: 55 })
  const recorded: ExperimentProxyMeasuredFact[] = []
  const tool = (replayed: ExperimentSnapshot) => createRunExperimentTool({ replay: async () => replayed, operation: testExperimentOperation(), run: identityRun.run, platform: "linux", scratchDir, prepareScratch: async () => {}, record: async (fact) => { recorded.push(fact) }, captureTree: async () => "tree" })
  await tool(measuredAt(workDir)).execute({ proxy_command: `bash ${proxyFile}`, proxy_files: [proxyFile] }, inDirectory(workDir))
  const identity = recorded[0]!.payload.identity
  const base = withProxyReference(measuredAt(workDir).analysis, "abc1234", identity, 50)
  // The proxy inverted earlier, and a different proxy is in use now.
  const inverted = { ...measuredAt(workDir), analysis: { ...base, proxy: { ...base.proxy, current: "other", inverted: new Set([identity]), inversions: 1 } } }

  const response = await tool(inverted).execute({ proxy_command: `bash ${proxyFile}`, proxy_files: [proxyFile] }, inDirectory(workDir))

  expect(response.content).toContain("This proxy is suspect after an earlier inversion")
})

test("the proxy screens only the measured tree: a check that changes the candidate leaves no proxy value", async () => {
  const { workDir, proxyFile, scratchDir } = await proxySetup()
  const { run, commands } = proxyRunner(workDir, 9, { reference: 50, candidate: 40 })
  const trees = ["measured", "changed-by-checks"]
  const operation = testExperimentOperation()
  const tool = createRunExperimentTool({ replay: async () => measuredAt(workDir), operation, run, platform: "linux", scratchDir, prepareScratch: async () => {}, record: async () => {}, captureTree: async () => trees.shift() ?? "changed-by-checks" })

  const response = await tool.execute({ proxy_command: `bash ${proxyFile}`, proxy_files: [proxyFile] }, inDirectory(workDir))

  expect(response.outcome).toBe("ok")
  expect(response.content).toContain("did not run on it")
  expect(commands.filter((line) => line === `bash -lc bash ${proxyFile}`)).toHaveLength(1)
  expect(operation.snapshot()).toMatchObject({ status: "pending", value: { measuredTree: "measured", resultTree: "changed-by-checks" } })
  expect(operation.snapshot()).not.toMatchObject({ value: { proxy: expect.anything() } })
})

test("a stop during the reference screening runs no command in the worktree and records nothing more", async () => {
  const { workDir, proxyFile, scratchDir } = await proxySetup()
  // The stop's own fact is acknowledged; no experiment fact may follow it.
  const operation = stoppableExperimentOperation()
  const recorded: ExperimentProxyMeasuredFact[] = []
  const commands: string[] = []
  const run: OwnedCommandRunner = async (command, options) => {
    const line = command.join(" ")
    commands.push(line)
    if (line.includes(proxyFile) && options?.cwd !== workDir) await operation.stop(workDir, false)
    const stdout = line.includes(proxyFile) ? "METRIC latency=50" : ""
    return { exitCode: line.includes("check-ignore") ? 1 : 0, stdout, stderr: "", stdoutBytes: new TextEncoder().encode(stdout), timedOut: false }
  }
  const tool = createRunExperimentTool({ replay: async () => measuredAt(workDir), operation, run, platform: "linux", scratchDir, prepareScratch: async () => {}, record: async (fact) => { recorded.push(fact) }, captureTree: async () => "tree" })

  const response = await tool.execute({ proxy_command: `bash ${proxyFile}`, proxy_files: [proxyFile] }, inDirectory(workDir))

  expect(response).toEqual({ outcome: "error", content: "Experiment mode stopped before the measurement ran. Nothing was measured or recorded." })
  expect(recorded).toEqual([])
  expect(commands.some((line) => line.endsWith("measure"))).toBe(false)
})

test.each([
  { name: "an untouched worktree", after: "tree", status: "idle" },
  { name: "a worktree that the cut command changed", after: "changed", status: "interrupted" },
] as const)("an interrupt ends the running command, records nothing, and leaves $name $status", async ({ after, status }) => {
  const operation = testExperimentOperation()
  const interrupt = new AbortController()
  const trees = ["tree", after, after]
  let ended = false
  const tool = createRunExperimentTool({
    replay: async () => snapshot, operation, platform: "linux", scratchDir: "/scratch", prepareScratch: async () => {}, record: async () => {},
    // The owned command reports the ended container; it settles only through its signal.
    run: async (_command, options) => {
      const cut = Promise.withResolvers<void>()
      options?.signal?.addEventListener("abort", () => { cut.resolve() })
      if (options?.signal === undefined) cut.resolve()
      queueMicrotask(() => { interrupt.abort() })
      await cut.promise
      ended = options?.signal !== undefined
      return { exitCode: null, stdout: "", stderr: "", stdoutBytes: new Uint8Array(), timedOut: false }
    },
    captureTree: async () => trees.shift() ?? after,
  })

  const response = await tool.execute({}, { ...context, signal: interrupt.signal })

  expect(ended).toBe(true)
  expect(response).toEqual({ outcome: "error", content: "The measurement was interrupted. Nothing was recorded." })
  expect(operation.snapshot()).toEqual({ status })
})

test("refuses a proxy file inside the measured tree, through any spelling of its path, before anything runs", async () => {
  const { workDir, scratchDir } = await proxySetup()
  await Bun.write(join(workDir, "..proxy.sh"), "echo")
  await Bun.write(join(workDir, "ignored", "proxy.sh"), "echo")
  const alias = join(temporary("experiment-alias-"), "work")
  await symlink(workDir, alias)
  for (const [file, ignored] of [["..proxy.sh", false], [join(alias, "..proxy.sh"), false], ["ignored/proxy.sh", false]] as const) {
    const { run, commands } = proxyRunner(workDir, 10, { reference: 1, candidate: 1 }, ignored)
    const operation = testExperimentOperation()
    const tool = createRunExperimentTool({ replay: async () => measuredAt(workDir), operation, run, platform: "linux", scratchDir, prepareScratch: async () => {}, record: async () => {}, captureTree: async () => "tree" })

    const response = await tool.execute({ proxy_command: "./proxy.sh", proxy_files: [file] }, inDirectory(workDir))

    expect(response.outcome).toBe("error")
    expect(response.content).toContain("is inside the measured tree")
    expect(commands.some((line) => line.includes("measure"))).toBe(false)
    expect(operation.snapshot().status).toBe("idle")
  }
})

test("a proxy file that only an uncommitted ignore rule excludes is inside the measured tree", async () => {
  const { workDir, scratchDir } = await proxySetup()
  await Bun.write(join(workDir, "ignored", "proxy.sh"), "echo")
  const run: OwnedCommandRunner = async (command) => {
    const line = command.join(" ")
    const stdout = line.includes("status") ? " M .gitignore\n" : ""
    return { exitCode: 0, stdout, stderr: "", stdoutBytes: new TextEncoder().encode(stdout), timedOut: false }
  }
  const tool = createRunExperimentTool({ replay: async () => measuredAt(workDir), operation: testExperimentOperation(), run, platform: "linux", scratchDir, prepareScratch: async () => {}, record: async () => {}, captureTree: async () => "tree" })

  expect((await tool.execute({ proxy_command: "./proxy.sh", proxy_files: ["ignored/proxy.sh"] }, inDirectory(workDir))).content).toContain("is inside the measured tree")
})

test("refuses a proxy while the charter seals paths, as bash is omitted then", async () => {
  const { workDir, proxyFile, scratchDir } = await proxySetup()
  const { run, commands } = proxyRunner(workDir, 10, { reference: 1, candidate: 1 })
  const tool = createRunExperimentTool({ replay: async () => measuredAt(workDir, ["secret/**"]), operation: testExperimentOperation(), run, platform: "linux", scratchDir, prepareScratch: async () => {}, record: async () => {}, captureTree: async () => "tree" })

  const response = await tool.execute({ proxy_command: `bash ${proxyFile}`, proxy_files: [proxyFile] }, inDirectory(workDir))

  expect(response.content).toContain("A proxy cannot run while the charter seals paths")
  expect(commands.some((line) => line.includes("measure"))).toBe(false)
})
