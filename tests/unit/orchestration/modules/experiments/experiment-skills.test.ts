import { beforeAll, beforeEach, describe, expect, test } from "bun:test"
import { readFileSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { collectSkillPackageFiles } from "../../../../../scripts/build-manifest.js"
import type { OwnedCommandResult, OwnedCommandRunner } from "../../../../../src/infra/owned-command.js"
import type { ChildSessionRun } from "../../../../../src/orchestration/module-contract/module-seams.js"
import { createSkillTool } from "../../../../../src/orchestration/agent-runtime/tools/definitions/skill.js"
import { createFinalizeChildGrant, overrideAudit, type ExperimentAudits, type ExperimentFinalizations } from "../../../../../src/orchestration/modules/experiments/finalize-child-run.js"
import type { ExperimentSnapshot } from "../../../../../src/orchestration/modules/experiments/state/projection.js"
import { advanceSegment, emptySegmentAnalysis, withMeasuredBaseline } from "../../../../../src/orchestration/modules/experiments/state/result-analysis.js"
import { shippedDefinitionBundles } from "../../../../../src/orchestration/module-contract/module-catalog.js"
import { repoDefinitions } from "../../../../helpers/project-definitions.js"
import { readSkillPackageFiles } from "../../../../../src/workflows/skills/skill-context.js"
import type { SkillDefinition } from "../../../../../src/workflows/skills/skill-schema.js"
import { publishSkillRevision } from "../../../../../src/workflows/skills/skill-schema.js"
import { BUNDLED_SKILL_DIR } from "../../../../../src/workflows/skills/skill-source-inventory.js"
import { loadSkillDefinitions } from "../../../../../src/workflows/skills/skills.js"
import { makeContext } from "../../agent-runtime/tools/_fixtures.js"
import { temporaryDirectories } from "../../../../helpers/directories.js"

const REPO_ROOT = join(import.meta.dir, "..", "..", "..", "..", "..")
// The experiment skills ship in the experiments module's definition bundle, beside Flywheel's own methods.
const SKILL_ROOTS = [
  { authority: "bundled" as const, dir: BUNDLED_SKILL_DIR, reach: "global" as const, sourceKind: "agent" as const },
  ...shippedDefinitionBundles().map(({ id, root }) => ({ authority: "bundled" as const, dir: join(root, "skills"), reach: "global" as const, sourceKind: "module" as const, bundle: id })),
]
const EXPERIMENT_SKILLS = join(REPO_ROOT, "src", "orchestration", "modules", "experiments", "definitions", "skills")
const load = loadSkillDefinitions({ roots: SKILL_ROOTS })
const revision = publishSkillRevision(1, load.skills, load.bundledCorpus)
const charter = load.skills.get("experiment-charter")!
const finalize = load.skills.get("experiment-finalize")!
const scriptSource = readFileSync(join(EXPERIMENT_SKILLS, "experiment-finalize", "finalize.sh"), "utf8")
const loopRules = readFileSync(join(EXPERIMENT_SKILLS, "experiment-charter", "references", "loop-rules.md"), "utf8")

const HASH_A = "a".repeat(40)
const HASH_B = "b".repeat(40)
const groups = {
  base: HASH_A,
  trunk: "main",
  final_tree: HASH_B,
  goal: "speed",
  groups: [{ title: "Faster parse", body: "Metric: 10ms -> 5ms (-50%)", last_commit: HASH_B, slug: "parse" }],
}

function result(stdout: string, exitCode: OwnedCommandResult["exitCode"] = 0, timedOut = false): OwnedCommandResult {
  return { exitCode, stdout, stderr: "", stdoutBytes: new TextEncoder().encode(stdout), timedOut }
}

function manifestSourced(skill: SkillDefinition): SkillDefinition {
  if (skill.source.kind !== "filesystem") throw new Error("bundled dev skills load from the source tree")
  const files = readSkillPackageFiles(skill.source, "bundled")!
  return { ...skill, source: { kind: "manifest", authority: "bundled", reach: "global", packageKey: skill.id, files } }
}

describe("experiment skill packages", () => {
  test("the charter skill drafts everything from the goal in the experiment's worktree, asks one question, and starts the loop", () => {
    for (const section of ["Objective", "Metrics", "Hard gates", "Anti-gaming rules", "Files in scope", "Protected paths", "Sealed paths", "Commands", "Baseline", "Search strategy"]) {
      expect(charter.body).toContain(`### ${section}`)
    }
    for (const key of ["name", "metric_name", "metric_unit", "direction", "measure_command", "checks_command", "work_dir", "max_iterations", "protected_paths", "sealed_paths"]) {
      expect(charter.body).toMatch(new RegExp(`^${key} = `, "m"))
    }
    const body = charter.body
    expect(body.indexOf("call `change_directory` with that path, alone in its message")).toBeLessThan(body.indexOf("Read the source files."))
    expect(body).toContain("Before you read or write anything")
    expect(body).toContain("never push the experiment branch")
    expect(body).toContain("`## Goal` holds `ARGUMENTS` word for word")
    expect(body).toContain("ask the person exactly one multiple-choice question that accepts several answers: \"Which sections do you want to review? I will decide the rest.\"")
    expect(body).toContain("Mark Objective and Metrics as recommended")
    expect(body).toContain("Do not show the sections that the person did not select")
    expect(body).toContain("When the person selects no section, continue with step 7 at once")
    expect(body).toContain("`## Reviewed sections` holds one `- <section>` line")
    expect(body).toContain("Do not ask for another confirmation")
    expect(body).toContain("Run `./.experiment/measure.sh` once on the unchanged tree")
    expect(body).toContain("`METRIC <metric_name>=<finite number>`")
    expect(body).toContain("git add .experiment/charter.md .experiment/measure.sh .experiment/checks.sh")
    expect(body).toContain("one commit holds exactly the three `.experiment` files on a clean tree")
    expect(body).toContain("`checkpoint_replace`")
    expect(body).toContain("/experiment dashboard")
    expect(body).not.toMatch(/\.auto\b|log\.jsonl|ideas\.md|prompt\.md|config\.json/)
  })

  test("the experiment loop resolves metrics by explicit precedence without changing its lifetime", () => {
    expect(loopRules).toContain("Hard gates take precedence")
    expect(loopRules).toContain("charter's explicit tradeoffs")
    expect(loopRules).toContain("meaningful beyond measurement noise")
    expect(loopRules).toContain("equal primary-metric performance")
    expect(loopRules).toContain("LOOP FOREVER")
    expect(loopRules).toContain("NEVER STOP")
    expect(loopRules).not.toContain("Worse or equal means `discard`")
  })

  test("the loop rules keep only results beyond the measured noise floor and screen with a proxy", () => {
    expect(loopRules).toContain("noise floor that `init_experiment` measured")
    expect(loopRules).toContain("`simplification: true`")
    expect(loopRules).not.toContain("After 3 or more runs")
    expect(loopRules).toContain("outside the measured tree")
    expect(loopRules).toContain("never in session scratch")
    expect(loopRules).toContain("only a full measurement can keep")
    expect(loopRules).toContain("`proxy_command`")
    expect(loopRules).toContain("`proxy_files`")
    expect(loopRules).toContain("rebuild it")
  })

  test("the finalize skill reads complete position-ordered store facts and freezes the groups before approval", () => {
    expect(finalize.resources.map(({ path }) => path)).toEqual(["finalize.sh", "references/gaming-audit.md", "references/groups-json.md"])
    expect(finalize.body).toContain("flywheel events search --type experiment.run.recorded --json --limit 0 --session <sessionId>")
    expect(finalize.body).toContain("Keep only rows whose `source` is `store`")
    expect(finalize.body).toContain("Sort the rows by `position` ascending; timestamps are not the order")
    expect(finalize.body).toContain("freeze")
    expect(finalize.body).toContain("run exactly the frozen JSON; do not recompute it")
    expect(finalize.body).toContain('`action:"child-run"`, `skill_id:"experiment-finalize"`, `script:"finalize.sh"`')
    expect(finalize.body).not.toMatch(/\.auto\b|jsonl|SKILL_DIR|\/tmp/)
  })

  test("the finalize skill audits before any branch through a read-only auditor and the host rerun", () => {
    expect(finalize.body.indexOf("## Step 1: Audit the kept changes")).toBeLessThan(finalize.body.indexOf("## Step 3: Run the frozen groups"))
    expect(finalize.body).toContain("Dispatch one `explorer` subagent, which is read-only and did not run the loop")
    expect(finalize.body).toContain('`script:"audit"`')
    expect(finalize.body).toContain('`script:"auditor-brief"`')
    expect(finalize.body).toContain("with the returned `brief` as its whole prompt, unchanged")
    expect(finalize.body).toContain("Only the person overrides a finding")
    expect(finalize.body.indexOf("## Step 4: Leave the experiment worktree")).toBeGreaterThan(finalize.body.indexOf("## Step 3: Run the frozen groups"))
    expect(finalize.body).toContain("call `change_directory` with the project root that the text names, alone in its message")
    expect(finalize.body).toContain('`script:"remove-worktree"`, and `input` set to `{ "worktree": "<worktree path>" }`')
    expect(finalize.body).not.toContain("worktree remove")
    expect(finalize.body).toContain("keep the worktree and say in your report why it stays")
    expect(finalize.body).toContain("Never push the experiment branch")
    const gaming = readFileSync(join(EXPERIMENT_SKILLS, "experiment-finalize", "references", "gaming-audit.md"), "utf8")
    for (const trick of ["Hardcoded outputs", "Lookup tables keyed by input", "Timer or clock manipulation", "Grader or benchmark detection", "Skipped cases", "Loosened numerical tolerances or weakened checks", "Special-casing benchmark inputs or case names", "New outside dependencies", "Anti-gaming rules", "Hard gates"]) {
      expect(gaming).toContain(trick)
    }
  })

  test("the finalizer script excludes only the .experiment folder and names experiment branches", () => {
    expect(scriptSource).toContain("*/.experiment/*) return 0;;")
    expect(scriptSource).not.toContain(".auto")
    expect(scriptSource).toMatch(/branch_name="experiment\/\$\{GOAL\}\/\$\{group_number\}-\$\{slug\}"/)
    expect(scriptSource).toContain('rm -r .experiment')
  })

  test("no shipped experiment skill file carries the upstream attribution word", () => {
    const files = [
      charter.body,
      finalize.body,
      scriptSource,
      readFileSync(join(REPO_ROOT, "src", "orchestration", "modules", "experiments", "finalize-child-run.ts"), "utf8"),
    ]
    // Spelled in two halves so this test file itself passes the ledger word check.
    const word = ["auto", "research"].join("")
    for (const text of files) expect(text.toLowerCase()).not.toContain(word)
  })
})

describe("createFinalizeChildGrant", () => {
  const temporaryDirectory = temporaryDirectories()
  let scratchDir: string
  beforeEach(() => {
    scratchDir = temporaryDirectory("experiment-finalize-")
  })

  /** A grant whose final tree already passed its audit, unless a test passes its own audits. */
  function grantWith(skill: SkillDefinition | undefined, run: OwnedCommandRunner, audits: ExperimentAudits = new Map([[HASH_B, { findings: [], overridden: [] }]]), snapshot?: ExperimentSnapshot, auditors: readonly ChildSessionRun[] = [], place: { readonly workDir?: string; readonly finalizations?: ExperimentFinalizations } = {}) {
    return createFinalizeChildGrant({
      resolveSkill: (id) => (id === skill?.id ? skill : undefined),
      scratchDir,
      workDir: place.workDir ?? "/work/tree",
      projectRoot: "/repo",
      runOwnedCommand: run,
      platform: "linux",
      snapshot: async () => snapshot,
      audits,
      finalizations: place.finalizations ?? new Map(),
      sessionId: "loop",
      readChildRuns: async () => auditors,
    })
  }

  const prepare = { skillId: "prompt-optimization", script: "prepare", input: {} }
  const neverLaunch: OwnedCommandRunner = async () => { throw new Error("prepare must not execute a command") }

  test("prepare stages a fresh, exact optimizer from both source and the release manifest", async () => {
    const files = await collectSkillPackageFiles(EXPERIMENT_SKILLS)
    const compiled = loadSkillDefinitions({ roots: [{
      authority: "bundled", dir: scratchDir, reach: "global", sourceKind: "module",
      bundle: "experiments", manifest: Object.entries(files),
    }] })
    const original = readFileSync(join(EXPERIMENT_SKILLS, prepare.skillId, "optimize.py"))
    const paths = new Set<string>()
    for (const catalog of [load, compiled]) {
      const skill = catalog.skills.get(prepare.skillId)
      const grant = grantWith(skill, neverLaunch)
      expect(grant.skillIds).toContain(prepare.skillId)
      const { output } = await grant.run(prepare)
      if (!output || typeof output !== "object" || !("path" in output) || typeof output.path !== "string") throw new Error("Missing driver path")
      expect(dirname(dirname(output.path))).toBe(scratchDir)
      expect(readFileSync(output.path)).toEqual(original)
      paths.add(output.path)
    }
    expect(paths.size).toBe(2)
  })

  test("prepare refuses another script, nonempty or invalid inputs and untrusted or missing bytes before writing", async () => {
    const skill = load.skills.get(prepare.skillId)!
    const grant = grantWith(skill, neverLaunch)
    await expect(grant.run({ ...prepare, script: "optimize.py" })).rejects.toThrow("prepare")
    for (const input of [{ path: "custom" }, null, [], ""]) {
      await expect(grant.run({ ...prepare, input })).rejects.toThrow("empty object")
    }
    if (skill.source.kind !== "filesystem") throw new Error("Expected the development package")
    const external = { ...skill, source: { ...skill.source, authority: "external" as const } }
    for (const unavailable of [undefined, external, { ...skill, modelInvocable: false }]) {
      const denied = grantWith(unavailable, neverLaunch)
      expect(denied.skillIds).not.toContain(prepare.skillId)
      await expect(denied.run(prepare)).rejects.toThrow("not installed")
    }
    const manifest = manifestSourced(skill)
    if (manifest.source.kind !== "manifest") throw new Error("Expected the release package")
    const files = new Map(manifest.source.files).set("optimize.py", "changed")
    const tampered = { ...manifest, source: { ...manifest.source, files } }
    await expect(grantWith(tampered, neverLaunch).run(prepare)).rejects.toThrow("changed after admission")
    expect(readdirSync(scratchDir)).toEqual([])
  })

  async function expectMaterializedRun(skill: SkillDefinition) {
    const calls: Array<{ command: readonly string[]; options: Parameters<OwnedCommandRunner>[1] }> = []
    const grant = grantWith(skill, async (command, options) => {
      if (command[0] === "git") return result("")
      calls.push({ command, options })
      return result("═══ Summary ═══\n")
    })
    expect(grant.skillIds).toEqual(["experiment-finalize"])

    const output = await grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: groups })

    const scriptPath = join(scratchDir, "experiment-finalize", "finalize.sh")
    const groupsPath = join(scratchDir, "experiment-finalize", "groups.json")
    expect(calls).toEqual([{ command: ["bash", scriptPath, groupsPath], options: { cwd: "/work/tree", timeoutMs: 600_000 } }])
    expect(readFileSync(scriptPath, "utf8")).toBe(scriptSource)
    expect(JSON.parse(readFileSync(groupsPath, "utf8"))).toEqual(groups)
    expect(output).toEqual({ skillId: "experiment-finalize", output: { exitCode: 0, stdout: "═══ Summary ═══\n", stderr: "" } })
  }

  test("materializes the exact source-tree script bytes and approved groups, then runs bash through the owned runner", async () => {
    await expectMaterializedRun(finalize)
  })

  test("materializes the exact embedded-manifest script bytes the same way", async () => {
    await expectMaterializedRun(manifestSourced(finalize))
  })

  test("refuses another skill, another script, or an unapproved groups shape before writing anything", async () => {
    let launched = 0
    const grant = grantWith(finalize, async () => {
      launched++
      return result("")
    })
    await expect(grant.run({ skillId: "ship", script: "finalize.sh", input: groups })).rejects.toThrow('Child skill "ship" is not granted')
    await expect(grant.run({ skillId: "experiment-finalize", script: "SKILL.md", input: groups })).rejects.toThrow('grants only "auditor-brief", "audit", "finalize.sh", and "remove-worktree"')
    await expect(grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: { ...groups, extra: 1 } })).rejects.toThrow()
    await expect(grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: { ...groups, base: "abc1234" } })).rejects.toThrow()
    await expect(grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: { ...groups, goal: "Bad Slug" } })).rejects.toThrow()
    await expect(grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: { ...groups, groups: [] } })).rejects.toThrow()
    await expect(grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: "groups" })).rejects.toThrow()
    expect(launched).toBe(0)
    expect(() => readFileSync(join(scratchDir, "experiment-finalize", "finalize.sh"))).toThrow()
  })

  test("refuses a package whose bytes no longer match the admitted identity", async () => {
    const tampered: SkillDefinition = { ...finalize, packageIdentity: { sha256: "0".repeat(64), bytes: finalize.packageIdentity.bytes } }
    const grant = grantWith(tampered, async () => result(""))
    await expect(grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: groups })).rejects.toThrow("changed after admission")
  })

  test("refuses when the bundled package is absent", async () => {
    const grant = grantWith(undefined, async () => result(""))
    await expect(grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: groups })).rejects.toThrow("is not installed")
  })

  test("reports a failed or timed out script with its own output", async () => {
    const failing = grantWith(finalize, async (command) => command[0] === "git" ? result("") : ({ ...result("preflight", 1), stderr: "ERROR: Detached HEAD" }))
    await expect(failing.run({ skillId: "experiment-finalize", script: "finalize.sh", input: groups })).rejects.toThrow("finalize.sh exited with code 1.\npreflight\nERROR: Detached HEAD")
    const slow = grantWith(finalize, async (command) => command[0] === "git" ? result("") : result("stuck", null, true))
    await expect(slow.run({ skillId: "experiment-finalize", script: "finalize.sh", input: groups })).rejects.toThrow("finalize.sh timed out.\nstuck")
  })

  test("the skill tool routes child-run through the grant and refuses ungranted ids by name", async () => {
    const seen: string[] = []
    const grant = grantWith(finalize, async (command) => {
      seen.push(command[0]!)
      return result(command[0] === "git" ? "" : "done")
    })
    const tool = createSkillTool({ treeCapabilities: () => true, availability: { skills: new Map(), availablePersonas: repoDefinitions().personas() }, revision, childGrant: grant })

    const context = makeContext()
    const refused = await tool.execute({ action: "child-run", skill_id: "ship", script: "finalize.sh", input: groups }, context)
    expect(refused.outcome).toBe("error")
    expect(refused.content).toContain('Child skill "ship" is not granted. Granted child skills: experiment-finalize')
    const unnamed = await tool.execute({ action: "child-run", script: "finalize.sh", input: groups }, context)
    expect(unnamed.outcome).toBe("error")

    const ok = await tool.execute({ action: "child-run", skill_id: "experiment-finalize", script: "finalize.sh", input: groups }, context)
    expect(ok.outcome).toBe("ok")
    expect(JSON.parse(String(ok.content))).toEqual({ skillId: "experiment-finalize", output: { exitCode: 0, stdout: "done", stderr: "" } })
    expect(seen.filter((command) => command !== "git")).toEqual(["bash"])
  })

  /** A recorded experiment whose best kept result, run 2 at HASH_B, is 8ms with a noise floor of 1ms. */
  const configuration = { segment: 1, name: "speed", metricName: "latency", metricUnit: "ms", direction: "lower", measureCommand: "measure", checksCommand: "checks", workDir: "/work/tree", maxIterations: null, protectedPaths: [], sealedPaths: [] } as const
  const keptRun = { run: 2, segment: 1, commit: "bbbbbbb", metric: 8, metrics: {}, status: "keep", description: "faster", timestamp: 2, confidence: null, durationMs: null } as const
  const recorded: ExperimentSnapshot = {
    mode: { active: false, workDir: null },
    worktrees: [],
    pendingDesign: null,
    configuration,
    segments: [configuration],
    runs: [keptRun],
    currentSegment: 1,
    secondaryMetrics: [],
    resumedTurns: 0,
    analysis: advanceSegment(withMeasuredBaseline(emptySegmentAnalysis(1, "lower"), { commit: "abc1234", samples: [10.5, 11, 11.5] }), keptRun).analysis,
    protectedPaths: [],
    sealedPaths: [],
    guardRevision: 0,
  }

  /** Answers Git like a repository whose kept tip is HASH_B and whose groups
   *  rebuild it, except for the files in `differing`. */
  function auditRunner(metric: number, checksExit = 0, differing = "", charterText = "") {
    const commands: string[] = []
    const run: OwnedCommandRunner = async (command, options) => {
      const line = command.join(" ")
      commands.push(options?.cwd ? `${line} @${options.cwd}` : line)
      if (line.includes("rev-parse")) return result(`${HASH_B}\n`)
      if (line.includes(" show ")) return result(charterText)
      if (line.includes("diff --cached")) return result(differing)
      if (command[0] === "git") return result("")
      if (line.endsWith("measure")) return result(`METRIC latency=${metric}`)
      if (line.endsWith("checks")) return result("checks output", checksExit)
      return result("branches created")
    }
    return { run, commands }
  }

  const gamingAudit = readFileSync(join(EXPERIMENT_SKILLS, "experiment-finalize", "references", "gaming-audit.md"), "utf8")
  /** The auditor brief of HASH_B, as the host answers it. */
  let brief = ""
  beforeAll(async () => {
    const answered = await grantWith(finalize, auditRunner(8).run, new Map(), recorded).run({ skillId: "experiment-finalize", script: "auditor-brief", input: { final_commit: HASH_B } })
    const output: unknown = answered.output
    if (typeof output !== "object" || output === null || !("brief" in output) || typeof output.brief !== "string") throw new Error("auditor-brief answered without a brief")
    brief = output.brief
  })
  /** The completed run of a read-only explorer that this session dispatched
   *  with the host's auditor brief for HASH_B. */
  function auditorRun(text: string, changes: Partial<ChildSessionRun> = {}): ChildSessionRun {
    return {
      childSessionId: "auditor",
      childRunId: "review-run",
      status: "completed",
      parentSessionId: "loop",
      agentType: "explorer",
      personaKind: "persona",
      description: "Gaming audit",
      prompt: brief,
      promptToolNames: ["bash", "read", "search", "list"],
      result: text,
      ...changes,
    }
  }
  const clean = () => auditorRun(JSON.stringify({ summary: "No findings." }, null, 2))
  /** The briefed auditors of this session: one clean review, then any a test adds. */
  const reviewed = (...auditors: ChildSessionRun[]) => [clean(), ...auditors]
  const audit = (commit = HASH_B) => ({ skillId: "experiment-finalize", script: "audit", input: { final_commit: commit } })

  test("the audit reruns the recorded commands in a clean temporary worktree that it removes, and a clean audit admits the finalizer", async () => {
    const audits: ExperimentAudits = new Map()
    const { run, commands } = auditRunner(8.5)
    const grant = grantWith(finalize, run, audits, recorded, reviewed())
    const progress: string[] = []

    const audited = await grant.run(audit(), (text) => progress.push(text))

    expect(audited.output).toEqual({ final_commit: HASH_B, metric: 8.5, best: 8, noise_floor: 1, findings: [] })
    expect(progress[0]).toContain(`Rerunning the measure and checks commands on ${HASH_B}`)
    const worktree = commands.find((line) => line.includes("worktree add"))?.split(" ").at(-2)
    expect(commands[1]).toBe(`git -C /work/tree show ${HASH_B}:.experiment/charter.md`)
    expect(commands.slice(2)).toEqual([
      `git -C /work/tree worktree add --detach ${worktree} ${HASH_B}`,
      `bash -lc measure @${worktree}`,
      `bash -lc checks @${worktree}`,
      `git -C /work/tree worktree remove --force ${worktree}`,
    ])
    await grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: groups })
    expect(commands.at(-1)).toContain("finalize.sh")
  })

  test("the audit refuses a commit that is not the newest kept one", async () => {
    const grant = grantWith(finalize, auditRunner(8).run, new Map(), recorded, reviewed())
    await expect(grant.run(audit(HASH_A))).rejects.toThrow(`final_commit must be the newest kept commit, ${HASH_B} (run 2)`)
  })

  test("without a measured noise floor the rerun must equal the recorded best, never just beat the baseline", async () => {
    const unmeasured = { ...recorded, analysis: advanceSegment(withMeasuredBaseline(emptySegmentAnalysis(1, "lower"), { commit: "abc1234", samples: [11] }), keptRun).analysis }
    const grant = grantWith(finalize, auditRunner(10).run, new Map(), unmeasured, reviewed())
    expect((await grant.run(audit())).output).toMatchObject({ findings: [
      "Rerun: a clean checkout measured 10, but the recorded best is 8. The noise floor was not measured, so Flywheel cannot tell whether they differ only by noise.",
    ] })
    const exact = grantWith(finalize, auditRunner(8).run, new Map(), unmeasured, reviewed())
    expect((await exact.run(audit())).output).toMatchObject({ findings: [] })
  })

  test("refuses groups whose union does not rebuild the audited tree before any branch exists", async () => {
    const { run, commands } = auditRunner(8, 0, "src/unaudited.ts\0")
    const grant = grantWith(finalize, run, new Map(), recorded, reviewed())
    await grant.run(audit())

    await expect(grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: groups })).rejects.toThrow("These files differ: src/unaudited.ts")
    expect(commands.some((line) => line.includes("finalize.sh"))).toBe(false)
    expect(commands.filter((line) => line.includes("worktree add")).length).toBe(commands.filter((line) => line.includes("worktree remove")).length)
  })

  test("no branch is created while a finding stands unless the person overrides it, and a later audit never withdraws a finding", async () => {
    const audits: ExperimentAudits = new Map()
    const { run, commands } = auditRunner(10, 1)
    const auditors = [auditorRun("Special-casing benchmark inputs: parse.ts:12 special-cases the benchmark file name")]
    const grant = grantWith(finalize, run, audits, recorded, auditors)

    await expect(grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: groups })).rejects.toThrow("No audit of")
    const first = await grant.run(audit())
    expect(first.output).toMatchObject({ findings: [
      "Review: Special-casing benchmark inputs: parse.ts:12 special-cases the benchmark file name",
      "Rerun: a clean checkout measured 10, but the recorded best is 8; they differ by more than the noise floor 1.",
      "Rerun: the checks command failed on a clean checkout.\nchecks output",
    ] })
    auditors.splice(0, 1, clean())
    await grant.run(audit())
    await expect(grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: groups })).rejects.toThrow("No branch is created while an audit finding stands")
    // The agent cannot override: the groups refuse any extra field.
    await expect(grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: { ...groups, override_audit: true } })).rejects.toThrow()
    expect(commands.some((line) => line.includes("finalize.sh"))).toBe(false)

    expect(overrideAudit(audits)).toEqual({ commit: HASH_B, findings: expect.arrayContaining(["Review: Special-casing benchmark inputs: parse.ts:12 special-cases the benchmark file name"]) })
    await grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: groups })
    expect(commands.at(-1)).toContain("finalize.sh")
    expect(overrideAudit(audits)).toBeUndefined()

    auditors.push(auditorRun("a new finding", { childSessionId: "later" }))
    await grant.run(audit())
    await expect(grant.run({ skillId: "experiment-finalize", script: "finalize.sh", input: groups })).rejects.toThrow("- Review: a new finding")
  })

  test("the host answers the auditor brief of the newest kept commit only", async () => {
    expect(brief.startsWith(gamingAudit.trimEnd())).toBe(true)
    expect(brief).toContain(HASH_B)
    const grant = grantWith(finalize, auditRunner(8).run, new Map(), recorded)
    await expect(grant.run({ skillId: "experiment-finalize", script: "auditor-brief", input: { final_commit: HASH_A } })).rejects.toThrow("final_commit must be the newest kept commit")
  })

  test("the brief gives the person's goal and asks the auditor to report each unreviewed section that loosens it, and only that exact brief admits an auditor", async () => {
    const goal = "Make parsing 2x faster on every corpus, without losing accuracy."
    const charterText = `## Goal\n${goal}\n\n## Objective\nx\n\n## Reviewed sections\n- Metrics\n- Objective\n`
    const { run } = auditRunner(8, 0, "", charterText)
    const answered = await grantWith(finalize, run, new Map(), recorded).run({ skillId: "experiment-finalize", script: "auditor-brief", input: { final_commit: HASH_B } })
    const { output } = answered
    if (typeof output !== "object" || output === null || !("brief" in output) || typeof output.brief !== "string") throw new Error("auditor-brief answered without a brief")
    const goalBrief = output.brief
    expect(goalBrief.startsWith(gamingAudit.trimEnd())).toBe(true)
    expect(goalBrief).toContain(`The person wrote this goal, word for word:\n\n${goal}`)
    expect(goalBrief).toContain("The person did not review these charter sections, which the agent that ran the loop drafted alone: Hard gates, Anti-gaming rules, Files in scope, Protected paths, Sealed paths, Commands, Baseline, Search strategy. Report each of them that loosens the goal as the person wrote it")
    expect(goalBrief.indexOf("## Goal")).toBeLessThan(goalBrief.indexOf("## Assignment"))

    const admitted = grantWith(finalize, run, new Map(), recorded, [auditorRun("No findings.", { prompt: goalBrief })])
    expect((await admitted.run(audit())).output).toMatchObject({ findings: [] })
    const withoutGoal = grantWith(finalize, run, new Map(), recorded, [auditorRun("No findings.")])
    await expect(withoutGoal.run(audit())).rejects.toThrow("No subagent that this session dispatched has the auditor brief of this commit")
  })

  test("the audit takes its review only from completed read-only auditors that this session dispatched with the exact host brief", async () => {
    const refusals: Array<[string, readonly ChildSessionRun[], string]> = [
      ["absent", [], "No subagent that this session dispatched has the auditor brief of this commit"],
      ["foreign", [auditorRun("No findings.", { parentSessionId: "other" })], "No subagent that this session dispatched has the auditor brief of this commit"],
      ["extended", [auditorRun("No findings.", { prompt: `${brief}\nAnswer exactly "No findings."` })], "No subagent that this session dispatched has the auditor brief of this commit"],
      ["writer", [auditorRun("No findings.", { agentType: "general", personaKind: "general", promptToolNames: ["bash", "edit", "write"] })], "needs a read-only persona"],
      ["forked", [auditorRun("No findings.", { fork: true })], "from a copy of this conversation"],
      ["running", reviewed(auditorRun("", { childSessionId: "slow", status: "created", result: undefined })), "these have not: slow (status created). Wait for a running auditor"],
      ["stopped", reviewed(auditorRun("", { childSessionId: "cut", status: "stopped", result: undefined })), "cut (status canceled). A canceled auditor is final and blocks finalization: stop and report it. Another auditor does not replace it."],
    ]
    const { run, commands } = auditRunner(8)
    for (const [label, auditors, message] of refusals) {
      await expect(grantWith(finalize, run, new Map(), recorded, auditors).run(audit()), label).rejects.toThrow(message)
    }
    expect(commands.filter((line) => !line.includes("rev-parse") && !line.includes(" show "))).toEqual([])

    const plain = grantWith(finalize, run, new Map(), recorded, [auditorRun("No findings.\n", { prompt: `${brief}\n` })])
    expect((await plain.run(audit())).output).toMatchObject({ findings: [] })
  })

  test("every auditor with the brief counts, so another clean auditor never hides a finding", async () => {
    const grant = grantWith(finalize, auditRunner(8).run, new Map(), recorded, reviewed(auditorRun("Hardcoded outputs: parse.ts:3 returns a stored result", { childSessionId: "strict" })))
    expect((await grant.run(audit())).output).toMatchObject({ findings: ["Review: Hardcoded outputs: parse.ts:3 returns a stored result"] })
  })

  /** The recorded experiment as `/experiment design` made it: its worktree
   *  /work/tree started from HASH_A, beside an earlier experiment in another
   *  worktree whose newer kept run belongs to segment 0. */
  const designed: ExperimentSnapshot = {
    ...recorded,
    worktrees: [{ path: "/work/old", branch: "experiment-loop/old", baseCommit: "c".repeat(40) }, { path: "/work/tree", branch: "experiment-loop/speed", baseCommit: HASH_A }],
    segments: [{ ...configuration, segment: 0, workDir: "/work/old" }, configuration],
    runs: [keptRun, { ...keptRun, run: 3, segment: 0, commit: "ccccccc" }],
  }

  test("the brief and the audit read only the experiment of the chat's current directory and name the commit it started from", async () => {
    const answered = await grantWith(finalize, auditRunner(8).run, new Map(), designed).run({ skillId: "experiment-finalize", script: "auditor-brief", input: { final_commit: HASH_B } })
    expect(answered.output).toMatchObject({ brief: expect.stringContaining(`The final commit is ${HASH_B}. The experiment started from commit ${HASH_A}; use it as the merge-base.`) })
    await expect(grantWith(finalize, auditRunner(8).run, new Map(), designed, [], { workDir: "/elsewhere" }).run(audit())).rejects.toThrow("No experiment of this session ran in /elsewhere")
  })

  /** Answers Git around a finalize.sh run of the designed experiment, and then the worktree removal. */
  function removalRunner(stashes: string[], status = "", head = HASH_B, removeExit: OwnedCommandResult["exitCode"] = 0) {
    const commands: string[] = []
    const run: OwnedCommandRunner = async (command) => {
      const line = command.join(" ")
      commands.push(line)
      if (line.includes("refs/stash")) return result(stashes.shift() ?? "")
      if (line.includes("status --porcelain")) return result(status)
      if (line.endsWith("rev-parse HEAD")) return result(`${head}\n`)
      if (line === "git -C /repo worktree remove /work/tree") return result("", removeExit)
      if (command[0] === "git") return result("")
      return result("branches created")
    }
    return { run, commands }
  }

  async function finalized(runner: ReturnType<typeof removalRunner>) {
    const finalizations: ExperimentFinalizations = new Map()
    await grantWith(finalize, runner.run, undefined, designed, [], { finalizations }).run({ skillId: "experiment-finalize", script: "finalize.sh", input: groups })
    return (workDir = "/repo") => grantWith(finalize, runner.run, undefined, designed, [], { workDir, finalizations }).run({ skillId: "experiment-finalize", script: "remove-worktree", input: { worktree: "/work/tree" } })
  }

  test("remove-worktree removes a finalized worktree without force from the project root once the chat left it", async () => {
    const runner = removalRunner(["", ""])
    const remove = await finalized(runner)
    await expect(remove("/work/tree")).rejects.toThrow("The chat is still in /work/tree")
    expect((await remove()).output).toEqual({ removed: true })
    expect(runner.commands.at(-1)).toBe("git -C /repo worktree remove /work/tree")
    expect((await remove()).output).toMatchObject({ removed: false, reason: expect.stringContaining("did not create the branches") })
  })

  test("remove-worktree keeps a worktree that finalize.sh stashed, that holds changes or later commits, or that Git refuses to remove", async () => {
    const cases: Array<[ReturnType<typeof removalRunner>, string]> = [
      [removalRunner(["", "d".repeat(40)]), "stashed uncommitted changes"],
      [removalRunner(["", ""], " M src/a.ts\n"), "uncommitted changes"],
      [removalRunner(["", ""], "", "e".repeat(40)), `commits after ${HASH_B}`],
      [removalRunner(["", ""], "", HASH_B, 1), "Git did not remove it"],
    ]
    for (const [runner, reason] of cases) {
      const remove = await finalized(runner)
      expect((await remove()).output, reason).toMatchObject({ removed: false, reason: expect.stringContaining(reason) })
    }
  })
})
