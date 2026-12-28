import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { subcommandDispatch } from "../../../src/cli/subcommands.js"
import { createPersistentProcessManager } from "../../../src/infra/supervision/persistent/persistent-process-manager.js"
import { refusingLauncher } from "../../helpers/launcher-fake.js"
import { runWorkflowVerify } from "../../../src/orchestration/modules/workflows/cli/verify.js"
import { fileTemporaryDirectory, temporaryDirectories, testDirectories } from "../../helpers/directories.js"
import { Database } from "bun:sqlite"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { resolveEventStoreDbFile } from "../../../src/infra/platform/files/paths.js"
import { NEWEST_READABLE_STATE_EPOCH } from "../../../src/orchestration/workspace-state/workspace-state-generation.js"
import { manifestPath } from "../../../src/orchestration/modules/learning/skills/skill-operation-manifest.js"
import { ownedSkillStoreDirs } from "../../../src/workflows/skills/skills.js"
import { SqliteVmDriver } from "../workflows/vm/_sqlite-vm-driver.js"
import { DRY_FILES, DRY_LOOP, dryAnswer, dryRound, dryWorkflow, FINDINGS_FILES, findingsAnswer, findingsWorkflow, MAP_GROUP, PLAN, SURVEY_GROUP, TAIL, attemptOf, completePlan, items, mapSkills, mapWorkflow, runPrepared, stage, surveyAnswer, surveyWorkflow } from "../workflows/vm/_map-fixtures.js"
import { startNext, wideControl } from "../workflows/vm/_tree-fixtures.js"
import { verifyRecoveredWorkflow } from "../../../src/workflows/vm/compile/verify.js"
import { buildWorkflowControlCommittedFact } from "../../../src/workflows/control-facts/family.js"
import { projectStateDir } from "../../../src/infra/platform/files/project-state-directory.js"

const filesRoot = fileTemporaryDirectory("flywheel-workflow-verify-files-")
const temporary = temporaryDirectories()

/** Writes `content` at `relative` in the project and answers its path. */
function draft(relative: string, content: string): string {
  const file = path.join(filesRoot, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
  return file
}

/** Runs `flywheel workflow verify <file>` and answers its exit code, its
 *  standard output, and each line it wrote to standard error. */
async function verifyFile(file: string, projectRoot = filesRoot): Promise<{ readonly code: number; readonly out: string; readonly errors: readonly string[] }> {
  const out: string[] = []
  const errors: string[] = []
  const log = spyOn(console, "log").mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(" ")) })
  const error = spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(" ")) })
  const previousExitCode = process.exitCode ?? 0
  try {
    const dispatch = await subcommandDispatch("workflow") ?? expect.unreachable("workflow command not registered")
    const noLaunch = (): Promise<never> => Promise.reject(new Error("verification cannot start a process"))
    await dispatch(["verify", file], testDirectories(projectRoot), {
      scope: refusingLauncher, guardian: { openGeneration: noLaunch, pid: noLaunch }, startGuardian: noLaunch,
    }, { persistentProcessManager: createPersistentProcessManager({ launch: noLaunch }), allowPersistentProcesses: false })
    return { code: Number(process.exitCode), out: out.join("\n"), errors }
  } finally {
    process.exitCode = previousExitCode
    log.mockRestore()
    error.mockRestore()
  }
}

const USAGE = "Usage: flywheel workflow verify <workflow.yaml|workflow.json> | flywheel workflow verify --workflow <workflow-id>"

