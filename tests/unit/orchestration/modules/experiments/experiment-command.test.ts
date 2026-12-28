import { describe, expect, test } from "bun:test"

import type { CommandMethod, CommandPrompt } from "../../../../../src/orchestration/app-service/definitions/commands/command-host.js"
import type { CommandOutcome } from "../../../../../src/protocol/commands/command-catalog-protocol-types.js"
import { executeExperimentCommand, type ExperimentCommandDeps } from "../../../../../src/orchestration/modules/experiments/experiment-command.js"

const charter = `# Experiment charter

\`\`\`toml
name = "Speed"
metric_name = "latency"
metric_unit = "ms"
direction = "lower"
measure_command = "./.experiment/measure.sh"
checks_command = "./.experiment/checks.sh"
work_dir = "."
max_iterations = 5
protected_paths = ["src/protected.ts"]
sealed_paths = ["secrets/**"]
\`\`\`

## Objective
Fast.
## Metrics
Latency.
## Hard gates
Tests pass.
## Anti-gaming rules
No shortcuts.
## Files in scope
src/**
## Protected paths
Charter and scripts.
## Sealed paths
Secrets.
## Commands
Run scripts.
## Baseline
METRIC latency=10
## Search strategy
Measure one change.
`

/** A linked worktree that the chat moved into by itself. */
const LINKED = "/repo-linked"
const WORKTREE = { path: "/repo-experiment-make-it-fast", branch: "experiment-loop/make-it-fast", baseCommit: "c0ffee" }

function harness(overrides: Partial<ExperimentCommandDeps> = {}) {
  const activations: string[] = []
  const prompts: CommandPrompt[] = []
  const methods: CommandMethod[] = []
  const stops: Array<{ workDir: string | null; discard: boolean }> = []
  let interrupted = false
  const worktrees: string[] = []
  const deps: ExperimentCommandDeps = {
    projectRoot: "/repo",
    currentDirectory: "/repo",
    snapshot: async () => ({ mode: { active: false, workDir: null }, worktrees: [] }),
    readCharter: async () => charter,
    locateWorktree: async () => "/repo",
    validateWorktree: async () => LINKED,
    filesAreCommitted: async () => true,
    createWorktree: async (goal: string) => {
      worktrees.push(`create:${goal}`)
      return { worktree: WORKTREE, discard: async () => { worktrees.push(`remove:${WORKTREE.path}`) } }
    },
    recordWorktree: async (worktree) => { worktrees.push(`record:${worktree.path}`) },
    progress: async (message) => { worktrees.push(`progress:${message}`) },
    activate: async (workDir) => { activations.push(workDir) },
    stop: async (workDir, discard) => { stops.push({ workDir, discard }) },
    prompt: async (input: CommandPrompt) => { prompts.push(input); return true },
    startMethod: async (input: CommandMethod): Promise<CommandOutcome> => { methods.push(input); return { kind: "none" } },
    interrupt: () => { interrupted = true },
    interruption: async () => undefined,
    overrideAudit: (): ReturnType<ExperimentCommandDeps["overrideAudit"]> => undefined,
    ...overrides,
  }
  return { deps, activations, prompts, methods, stops, worktrees, interrupted: () => interrupted }
}

