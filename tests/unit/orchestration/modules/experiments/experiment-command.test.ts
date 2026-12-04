import { describe, expect, test } from "bun:test"

import type { CommandMethod, CommandPrompt } from "../../../../../src/orchestration/app-service/definitions/commands/command-host.js"
import type { CommandOutcome } from "../../../../../src/protocol/commands/command-catalog-protocol-types.js"
import { executeExperimentCommand, type ExperimentCommandDeps } from "../../../../../src/orchestration/modules/experiments/experiment-command.js"
import type { ExperimentFact } from "../../../../../src/orchestration/modules/experiments/state/facts.js"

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

const WORKTREE = { path: "/repo-experiment-make-it-fast", branch: "experiment-loop/make-it-fast", baseCommit: "c0ffee" }

function harness(overrides: Partial<ExperimentCommandDeps> = {}) {
  const facts: ExperimentFact[] = []
  const prompts: CommandPrompt[] = []
  const methods: CommandMethod[] = []
  const stops: boolean[] = []
  let interrupted = false
  const worktrees: string[] = []
  const deps: ExperimentCommandDeps = {
    projectRoot: "/repo",
    currentDirectory: "/repo",
    snapshot: async () => ({ mode: { active: false, workDir: null }, worktrees: [] }),
    readCharter: async () => charter,
    validateWorktree: async () => "/repo",
    trackedFilesAreClean: async () => true,
    createWorktree: async (goal: string) => {
      worktrees.push(`create:${goal}`)
      return { worktree: WORKTREE, discard: async () => { worktrees.push(`remove:${WORKTREE.path}`) } }
    },
    recordWorktree: async (worktree) => { worktrees.push(`record:${worktree.path}`) },
    progress: async (message) => { worktrees.push(`progress:${message}`) },
    activate: async (workDir: string) => { facts.push({ type: "experiment.mode.changed", version: 1, actor: "flywheel", payload: { active: true, workDir } }) },
    stop: async (workDir: string | null, discard: boolean) => {
      stops.push(discard)
      facts.push({ type: "experiment.mode.changed", version: 1, actor: "flywheel", payload: { active: false, workDir } })
    },
    prompt: async (input: CommandPrompt) => { prompts.push(input); return true },
    startMethod: async (input: CommandMethod): Promise<CommandOutcome> => { methods.push(input); return { kind: "none" } },
    interrupt: () => { interrupted = true },
    interruption: async () => undefined,
    overrideAudit: (): ReturnType<ExperimentCommandDeps["overrideAudit"]> => undefined,
    ...overrides,
  }
  return { deps, facts, prompts, methods, stops, worktrees, interrupted: () => interrupted }
}

describe("experiment command", () => {
  test("design creates the experiment's worktree, starts the charter method there with the goal as its argument, and records the worktree, without activation", async () => {
    const h = harness()
    expect(await executeExperimentCommand("design make it fast", h.deps)).toEqual({ kind: "none" })
    expect(h.facts).toEqual([])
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

  test("finalize starts the finalize method with no argument, and names the experiment's worktree and the project root when it owns one", async () => {
    const h = harness()
    expect(await executeExperimentCommand("finalize", h.deps)).toEqual({ kind: "none" })
    expect(h.methods).toEqual([{ skill: "experiment-finalize", label: "/experiment finalize" }])
    expect(h.stops).toEqual([])

    const other = { ...WORKTREE, path: "/repo-experiment-other" }
    const owned = harness({ currentDirectory: WORKTREE.path, snapshot: async () => ({ mode: { active: false, workDir: null }, worktrees: [WORKTREE, other] }) })
    await executeExperimentCommand("finalize", owned.deps)
    expect(owned.methods).toEqual([{ skill: "experiment-finalize", label: "/experiment finalize", context: `This experiment owns the worktree ${WORKTREE.path} on the local branch ${WORKTREE.branch}, created from commit ${WORKTREE.baseCommit}. The project root is /repo.` }])

    // A worktree the chat is not in is not the experiment it finalizes.
    const elsewhere = harness({ snapshot: async () => ({ mode: { active: false, workDir: null }, worktrees: [WORKTREE] }) })
    await executeExperimentCommand("finalize", elsewhere.deps)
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

  test("start validates the approved charter and records mode before the prompt", async () => {
    const order: string[] = []
    const prompts: CommandPrompt[] = []
    const h = harness({
      activate: async () => { order.push("mode") },
      prompt: async (input) => { order.push("prompt"); prompts.push(input); return true },
    })
    expect(await executeExperimentCommand("start", h.deps)).toEqual({ kind: "none" })
    expect(order).toEqual(["mode", "prompt"])
    expect(prompts).toEqual([{ text: expect.any(String), label: "/experiment start", context: expect.any(String) }])
    expect(prompts[0]?.context).toContain("init_experiment measures the unchanged code")
    expect(prompts[0]?.context).toContain("make your first change, call run_experiment")
    expect(prompts[0]?.context).not.toContain("run the baseline")
  })

  test("start refuses invalid state and off and clear preserve distinct workDir semantics", async () => {
    const missing = harness({ readCharter: async () => null })
    expect(await executeExperimentCommand("start", missing.deps)).toEqual({ kind: "warning", message: "No committed .experiment/charter.md exists in this chat's current directory." })

    const active = harness({ snapshot: async () => ({ mode: { active: true, workDir: "/repo" }, worktrees: [] }) })
    expect(await executeExperimentCommand("start", active.deps)).toEqual({ kind: "warning", message: "Experiment mode is already active." })
    expect(await executeExperimentCommand("off", active.deps)).toEqual({ kind: "none" })
    expect(await executeExperimentCommand("clear", active.deps)).toEqual({ kind: "none" })
    expect(active.facts.map((fact) => fact.payload)).toEqual([{ active: false, workDir: "/repo" }, { active: false, workDir: null }])
    expect(active.stops).toEqual([false, false])
    expect(active.interrupted()).toBe(true)
  })

  test("interrupted work blocks new activation, and plain clear names clear discard", async () => {
    const h = harness({ interruption: async () => "Inspect the unresolved experiment operation." })
    expect(await executeExperimentCommand("start", h.deps)).toEqual({ kind: "warning", message: "Inspect the unresolved experiment operation." })
    expect(await executeExperimentCommand("off", h.deps)).toEqual({ kind: "none" })
    const clear = await executeExperimentCommand("clear", h.deps)
    expect(clear.kind === "message" ? clear.message : "").toContain("/experiment clear discard")
    expect(await executeExperimentCommand("clear discard", h.deps)).toEqual({ kind: "none" })
    expect(h.stops).toEqual([false, false, true])
  })

  test("help, unknown syntax, and dashboard are deterministic", async () => {
    const h = harness()
    const help = await executeExperimentCommand(undefined, h.deps)
    expect(help.kind).toBe("message")
    expect(help.kind === "message" ? help.message : "").toContain("Usage: /experiment")
    expect(help.kind === "message" ? help.message : "").toContain("override overrides the findings that stand on the newest finalize audit")
    expect(await executeExperimentCommand("wat", h.deps)).toEqual({ kind: "warning", message: "Usage: /experiment [design <goal>|start|off|clear [discard]|finalize|override|dashboard]" })
    expect(await executeExperimentCommand("dashboard", h.deps)).toEqual({ kind: "open", surface: "experiment-dashboard" })
  })
})