describe("workflow verification report rendering", () => {
  it("prints findings, witnesses and uncertainties for a draft using a bundled skill, model and effort inside or outside former definition roots", async () => {
    const keyed = "id: keyed\nname: Keyed\nphases:\n  - phase: work\n    name: Work\n    brief: Do the work.\n    dependencies: [code-review]\n    model: mid\n    effort: low\n"
    const verified = await verifyFile(draft("drafts/keyed.workflow.yml", keyed))

    expect(verified.code).toBe(0)
    expect(verified.out).toBe([
      "Result: partially_proved",
      "",
      "Findings:",
      "- terminal_reachable [completed]: The production machine reaches completed.",
      "  Event witness: INITIALIZE -> START -> COMMIT_SUCCEEDED -> ATTEMPT_STARTED -> COMMIT_SUCCEEDED -> ATTEMPT_SUCCEEDED -> COMMIT_SUCCEEDED",
      "- terminal_reachable [failed]: The production machine reaches failed.",
      "  Event witness: INITIALIZE -> START -> COMMIT_SUCCEEDED -> ATTEMPT_STARTED -> COMMIT_SUCCEEDED -> ATTEMPT_FAILED -> COMMIT_SUCCEEDED",
      "",
      "Uncertainties:",
      "- runtime_handoff_values: Synthetic handoffs cover empty and positive values, not every runtime value.",
    ].join("\n"))
    expect(await verifyFile(draft(".flywheel/workflows/keyed.yaml", keyed))).toEqual(verified)
  })

  it("prints an invalid instantiated file with its no-path reason and exits 1", async () => {
    const verified = await verifyFile(draft("scratch/plan.json", "{}"))

    expect(verified.code).toBe(1)
    expect(verified.out).toStartWith("Result: invalid\n\nFindings:\n- schema_invalid [control]: Concrete workflow control failed strict decode")
    expect(verified.out).toEndWith("  No path: Strict control decoding failed before machine initialization.\n\nUncertainties: none")
  })

  it("prints a structural finding with no target at the initial state and exits 1", async () => {
    const control = wideControl(2)
    const overrun = { ...control, guardrails: { ...control.guardrails, maxAttempts: 1 } }
    const verified = await verifyFile(draft("scratch/overrun.json", JSON.stringify(overrun)))

    expect(verified.code).toBe(1)
    expect(verified.out).toStartWith("Result: invalid\n\nFindings:\n")
    expect(verified.out).toContain("\n- attempt_limit_overrun: The workflow queues 5 attempts, more than its attempt limit of 1.\n  Event witness: (initial state)\n")
  })
})