describe("experiment command", () => {
  test("design creates the experiment's worktree, starts the charter method there with the goal as its argument, and records the worktree, without activation", async () => {
    const h = harness()
    expect(await executeExperimentCommand("design make it fast", h.deps)).toEqual({ kind: "none" })
    expect(h.activations).toEqual([])
    expect(h.prompts).toEqual([])
    expect(h.methods).toEqual([{ skill: "experiment-charter", label: "/experiment design", args: "make it fast", context: expect.stringContaining(`call change_directory with path ${WORKTREE.path}, alone in its message`) }])
    expect(h.worktrees).toEqual(["progress:Creating the experiment worktree...", "create:make it fast", `record:${WORKTREE.path}`])
  })

  test("design removes the worktree it created when the method cannot start or throws, names a worktree that Git keeps, and refuses while a loop runs or work is interrupted", async () => {
    const unavailable = harness({ startMethod: async () => ({ kind: "warning", message: "cannot start" }) })
    expect(await executeExperimentCommand("design make it fast", unavailable.deps)).toEqual({ kind: "warning", message: "cannot start" })
    expect(unavailable.worktrees.slice(1)).toEqual(["create:make it fast", `record:${WORKTREE.path}`, `remove:${WORKTREE.path}`])

    const thrown = harness({ startMethod: async () => { throw new Error("runner gone") } })
    expect(await executeExperimentCommand("design make it fast", thrown.deps)).toEqual({ kind: "warning", message: "runner gone" })
    expect(thrown.worktrees.at(-1)).toBe(`remove:${WORKTREE.path}`)

    const kept = harness({
      startMethod: async () => ({ kind: "warning", message: "cannot start" }),
      createWorktree: async () => ({ worktree: WORKTREE, discard: async () => { throw new Error("git worktree remove failed: dirty") } }),
    })
    expect(await executeExperimentCommand("design make it fast", kept.deps)).toEqual({ kind: "warning", message: `cannot start The worktree ${WORKTREE.path} on branch ${WORKTREE.branch} remains, because Git could not remove it: git worktree remove failed: dirty` })

    const interrupted = harness({ interruption: async () => "Inspect the unresolved experiment operation." })
    expect(await executeExperimentCommand("design make it fast", interrupted.deps)).toEqual({ kind: "warning", message: "Inspect the unresolved experiment operation." })
    expect(interrupted.worktrees).toEqual([])

    const active = harness({ snapshot: async () => ({ mode: { active: true, workDir: "/repo" }, worktrees: [] }) })
    expect(await executeExperimentCommand("design make it fast", active.deps)).toEqual({ kind: "warning", message: "Experiment mode is active. Run /experiment off before you design another experiment." })
    expect(active.worktrees).toEqual([])
  })

  test("finalize starts the finalize method with no argument, and names the newest worktree at the chat's path and the project root when the experiment owns one", async () => {
    const other = { ...WORKTREE, path: "/repo-experiment-other" }
    const owned = harness({ currentDirectory: WORKTREE.path, snapshot: async () => ({ mode: { active: false, workDir: null }, worktrees: [{ ...WORKTREE, baseCommit: "earlier" }, WORKTREE, other] }) })
    await executeExperimentCommand("finalize", owned.deps)
    expect(owned.methods).toEqual([{ skill: "experiment-finalize", label: "/experiment finalize", context: `This experiment owns the worktree ${WORKTREE.path} on the local branch ${WORKTREE.branch}, created from commit ${WORKTREE.baseCommit}. The project root is /repo.` }])

    // A worktree the chat is not in is not the experiment it finalizes.
    const elsewhere = harness({ snapshot: async () => ({ mode: { active: false, workDir: null }, worktrees: [WORKTREE] }) })
    expect(await executeExperimentCommand("finalize", elsewhere.deps)).toEqual({ kind: "none" })
    expect(elsewhere.stops).toEqual([])
    expect(elsewhere.methods).toEqual([{ skill: "experiment-finalize", label: "/experiment finalize" }])

    const interrupted = harness({ interruption: async () => "Inspect the unresolved experiment operation." })
    expect(await executeExperimentCommand("finalize", interrupted.deps)).toEqual({ kind: "warning", message: "Inspect the unresolved experiment operation." })
    expect(interrupted.methods).toEqual([])
  })

  test("finalize ends an active loop through its owner before it starts the finalize method", async () => {
    const order: string[] = []
    const active = harness({
      snapshot: async () => ({ mode: { active: true, workDir: "/repo" }, worktrees: [] }),
      stop: async (workDir, discard) => { order.push(`stop:${workDir}:${discard}`) },
      interrupt: () => { order.push("interrupt") },
      startMethod: async (input) => { order.push(`start:${input.skill}`); return { kind: "none" } },
    })
    expect(await executeExperimentCommand("finalize", active.deps)).toEqual({ kind: "none" })
    expect(order).toEqual(["stop:/repo:false", "interrupt", "start:experiment-finalize"])
  })

  test("override answers the findings it overrode, and refuses when none stands", async () => {
    const none = harness()
    expect(await executeExperimentCommand("override", none.deps)).toEqual({ kind: "warning", message: "No finalize audit finding stands." })
    const standing = harness({ overrideAudit: () => ({ commit: "abc", findings: ["Review: special case"] }) })
    expect(await executeExperimentCommand("override", standing.deps)).toEqual({ kind: "message", message: "Overrode the audit findings on abc:\n- Review: special case" })
  })

  test("start in the project's checkout creates the experiment's worktree from the committed charter and leaves activation to init_experiment there", async () => {
    const h = harness({ validateWorktree: async () => { throw new Error("The experiment worktree must be clean.") } })
    expect(await executeExperimentCommand("start", h.deps)).toEqual({ kind: "none" })
    expect(h.worktrees).toEqual(["progress:Creating the experiment worktree...", "create:Speed", `record:${WORKTREE.path}`])
    expect(h.activations).toEqual([])
    expect(h.prompts).toEqual([{ text: expect.any(String), label: "/experiment start", context: expect.stringContaining(`call change_directory with path ${WORKTREE.path}, alone in its message`) }])
    expect(h.prompts[0]?.context).toContain("call init_experiment")
    expect(h.prompts[0]?.context).not.toContain("Experiment mode active")
    expect(h.prompts[0]?.context).toContain("Never push the experiment branch")

    const undelivered = harness({ prompt: async () => false })
    expect(await executeExperimentCommand("start", undelivered.deps)).toEqual({ kind: "warning", message: "The experiment could not start, because this session cannot take a turn." })
    expect(undelivered.worktrees.at(-1)).toBe(`remove:${WORKTREE.path}`)
  })

  test("start in the project's checkout creates nothing for a charter that a new worktree would not hold or could not run", async () => {
    const uncommitted = harness({ filesAreCommitted: async () => false })
    expect(await executeExperimentCommand("start", uncommitted.deps)).toEqual({ kind: "warning", message: "Commit .experiment/charter.md, .experiment/measure.sh, and .experiment/checks.sh before the experiment starts." })
    const absolute = harness({ readCharter: async () => charter.replace('work_dir = "."', 'work_dir = "/repo"') })
    expect(await executeExperimentCommand("start", absolute.deps)).toEqual({ kind: "warning", message: 'The experiment runs in its own worktree, so the charter\'s work_dir must be ".", not "/repo".' })
    expect([...uncommitted.worktrees, ...absolute.worktrees]).toEqual([])
  })

  test("start in a linked worktree validates the approved charter there and records mode before the prompt", async () => {
    const order: string[] = []
    const prompts: CommandPrompt[] = []
    const h = harness({
      currentDirectory: LINKED,
      validateWorktree: async () => { order.push("validate"); return LINKED },
      activate: async (workDir) => { order.push(`mode:${workDir}`) },
      prompt: async (input) => { order.push("prompt"); prompts.push(input); return true },
    })
    expect(await executeExperimentCommand("start", h.deps)).toEqual({ kind: "none" })
    expect(order).toEqual(["validate", `mode:${LINKED}`, "prompt"])
    expect(h.worktrees).toEqual([])
    expect(prompts).toEqual([{ text: expect.any(String), label: "/experiment start", context: expect.any(String) }])
    expect(prompts[0]?.context).toContain("init_experiment measures the unchanged code")
    expect(prompts[0]?.context).toContain("make your first change, call run_experiment")
    expect(prompts[0]?.context).not.toContain("run the baseline")
    expect(prompts[0]?.context).toContain("Never push the experiment branch")
  })

  test("start refuses a missing charter or an active experiment", async () => {
    const missing = harness({ readCharter: async () => null })
    expect(await executeExperimentCommand("start", missing.deps)).toEqual({ kind: "warning", message: "No committed .experiment/charter.md exists in this session's current directory." })

    const active = harness({ snapshot: async () => ({ mode: { active: true, workDir: "/repo" }, worktrees: [] }) })
    expect(await executeExperimentCommand("start", active.deps)).toEqual({ kind: "warning", message: "Experiment mode is already active." })
    expect(active.activations).toEqual([])
    expect(active.prompts).toEqual([])
  })

  test("interrupted work blocks start and only clear discard authorizes discarding it", async () => {
    const h = harness({
      interruption: async () => "Inspect the unresolved experiment operation.",
      snapshot: async () => ({ mode: { active: true, workDir: "/repo" }, worktrees: [] }),
    })
    expect(await executeExperimentCommand("start", h.deps)).toEqual({ kind: "warning", message: "Inspect the unresolved experiment operation." })
    expect(await executeExperimentCommand("off", h.deps)).toEqual({ kind: "none" })
    expect(h.interrupted()).toBe(true)
    const clear = await executeExperimentCommand("clear", h.deps)
    expect(clear.kind === "message" ? clear.message : "").toContain("/experiment clear discard")
    expect(await executeExperimentCommand("clear discard", h.deps)).toEqual({ kind: "none" })
    expect(h.stops).toEqual([
      { workDir: "/repo", discard: false },
      { workDir: null, discard: false },
      { workDir: null, discard: true },
    ])
  })

  test("help, unknown syntax, and dashboard are deterministic", async () => {
    const h = harness()
    expect(await executeExperimentCommand(undefined, h.deps)).toEqual({ kind: "message", message: "Start with /experiment design and your goal. /experiment start runs a stopped loop again." })
    const active = harness({ snapshot: async () => ({ mode: { active: true, workDir: LINKED }, worktrees: [] }) })
    expect(await executeExperimentCommand(" ", active.deps)).toEqual({ kind: "message", message: "Experiment mode is on. /experiment dashboard shows progress, /experiment finalize turns the kept changes into branches, /experiment off stops it." })
    expect(await executeExperimentCommand("wat", h.deps)).toEqual({ kind: "warning", message: "Usage: /experiment [design <goal>|start|off|clear [discard]|finalize|override|dashboard]" })
    expect(await executeExperimentCommand("dashboard", h.deps)).toEqual({ kind: "open", surface: "experiment-dashboard" })
  })
})