describe("workflow verification input resolution", () => {
  it("checks a draft without creating project state or requiring a readable store", async () => {
    const projectRoot = temporary("flywheel-workflow-verify-")
    const file = path.join(projectRoot, "draft.yaml")
    fs.writeFileSync(file, "id: keyed\nname: Keyed\nphases:\n  - phase: work\n    name: Work\n    brief: Do the work.\n")
    const verified = await verifyFile(file, projectRoot)
    expect(verified.code).toBe(0)
    expect(fs.readdirSync(projectRoot)).toEqual(["draft.yaml"])

    const dbFile = resolveEventStoreDbFile(projectStateDir(projectRoot))
    fs.mkdirSync(path.dirname(dbFile))
    const db = new Database(dbFile, { create: true })
    try {
      db.exec(`PRAGMA user_version = ${NEWEST_READABLE_STATE_EPOCH + 1}`)
    } finally {
      db.close()
    }
    expect(await verifyFile(file, projectRoot)).toEqual(verified)
  })

  it("refuses a definition with an unknown skill with one definition error", async () => {
    const file = draft("drafts/unknown.yaml", "id: unknown\nname: Unknown\nphases:\n  - phase: work\n    name: Work\n    brief: Do the work.\n    dependencies: [no.such-skill]\n")
    const verified = await verifyFile(file)

    expect(verified.code).toBe(2)
    expect(verified.errors).toEqual([
      `Workflow definition errors:\n${file} (unknown): Phase "work", phases.0: requires skill "no.such-skill", which is not installed`,
      USAGE,
    ])
  })

  it.each([
    ["missing", 'runs brief "missing", which this file does not hold; write the brief inline'],
  ])("refuses runs %s with an inline-brief alternative", async (runs, message) => {
    const verified = await verifyFile(draft("drafts/refused.yaml", `id: refused\nname: Refused\nphases:\n  - phase: work\n    runs: ${runs}\n`))

    expect(verified.code).toBe(2)
    expect(verified.errors[0]).toContain('Phase "work", phases.0.runs')
    expect(verified.errors[0]).toContain(message)
  })

  it("judges a draft outside every definition root as a path launch does, so the skill's canonical example verifies", async () => {
    const example = path.join(import.meta.dir, "../../../src/orchestration/modules/workflows/definitions/skills/workflow-authoring/examples/review-changes.workflow.yaml")
    const verified = await verifyFile(example)

    expect(verified.code).toBe(0)
    expect(verified.out).toStartWith("Result: partially_proved\n")
    expect(verified.out).toContain("- runtime_map_width [review-changes:node:1]: The verifier samples a launch input of 2 items")
    // Exploring the example's state space is about 0.4 s of CPU work on an
    // idle machine, and a contended 4-CPU runner stretches it past the
    // 5 s default, so the budget covers the work instead of the machine.
  }, 30_000)

  it("reports every schema and semantic error without assigning a former definition layer", async () => {
    const fixture = fs.readFileSync(path.join(import.meta.dir, "../../fixtures/workflow-project/workflows/repair.yaml"), "utf8")
    const unknownField = fixture.replace("id: repair", "id: repair-bad")
      .replace("while: verify.defects", "while: verify.nonexistent")
    const outside = draft("drafts/repair-bad.yaml", unknownField)

    expect((await verifyFile(outside)).errors[0]).toBe([
      "Workflow definition errors:",
      `${outside} (repair-bad): Repeat 3, phases.2.repeat.while: while "verify.nonexistent" names undeclared output field "nonexistent" of "verify"`,
    ].join("\n"))

    const inside = draft(".flywheel/workflows/repair-bad.yaml", unknownField)
    expect((await verifyFile(inside)).errors[0]).toStartWith(`Workflow definition errors:\n${inside} (repair-bad): Repeat 3`)

    const twoSchemaErrors = unknownField.replace("id: repair-bad", "id: 7").replace(/    brief: [^\n]+/, "    runs: [broken]")
    const schemaErrors = (await verifyFile(draft("drafts/repair-bad.yaml", twoSchemaErrors))).errors[0]
    // Each schema issue names its key path, so the author fixes the key it names.
    expect(schemaErrors).toContain(`${outside}: id: `)
    expect(schemaErrors).toContain(`${outside}: Phase "investigate", phases.0.runs: `)

    const contracts = await verifyFile(draft("drafts/contracts.yaml", "id: check\nname: Check\ninput: {unexpected: true}\nphases:\n  - phase: work\n    brief: Work.\n    output: {summary: Write plainly, toolScoping: null}\n"))
    expect(contracts.code).toBe(2)
    expect(contracts.errors[0]).toContain("input.unexpected:")
    expect(contracts.errors[0]).toContain('Phase "work", phases.0.output.toolScoping:')

    const inherited = await verifyFile(draft("drafts/shared.yaml", `id: sample
name: Sample
phases:
  - phase: work
    brief: Shared.
    agents: [{agent: one, output: {toolScoping: true}}, {agent: two, brief: Second.}]
`))
    expect(inherited.code).toBe(2)
    expect(inherited.errors[0]).toContain('Agent "one", phases.0.agents.0.output.toolScoping:')

    const work = { phase: "work", brief: "Work." }
    const first = { agent: "one", brief: "First." }
    const output = { toolScoping: true }
    for (const [phases, location] of [
      [[work, { ...work, output: { unexpected: true } }], 'Phase "work", phases.1.output.unexpected:'],
      [[{ phase: "work", agents: [first, { agent: "one", brief: "Second.", output }] }], 'Agent "one", phases.0.agents.1.output.toolScoping:'],
      [[{ ...work, agents: [first, { agent: "one", output }] }], 'Agent "one", phases.0.agents.1.output.toolScoping:'],
    ] as const) {
      const duplicate = await verifyFile(draft("drafts/duplicate.yaml", JSON.stringify({ id: "sample", name: "Sample", phases })))
      expect(duplicate.code).toBe(2)
      expect(duplicate.errors[0]).toContain("already takes")
      expect(duplicate.errors[0]).toContain(location)
    }
  })

  it("names a missing file plainly", async () => {
    const missing = path.join(filesRoot, "wf/missing.yaml")
    const verified = await verifyFile(missing)

    expect(verified.code).toBe(2)
    expect(verified.errors[0]).toStartWith(`File not found: ${missing}: `)
  })
})

describe("workflow verification CLI errors", () => {
  const originalError = console.error
  let errorLines: string[] = []

  beforeEach(() => {
    errorLines = []
    console.error = (...args: unknown[]) => errorLines.push(args.map(String).join(" "))
  })

  afterEach(() => {
    console.error = originalError
  })

  it("uses exit code 2 for a named workflow and asks for a file path", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-workflow-verify-"))
    try {
      expect(await runWorkflowVerify(["not-a-workflow"], testDirectories(projectRoot))).toBe(2)
      expect(errorLines.join("\n")).toContain("Named workflow verification is no longer supported: not-a-workflow. Pass a workflow file path")
      expect(errorLines.join("\n")).toContain("Usage: flywheel workflow verify <workflow.yaml|workflow.json>")
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true })
    }
  })
})

/** Verification is read-only inspection: it admits no optional capability and
 *  performs no managed-learning mutation, whatever the selection says. */
describe("workflow verification and optional capabilities", () => {
  it("reconciles no global skill store while Learning is off", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-workflow-verify-"))
    const accountHome = fs.mkdtempSync(path.join(os.tmpdir(), "flywheel-workflow-verify-account-"))
    fs.cpSync(path.join(import.meta.dir, "../../fixtures/workflow-project"), path.join(projectRoot, ".flywheel"), { recursive: true })
    const userDataRoot = path.join(accountHome, ".flywheel")
    fs.mkdirSync(userDataRoot, { recursive: true })
    fs.writeFileSync(path.join(userDataRoot, "flywheel.toml"), 'disabled_modules = ["learning", "workflows"]\n')
    // Reconciliation quarantines this undecodable operation record, so its
    // survival is the observable of a command that reconciled nothing.
    const staleRecord = manifestPath(ownedSkillStoreDirs({ stateDir: projectStateDir(projectRoot), userDataRoot }).user, "a".repeat(64))
    fs.mkdirSync(path.dirname(staleRecord), { recursive: true })
    fs.writeFileSync(staleRecord, "{}\n")
    const originalLog = console.log
    console.log = () => {}

    try {
      const directories = { ...testDirectories(projectRoot), accountHome, userDataRoot }

      expect(await runWorkflowVerify([path.join(projectRoot, ".flywheel/workflows/repair.yaml")], directories)).toBe(0)
      expect(fs.existsSync(staleRecord)).toBe(true)
    } finally {
      console.log = originalLog
      fs.rmSync(projectRoot, { recursive: true, force: true })
      fs.rmSync(accountHome, { recursive: true, force: true })
    }
  })
})

describe("workflow verification of a stored session", () => {
  const originalLog = console.log
  const originalError = console.error
  let out: string[] = []

  beforeEach(() => {
    out = []
    console.log = (...args: unknown[]) => out.push(args.map(String).join(" "))
    console.error = (...args: unknown[]) => out.push(args.map(String).join(" "))
  })

  afterEach(() => {
    console.log = originalLog
    console.error = originalError
  })

  it("replays a map run read-only and prints its findings, its tree, and its context exclusions", async () => {
    const vm = new SqliteVmDriver({ workflow: mapWorkflow, skills: mapSkills })
    try {
      await completePlan(vm, items("a", "b"))
      while (vm.committed.status !== "failed" && vm.committed.status !== "completed") {
        const prepared = await vm.drive({ type: "START" })
        if (prepared.command.kind !== "prepare_attempt") break
        const { attemptId } = prepared.command.attempt
        if (attemptId !== attemptOf(stage(2, 1))) {
          await runPrepared(vm, prepared, { summary: "done" })
          continue
        }
        await vm.drive({ type: "ATTEMPT_STARTED", attemptId, conversationId: `conversation-${attemptId}` })
        await vm.failHandoff()
      }
      const rows = vm.store.read({}).length
      const files = fs.readdirSync(path.join(vm.root, ".flywheel")).toSorted()

      expect(await runWorkflowVerify(["--workflow", vm.sessionId], testDirectories(vm.root))).toBe(0)
      const report = out.join("\n")
      expect(report).toContain(`Workflow: ${vm.sessionId}\nWorkflow: mapped\nControl: replays, status failed`)
      expect(report).toContain("Result: ")
      expect(report).toContain([
        "Tree:",
        `  Plan [phase ${PLAN}:phase]: completed`,
        `    Plan [agent ${PLAN}]: completed`,
        `  Implement [phase ${MAP_GROUP}:phase:1]: completed`,
        `    Implement · Item a [agent ${stage(1, 1)}]: completed`,
        `    Implement · Item b [agent ${stage(2, 1)}]: failed. summary is required`,
        `  Review [phase ${MAP_GROUP}:phase:2]: completed`,
        "    Join collect@1: settled, 2 items: 1 completed, 1 failed, 0 not finished",
        `    Review · Item a [agent ${stage(1, 2)}]: completed`,
        `    Review · Item b [agent ${stage(2, 2)}]: skipped. A required dependency cannot complete`,
        `  Tail [phase ${TAIL}:phase]: completed`,
        `    Tail [agent ${TAIL}]: completed`,
      ].join("\n"))
      expect(report).toContain(`Context exclusions:\n- entry ${attemptOf(stage(1, 1))}: item_evidence`)
      expect(report).toContain(`- entry ${attemptOf(stage(1, 2))}: folded_into_join`)
      // It wrote nothing: no fact, no log, no new file.
      expect(vm.store.read({}).length).toBe(rows)
      expect(fs.readdirSync(path.join(vm.root, ".flywheel")).toSorted()).toEqual(files)
    } finally {
      vm.close()
    }
  })

  it("prints the coverage of a coverage join with each tier's counts and the keys it did not reach", async () => {
    const targets = [
      { id: "a", priority: "required", report: "surveyed" },
      { id: "b", priority: "required", report: "fail" },
      { id: "c", priority: "supporting", report: "inaccessible" },
    ] as const
    const answer = surveyAnswer(targets, ["x"])
    const vm = new SqliteVmDriver({ workflow: surveyWorkflow, skills: mapSkills })
    try {
      await vm.initialize()
      while (vm.committed.status !== "failed" && vm.committed.status !== "completed") {
        const prepared = await vm.drive({ type: "START" })
        if (prepared.command.kind !== "prepare_attempt") break
        const { attemptId } = prepared.command.attempt
        const outcome = answer(attemptId)
        if ("handoff" in outcome) {
          await runPrepared(vm, prepared, { ...outcome.handoff })
          continue
        }
        await vm.drive({ type: "ATTEMPT_STARTED", attemptId, conversationId: `conversation-${attemptId}` })
        await vm.failHandoff()
      }
      expect(await runWorkflowVerify(["--workflow", vm.sessionId], testDirectories(vm.root))).toBe(0)
      expect(out.join("\n")).toContain([
        `  Verify [phase ${SURVEY_GROUP}:phase:2]: completed`,
        "    Join coverage@2: settled, 3 items: 2 completed, 1 failed, 0 not finished",
        "    Coverage: partial, required 1 of 2, 1 unsurveyed",
        "      Required: 1 of 2 surveyed; unsurveyed: b",
        "      Supporting: 0 of 1 surveyed; unsurveyed: c",
        "      Inaccessible: c",
        "      Excluded: x",
        "      Failed: b",
        "      Unverified: none",
      ].join("\n"))
    } finally {
      vm.close()
    }
  })

  it("prints what each selecting join kept and dropped, with each reason, from the recorded output", async () => {
    const vm = new SqliteVmDriver({ workflow: findingsWorkflow, skills: mapSkills, input: { files: FINDINGS_FILES } })
    try {
      await vm.initialize()
      while (vm.committed.status !== "failed" && vm.committed.status !== "completed") {
        const prepared = await vm.drive({ type: "START" })
        if (prepared.command.kind !== "prepare_attempt") break
        const { attemptId } = prepared.command.attempt
        const outcome = findingsAnswer(attemptId)
        if ("handoff" in outcome) {
          await runPrepared(vm, prepared, { ...outcome.handoff })
          continue
        }
        await vm.drive({ type: "ATTEMPT_STARTED", attemptId, conversationId: `conversation-${attemptId}` })
        await vm.failHandoff()
      }
      expect(vm.committed.status).toBe("failed")
      expect(await runWorkflowVerify(["--workflow", vm.sessionId], testDirectories(vm.root))).toBe(0)
      const report = out.join("\n")
      expect(report).toContain([
        "    Join dedupe@2: settled, 3 items: 2 completed, 1 failed, 0 not finished",
        "    Selection: kept 2, dropped 1",
        "      Kept:",
        "        F1 from a.ts",
        "        F2 from a.ts",
        "      Dropped:",
        "        F1 from b.ts: duplicate of a.ts",
        "      Failed: c.ts",
      ].join("\n"))
      expect(report).toContain([
        "    Join quorum@1: settled, 2 items: 2 completed, 0 failed, 0 not finished",
        "    Selection: passed 1 of 2",
        "      Passed:",
        "        core: 1 valid, at least 1; 0 refuted, at most 0",
        "      Rejected:",
        "        ui: 0 valid, fewer than 1; 1 refuted, more than 0",
        "      Failed: none",
      ].join("\n"))
    } finally {
      vm.close()
    }
  })

  it("prints a loop over a map with each round, and labels each round's join with where the loop went", async () => {
    const vm = new SqliteVmDriver({ workflow: dryWorkflow(3), skills: mapSkills, input: { files: DRY_FILES } })
    try {
      await vm.initialize()
      while (vm.committed.status !== "completed") {
        const prepared = await vm.drive({ type: "START" })
        if (prepared.command.kind !== "prepare_attempt") break
        await runPrepared(vm, prepared, { ...dryAnswer(prepared.command.attempt.attemptId).handoff })
      }
      expect(vm.committed.status).toBe("completed")
      expect(await runWorkflowVerify(["--workflow", vm.sessionId], testDirectories(vm.root))).toBe(0)
      const report = out.join("\n")
      expect(report).toContain(`  Hunt [repeat ${DRY_LOOP}]: completed`)
      expect(report).toContain("Loop: round 3 of at most 3, dry")
      expect(report).toContain([
        `    Hunt [phase ${dryRound(2)}:phase:1]: completed`,
        "      Join dedupe@2 of round 2 → round 3: settled, 2 items: 2 completed, 0 failed, 0 not finished",
        "      Selection: kept 1, dropped 2",
      ].join("\n"))
      expect(report).toContain([
        `    Hunt [phase ${dryRound(3)}:phase:1]: completed`,
        "      Join dedupe@2 of round 3 → dry: settled, 2 items: 2 completed, 0 failed, 0 not finished",
        "      Selection: kept 0, dropped 2",
        "        Kept: none",
        "        Dropped:",
        "          F1 from a.ts: seen in round 1",
        "          F3 from b.ts: seen in round 2",
      ].join("\n"))
    } finally {
      vm.close()
    }
    // Driving and replaying three rounds of a map is CPU work that a
    // contended 4-CPU runner stretches past the 5 s default.
  }, 30_000)

  it("explores a wide list's replayed state through its sampled items instead of every order of outcomes", () => {
    // Every order of outcomes of 12 unfinished branches is more than the
    // exploration bound holds, so a person would wait minutes for a report
    // that proves nothing more.
    const control = startNext(wideControl(12))
    const report = verifyRecoveredWorkflow(control)
    const list = control.graph.nodes.find(({ kind }) => kind === "list")!

    expect(report.findings.map(({ name }) => name)).not.toContain("exploration_limit")
    expect(report.findings).toEqual(expect.arrayContaining([expect.objectContaining({ name: "terminal_reachable", target: "completed" })]))
    expect(report.uncertainties).toContainEqual({
      name: "sampled_branch_outcomes",
      target: list.id,
      detail: "The verifier explores every outcome of the last unfinished item of this list, success or failure of the item before it, and only success for the other items; every item runs the same phases.",
    })
  })

  it("prints a flat run's execution tree, and reports a session with no workflow facts as unsound", async () => {
    const vm = new SqliteVmDriver()
    try {
      await vm.initialize()
      expect(await runWorkflowVerify(["--workflow", vm.sessionId], testDirectories(vm.root))).toBe(0)
      expect(out.join("\n")).toContain("Tree:\n  Work [phase sqlite-acceptance:node:1:phase]: pending\n    Work [agent sqlite-acceptance:node:1]: pending, current\n  Review [phase sqlite-acceptance:node:2:phase]: pending")
      vm.store.append({ aggregateId: vm.aggregateId, sessionId: vm.sessionId, timestamp: Date.now(), ...buildWorkflowControlCommittedFact("wrong-proposal", { type: "START" }) })
      out = []
      expect(await runWorkflowVerify(["--workflow", vm.sessionId], testDirectories(vm.root))).toBe(1)
      expect(out.join("\n")).toContain("Control: cannot be replayed")
      expect(out.join("\n")).toContain("Tree:\n  Work [phase sqlite-acceptance:node:1:phase]: pending\n    Work [agent sqlite-acceptance:node:1]: pending")
      out = []
      expect(await runWorkflowVerify(["--workflow", "no-such-workflow"], testDirectories(vm.root))).toBe(1)
      expect(out.join("\n")).toBe("Workflow: no-such-workflow\nNo facts are stored for this workflow.")
      out = []
      expect(await runWorkflowVerify(["--workflow"], testDirectories(vm.root))).toBe(2)
      expect(out.join("\n")).toContain("Usage: flywheel workflow verify <workflow.yaml|workflow.json> | flywheel workflow verify --workflow <workflow-id>")
    } finally {
      vm.close()
    }
  })
})
