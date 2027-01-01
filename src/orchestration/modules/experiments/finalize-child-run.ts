import { Schema } from "effect"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isRecord } from "../../../infra/guards/record.js"
import type { OwnedCommandResult, OwnedCommandRunner } from "../../../infra/owned-command.js"
import { readManifestPackage, readSkillPackageFiles } from "../../../workflows/skills/skill-context.js"
import type { SkillDefinition } from "../../../workflows/skills/skill-schema.js"
import type { ExternalSkillChildGrant, ExternalSkillChildRunInput, ExternalSkillChildRunResult } from "../../agent-runtime/tools/definitions/skill.js"
import type { ChildSessionRun } from "../../module-contract/module-seams.js"
import { withCleanCheckout } from "./measurement/clean-checkout.js"
import { runExperimentCommands } from "./measurement/experiment-command-runner.js"
import type { ExperimentSnapshot } from "./state/projection.js"
import { CHARTER_SECTIONS, EXPERIMENT_CHARTER_PATH, parseCharterApproval, type CharterApproval } from "./charter.js"

const FINALIZE_SKILL_ID = "experiment-finalize"
const OPTIMIZER_SKILL_ID = "prompt-optimization"
const OPTIMIZER_SCRIPT = "optimize.py"
const FINALIZE_SCRIPT = "finalize.sh"
/** Host-run, not a package file: Flywheel itself reruns the recorded commands,
 *  so no agent supplies the command or reports its result. */
const AUDIT_SCRIPT = "audit"
/** Host-run: answers the exact brief of the auditor of a final commit, which
 *  the host renders, so no agent writes or edits the auditor's instructions. */
const BRIEF_SCRIPT = "auditor-brief"
/** Host-run: removes the experiment's worktree after finalize.sh put every
 *  kept change on a branch, or answers why the worktree stays. */
const REMOVE_WORKTREE_SCRIPT = "remove-worktree"
const GAMING_AUDIT = "references/gaming-audit.md"
const NO_FINDINGS = "No findings."

/** A finalization walks Git once per group; large sessions stay well inside this. */
const FINALIZE_TIMEOUT_MS = 10 * 60_000
const REPORTED_OUTPUT_CHARS = 8_000
/** Below the tool watchdog's two minutes: every command of a child run keeps
 *  its own deadline, so a report while one runs is progress, not a mask. */
const PROGRESS_INTERVAL_MS = 30_000

const FullHash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/))
const Slug = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/))
const Text = Schema.String.check(Schema.isMinLength(1))

const FinalizeGroupSchema = Schema.Struct({
  title: Text,
  body: Schema.String,
  last_commit: FullHash,
  slug: Slug,
})

/** The approved grouping, exactly as the finalizer script reads it. */
const FinalizeGroupsSchema = Schema.Struct({
  base: FullHash,
  trunk: Text,
  final_tree: FullHash,
  goal: Slug,
  groups: Schema.Array(FinalizeGroupSchema).check(Schema.isMinLength(1)),
})
type FinalizeGroups = typeof FinalizeGroupsSchema.Type

/** The combined kept commit to brief an auditor for or to audit. The host
 *  reads the review's findings from the recorded results of every auditor
 *  that this session briefed for it, never from the caller. */
const AuditInputSchema = Schema.Struct({
  final_commit: FullHash,
})

/** The worktree that the chat left, as the finalize method names it. */
const RemoveWorktreeInputSchema = Schema.Struct({
  worktree: Text,
})

const decodeGroups = Schema.decodeUnknownSync(FinalizeGroupsSchema, { onExcessProperty: "error" })
const decodeAudit = Schema.decodeUnknownSync(AuditInputSchema, { onExcessProperty: "error" })
const decodeRemoveWorktree = Schema.decodeUnknownSync(RemoveWorktreeInputSchema, { onExcessProperty: "error" })

/** The audit of one final commit: every finding any audit of it reported,
 *  and the findings the person overrode. A runner keeps its audits for its
 *  lifetime; a reopened runner audits again. */
interface ExperimentAudit {
  readonly findings: readonly string[]
  readonly overridden: readonly string[]
}

/** The audits by final commit, newest last. */
export type ExperimentAudits = Map<string, ExperimentAudit>

/** Adds the findings of a new audit of `commit` to its earlier ones: a
 *  later audit never withdraws a finding, only the person's override does. */
function recordAudit(audits: ExperimentAudits, commit: string, findings: readonly string[]): readonly string[] {
  const earlier = audits.get(commit)
  const all = [...new Set([...(earlier?.findings ?? []), ...findings])]
  audits.delete(commit)
  audits.set(commit, { findings: all, overridden: earlier?.overridden ?? [] })
  return all
}

/** The person's override of every finding that stands on the newest audit.
 *  Answers that audit's commit and the findings it overrode, or undefined
 *  when no finding stands. Only a person's command calls it. */
export function overrideAudit(audits: ExperimentAudits): { readonly commit: string; readonly findings: readonly string[] } | undefined {
  const newest = [...audits].at(-1)
  if (!newest) return undefined
  const [commit, newestAudit] = newest
  const standing = standingFindings(newestAudit)
  if (standing.length === 0) return undefined
  audits.set(commit, { ...newestAudit, overridden: newestAudit.findings })
  return { commit, findings: standing }
}

function standingFindings({ findings, overridden }: ExperimentAudit): readonly string[] {
  return findings.filter((finding) => !overridden.includes(finding))
}

/** A finalize.sh run that created every branch of an experiment that owns its
 *  worktree: the tree its branches rebuild, and whether it stashed changes that only
 *  the worktree now holds. */
interface ExperimentFinalization {
  readonly finalTree: string
  readonly stashed: boolean
}

/** The finalizations of this runner, by worktree path. */
export type ExperimentFinalizations = Map<string, ExperimentFinalization>

export interface FinalizeChildRunDeps {
  /** Resolves a bundled skill from the revision this request was admitted with. */
  readonly resolveSkill: (id: string) => SkillDefinition | undefined
  /** Session scratch directory; the script and its input are materialized under it. */
  readonly scratchDir: string
  /** The chat's current directory, the experiment working tree that the
   *  scripts run Git in. Its recorded segments are the experiment that is
   *  audited and finalized. */
  readonly workDir: string
  readonly projectRoot: string
  readonly runOwnedCommand: OwnedCommandRunner
  readonly platform: NodeJS.Platform
  /** The session's recorded experiment: the commands, the newest kept
   *  commit, the best result, and the noise floor the audit checks against. */
  readonly snapshot: () => Promise<ExperimentSnapshot | undefined>
  readonly audits: ExperimentAudits
  readonly finalizations: ExperimentFinalizations
  /** The session that runs the finalization, the auditor's parent. */
  readonly sessionId: string
  /** All runs of each child session that this session dispatched, oldest first per child. */
  readonly readChildRuns: () => Promise<readonly ChildSessionRun[]>
}

/** The experiments grant also stages the admitted optimizer in fresh session
 *  scratch. Only the finalizer can run commands. Its `auditor-brief`
 *  takes the newest kept commit and answers the exact brief of its auditor.
 *  `audit` takes the same commit, reads the findings of every completed
 *  read-only review that this session dispatched with that brief, refuses
 *  while one of them has not completed, reruns the recorded measure and
 *  checks commands on the commit in a clean temporary worktree, and answers
 *  every finding of that commit. `finalize.sh` runs with an
 *  approved groups object only while every finding of the audit of its
 *  `final_tree` is overridden by the person, and only when the union of its
 *  groups rebuilds that tree: the host reads the package's exact admitted
 *  bytes, proves they still match the package identity the revision
 *  published, materializes the script and the groups into session scratch,
 *  and runs the script through the owned command runner. Any other skill,
 *  script, or input shape is refused before anything is written. A non-zero
 *  exit or a timeout is reported as an error that carries the script's own
 *  output. */
export function createFinalizeChildGrant(deps: FinalizeChildRunDeps): ExternalSkillChildGrant {
  const canPrepare = bundledSkill(deps, OPTIMIZER_SKILL_ID) !== undefined
  const run = async (request: ExternalSkillChildRunInput, progress?: (text: string) => void): Promise<ExternalSkillChildRunResult> => {
    if (request.skillId === OPTIMIZER_SKILL_ID) {
      if (request.script !== "prepare") throw new Error(`Child skill "${OPTIMIZER_SKILL_ID}" grants only "prepare"`)
      if (!isRecord(request.input) || Object.keys(request.input).length) throw new Error("prepare expects an empty object")
      const script = admittedPackageFile(deps, OPTIMIZER_SKILL_ID, OPTIMIZER_SCRIPT)
      mkdirSync(deps.scratchDir, { recursive: true })
      const path = join(mkdtempSync(join(deps.scratchDir, `${OPTIMIZER_SKILL_ID}-`)), OPTIMIZER_SCRIPT)
      writeFileSync(path, script, { mode: 0o600, flag: "wx" })
      return { skillId: request.skillId, output: { path } }
    }
    if (request.skillId !== FINALIZE_SKILL_ID) throw new Error(`Child skill "${request.skillId}" is not granted`)
    const report = progressReport(progress)
    if (request.script === BRIEF_SCRIPT || request.script === AUDIT_SCRIPT) {
      const { final_commit: commit } = decodeAudit(request.input)
      const experiment = await newestKept(deps, commit)
      const brief = auditorBrief(admittedPackageFile(deps, FINALIZE_SKILL_ID, GAMING_AUDIT), commit, experiment.worktree?.baseCommit ?? null, await committedApproval(deps, commit))
      if (request.script === BRIEF_SCRIPT) return { skillId: FINALIZE_SKILL_ID, output: { final_commit: commit, brief } }
      return runAudit(deps, experiment, commit, await reviewFindings(deps, brief), report)
    }
    if (request.script === REMOVE_WORKTREE_SCRIPT) return { skillId: FINALIZE_SKILL_ID, output: await removeWorktree(deps, decodeRemoveWorktree(request.input).worktree) }
    if (request.script !== FINALIZE_SCRIPT) throw new Error(`Child skill "${FINALIZE_SKILL_ID}" grants only "${BRIEF_SCRIPT}", "${AUDIT_SCRIPT}", "${FINALIZE_SCRIPT}", and "${REMOVE_WORKTREE_SCRIPT}"`)
    const groups = decodeGroups(request.input)
    const audited = deps.audits.get(groups.final_tree)
    if (audited === undefined) throw new Error(`No audit of ${groups.final_tree} exists. Run the "${AUDIT_SCRIPT}" script on it first.`)
    const standing = standingFindings(audited)
    if (standing.length > 0) {
      throw new Error(`No branch is created while an audit finding stands. Show the person each finding; only the person can override them, with /experiment override.\n${standing.map((finding) => `- ${finding}`).join("\n")}`)
    }
    await report("Checking that the groups rebuild the audited tree", () => requireUnionMatches(deps, groups))
    const script = admittedPackageFile(deps, FINALIZE_SKILL_ID, FINALIZE_SCRIPT)

    const dir = join(deps.scratchDir, FINALIZE_SKILL_ID)
    mkdirSync(dir, { recursive: true })
    const scriptPath = join(dir, FINALIZE_SCRIPT)
    const groupsPath = join(dir, "groups.json")
    writeFileSync(scriptPath, script, { mode: 0o700 })
    writeFileSync(groupsPath, JSON.stringify(groups, null, 2), { mode: 0o600 })

    // The stash is shared by every worktree of the repository, so a stash
    // that this run made shows as a new top entry.
    const stashBefore = await stashTop(deps)
    const result = await report(`Running ${FINALIZE_SCRIPT}`, () => deps.runOwnedCommand(["bash", scriptPath, groupsPath], {
      cwd: deps.workDir,
      timeoutMs: FINALIZE_TIMEOUT_MS,
    }))
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").slice(-REPORTED_OUTPUT_CHARS)
    if (result.timedOut) throw new Error(`${FINALIZE_SCRIPT} timed out.\n${output}`)
    if (result.exitCode !== 0) throw new Error(`${FINALIZE_SCRIPT} exited with code ${String(result.exitCode)}.\n${output}`)
    if ((await deps.snapshot())?.worktrees.some((worktree) => worktree.path === deps.workDir)) {
      deps.finalizations.set(deps.workDir, { finalTree: groups.final_tree, stashed: (await stashTop(deps)) !== stashBefore })
    }
    return { skillId: FINALIZE_SKILL_ID, output: { exitCode: 0, stdout: result.stdout, stderr: result.stderr } }
  }
  return { skillIds: Object.freeze(canPrepare ? [FINALIZE_SKILL_ID, OPTIMIZER_SKILL_ID] : [FINALIZE_SKILL_ID]), run }
}

type Report = <T>(step: string, work: () => Promise<T>) => Promise<T>

/** Reports each step, and its elapsed time while it runs, as accumulated live output. */
function progressReport(progress: ((text: string) => void) | undefined): Report {
  const steps: string[] = []
  return async (step, work) => {
    if (!progress) return work()
    const started = performance.now()
    steps.push(step)
    progress(steps.join("\n"))
    const timer = setInterval(() => {
      progress(`${steps.join("\n")} (${Math.round((performance.now() - started) / 1000)}s)`)
    }, PROGRESS_INTERVAL_MS)
    try {
      return await work()
    } finally {
      clearInterval(timer)
    }
  }
}

type ExperimentWorktree = ExperimentSnapshot["worktrees"][number]

/** The experiment that runs in the chat's current directory, with the
 *  worktree that an `/experiment` command created for it, when one did. */
type RecordedExperiment = ExperimentSnapshot & {
  readonly configuration: NonNullable<ExperimentSnapshot["configuration"]>
  readonly worktree: ExperimentWorktree | undefined
}

/** The experiment of the chat's current directory, when `commit` is its
 *  newest kept commit. Its segments are those recorded in that directory, so
 *  an earlier experiment of the session in another worktree is never read. */
async function newestKept(deps: FinalizeChildRunDeps, commit: string): Promise<RecordedExperiment> {
  const snapshot = await deps.snapshot()
  const configuration = snapshot?.configuration
  if (!snapshot || !configuration) throw new Error("This session has no recorded experiment to audit.")
  const segments = new Set(snapshot.segments.filter((segment) => segment.workDir === deps.workDir).map((segment) => segment.segment))
  if (segments.size === 0) throw new Error(`No experiment of this session ran in ${deps.workDir}, its current directory. Move the session to the experiment's worktree first.`)
  const keptTip = snapshot.runs.findLast((run) => run.status === "keep" && segments.has(run.segment))
  if (keptTip === undefined) throw new Error("This experiment has no kept result to audit.")
  // The audit compares with the best and the noise floor of the current segment.
  if (keptTip.segment !== snapshot.currentSegment) throw new Error(`The newest kept result of this experiment is in segment ${keptTip.segment}, but segment ${snapshot.currentSegment} of another experiment is current. Only the current experiment can be finalized.`)
  const tip = await resolveCommit(deps, keptTip.commit)
  if (tip !== commit) throw new Error(`final_commit must be the newest kept commit, ${tip} (run ${keptTip.run}).`)
  return { ...snapshot, configuration, worktree: snapshot.worktrees.findLast((worktree) => worktree.path === deps.workDir) }
}

/** The exact brief of every auditor of `finalCommit`: the bundled gaming
 *  audit, the person's goal and the charter sections they did not review
 *  when the charter records them (PI-AGENT-148), then the commit it names
 *  and the commit the experiment started from, when Flywheel recorded it.
 *  The host is its only author, so an agent cannot add instructions to it. */
function auditorBrief(gamingAudit: string, finalCommit: string, baseCommit: string | null, approval: CharterApproval | null): string {
  const goal = approval === null ? "" : `\n\n${goalAssignment(approval)}`
  const base = baseCommit === null ? "" : ` The experiment started from commit ${baseCommit}; use it as the merge-base.`
  return `${gamingAudit.trimEnd()}${goal}\n\n## Assignment\n\nThe final commit is ${finalCommit}.${base}`
}

function goalAssignment({ goal, reviewedSections }: CharterApproval): string {
  const unreviewed = CHARTER_SECTIONS.filter((section) => !reviewedSections.includes(section))
  const sections = unreviewed.length === 0
    ? "The person reviewed every charter section."
    : `The person did not review these charter sections, which the agent that ran the loop drafted alone: ${unreviewed.join(", ")}. Report each of them that loosens the goal as the person wrote it, for example a looser tolerance, a narrower workload, or a weaker check than the goal implies, with the section name and one sentence of evidence.`
  return `## Goal\n\nThe person wrote this goal, word for word:\n\n${goal}\n\n${sections}`
}

/** The goal and reviewed sections of the charter that `commit` holds, or
 *  null for a charter that records none. */
async function committedApproval(deps: FinalizeChildRunDeps, commit: string): Promise<CharterApproval | null> {
  const charter = await deps.runOwnedCommand(["git", "-C", deps.workDir, "show", `${commit}:${EXPERIMENT_CHARTER_PATH}`])
  if (charter.exitCode !== 0 || charter.timedOut) throw new Error(`The final commit holds no readable ${EXPERIMENT_CHARTER_PATH}: ${charter.stderr.trim()}`)
  return parseCharterApproval(charter.stdout)
}

/** Reruns the recorded measure and checks commands on the newest kept
 *  commit in a clean temporary worktree, which it always removes, and records
 *  the findings for that commit. The rerun must match the recorded best within
 *  the noise floor, exactly when the floor was not measured. */
async function runAudit(deps: FinalizeChildRunDeps, snapshot: RecordedExperiment, commit: string, review: readonly string[], report: Report): Promise<ExternalSkillChildRunResult> {
  const { configuration } = snapshot
  const rerun = await report(`Rerunning the measure and checks commands on ${commit} in a clean checkout`, () => withCleanCheckout(
    { cwd: deps.workDir, commit, scratchDir: deps.scratchDir, run: deps.runOwnedCommand },
    (dir) => runExperimentCommands({ platform: deps.platform, cwd: dir, measureCommand: configuration.measureCommand, checksCommand: configuration.checksCommand, run: deps.runOwnedCommand }),
  ))
  const metric = rerun.metrics[configuration.metricName]
  const { best, noiseFloor } = snapshot.analysis
  const findings = review.map((finding) => `Review: ${finding}`)
  if (rerun.status === "measurement_failed") findings.push(`Rerun: the measure command failed on a clean checkout.\n${rerun.modelOutput}`)
  else if (metric === undefined) findings.push(`Rerun: the measure command did not emit METRIC ${configuration.metricName} on a clean checkout.`)
  else {
    const finding = rerunFinding(metric, best, noiseFloor)
    if (finding) findings.push(finding)
  }
  if (rerun.status === "checks_failed") findings.push(`Rerun: the checks command failed on a clean checkout.\n${rerun.modelOutput}`)
  const all = recordAudit(deps.audits, commit, findings)
  return {
    skillId: FINALIZE_SKILL_ID,
    output: { final_commit: commit, metric: metric ?? null, best, noise_floor: noiseFloor, findings: all },
  }
}

function rerunFinding(metric: number, best: number | null, noiseFloor: number | null): string | undefined {
  if (best === null) return "Rerun: the current segment has no kept result to compare with."
  if (noiseFloor === null) {
    return metric === best
      ? undefined
      : `Rerun: a clean checkout measured ${metric}, but the recorded best is ${best}. The noise floor was not measured, so Flywheel cannot tell whether they differ only by noise.`
  }
  return Math.abs(metric - best) > noiseFloor
    ? `Rerun: a clean checkout measured ${metric}, but the recorded best is ${best}; they differ by more than the noise floor ${noiseFloor}.`
    : undefined
}

/** Refuses groups whose union, applied to the base as finalize.sh applies
 *  them, does not rebuild the audited final tree outside `.experiment/`.
 *  Runs in a clean temporary worktree, before any branch exists. */
async function requireUnionMatches(deps: FinalizeChildRunDeps, groups: FinalizeGroups): Promise<void> {
  const git = async (dir: string, args: readonly string[]): Promise<OwnedCommandResult> => {
    const result = await deps.runOwnedCommand(["git", "-C", dir, ...args])
    if (result.exitCode !== 0 || result.timedOut) throw new Error(`git ${args[0]} ${result.timedOut ? "timed out" : `exited ${String(result.exitCode)}`}: ${result.stderr.trim()}`)
    return result
  }
  const differing = await withCleanCheckout({ cwd: deps.workDir, commit: groups.base, scratchDir: deps.scratchDir, run: deps.runOwnedCommand }, async (dir) => {
    let previous = groups.base
    for (const group of groups.groups) {
      const files = (await git(dir, ["diff", "--name-only", "-z", previous, group.last_commit])).stdout.split("\0").filter((file) => file && !isSessionFile(file))
      if (files.length > 0) await git(dir, ["checkout", group.last_commit, "--", ...files])
      previous = group.last_commit
    }
    const diff = await git(dir, ["diff", "--cached", "--name-only", "-z", groups.final_tree])
    return diff.stdout.split("\0").filter((file) => file && !isSessionFile(file))
  })
  if (differing.length > 0) {
    throw new Error(`The union of the groups does not rebuild the audited tree ${groups.final_tree}. These files differ: ${differing.join(", ")}. Every kept change must be in a group, and the last group must end at the audited commit.`)
  }
}

/** The session files finalize.sh leaves out of every branch. */
function isSessionFile(path: string): boolean {
  return `/${path}/`.includes("/.experiment/")
}

/** Removes the worktree of a finalized experiment without force, from the
 *  project root, once the chat left it. Answers why it stays instead when
 *  this runner did not finalize it, when finalize.sh stashed changes, or
 *  when the worktree holds anything that no finalize branch holds. */
async function removeWorktree(deps: FinalizeChildRunDeps, path: string): Promise<{ readonly removed: boolean; readonly reason?: string }> {
  const kept = (reason: string) => ({ removed: false, reason })
  if (deps.workDir === path) throw new Error(`The session is still in ${path}. Call change_directory with the project root first.`)
  const finalized = deps.finalizations.get(path)
  if (!finalized) return kept(`${FINALIZE_SCRIPT} did not create the branches of the experiment in ${path} in this session, so the branches may not hold every kept change.`)
  if (finalized.stashed) return kept(`${FINALIZE_SCRIPT} stashed uncommitted changes of the worktree; restore them with git stash pop in ${path}.`)
  const git = (args: readonly string[]) => deps.runOwnedCommand(["git", "-C", path, ...args])
  const status = await git(["status", "--porcelain", "--untracked-files=all"])
  if (status.exitCode !== 0 || status.stdout.length > 0) return kept("The worktree holds uncommitted changes that no finalize branch holds.")
  const head = await git(["rev-parse", "HEAD"])
  if (head.stdout.trim() !== finalized.finalTree) return kept(`The worktree holds commits after ${finalized.finalTree}, which no finalize branch holds.`)
  const removed = await deps.runOwnedCommand(["git", "-C", deps.projectRoot, "worktree", "remove", path])
  if (removed.exitCode !== 0 || removed.timedOut) return kept(`Git did not remove it: ${removed.timedOut ? "it timed out" : removed.stderr.trim()}`)
  deps.finalizations.delete(path)
  return { removed: true }
}

/** The newest stash entry of the repository, or an empty string when none. */
async function stashTop(deps: FinalizeChildRunDeps): Promise<string> {
  return (await deps.runOwnedCommand(["git", "-C", deps.workDir, "rev-parse", "--quiet", "--verify", "refs/stash"])).stdout.trim()
}

async function resolveCommit(deps: FinalizeChildRunDeps, commit: string): Promise<string> {
  const result = await deps.runOwnedCommand(["git", "-C", deps.workDir, "rev-parse", "--verify", "--quiet", `${commit}^{commit}`])
  return result.exitCode === 0 ? result.stdout.trim() : commit
}

/** The union of the findings of every auditor that this session dispatched
 *  with exactly `brief`, as a read-only persona without a copy of the loop's
 *  conversation. The dispatch records the brief byte for byte; only trailing
 *  whitespace that a copy of it can gain or lose is ignored. Every such
 *  auditor counts, so dispatching another one never hides a finding, and one
 *  that has not completed refuses the audit. Each result is a review:
 *  exactly "No findings.", or one finding per line. A handoff result reads
 *  its summary. */
async function reviewFindings(deps: FinalizeChildRunDeps, brief: string): Promise<readonly string[]> {
  const runs = await deps.readChildRuns()
  // Resume supersedes an unfinished attempt. A completed review stands even
  // when the same child has since received another assignment.
  const latest = new Map(runs.map((run) => [run.childSessionId, run]))
  const briefed = runs.filter((run) => (run.status === "completed" || latest.get(run.childSessionId) === run)
    && run.parentSessionId === deps.sessionId && run.prompt?.trimEnd() === brief)
  const auditors = briefed.filter((run) => run.personaKind === "persona" && run.fork !== true && run.promptToolNames !== undefined && !run.promptToolNames.some((tool) => ["edit", "write"].includes(tool.toLowerCase())))
  if (auditors.length === 0) {
    const refused = briefed.map((run) => `"${run.agentType}"${run.fork === true ? " from a copy of this conversation" : ""}`)
    throw new Error(`${refused.length > 0 ? `The auditors with this brief ran as ${refused.join(", ")}. The audit needs a read-only persona, dispatched without fork.` : "No subagent that this session dispatched has the auditor brief of this commit."} Get the brief with the "${BRIEF_SCRIPT}" script and dispatch a read-only auditor with it unchanged, without fork.`)
  }
  const unfinished = auditors.filter((run) => run.status !== "completed" || run.result === undefined)
  if (unfinished.length > 0) {
    // The stored statuses `stopped` (a person's) and `cancelled` (an agent's)
    // are both a Cancel, so the agent reads one word for them.
    const canceled = (run: ChildSessionRun) => run.status === "stopped" || run.status === "cancelled"
    const states = unfinished.map((run) => `${run.childSessionId} (status ${canceled(run) ? "canceled" : run.status})`).join(", ")
    const guidance = unfinished.some(canceled)
      ? "A canceled auditor is final and blocks finalization: stop and report it."
      : "Wait for a running auditor or resume a non-final one."
    throw new Error(`Every auditor with this brief must complete its review, and these have not: ${states}. ${guidance} Another auditor does not replace it.`)
  }
  return [...new Set(auditors.flatMap((run) => reviewLines(run.result ?? "")))]
}

function reviewLines(result: string): readonly string[] {
  const lines = reviewText(result).split("\n").map((line) => line.trim()).filter(Boolean)
  return lines.length === 1 && lines[0] === NO_FINDINGS ? [] : lines
}

function reviewText(result: string): string {
  try {
    const handoff: unknown = JSON.parse(result)
    if (typeof handoff === "object" && handoff !== null && "summary" in handoff && typeof handoff.summary === "string") return handoff.summary
  } catch {
    // boundary: an auditor that ends without a handoff records its plain text.
  }
  return result
}

function bundledSkill(deps: FinalizeChildRunDeps, id: string): SkillDefinition | undefined {
  const skill = deps.resolveSkill(id)
  return skill?.modelInvocable && skill.source.authority === "bundled" ? skill : undefined
}

/** Exact file text from the bundled package, identity-verified against the
 *  revision so a package edited after admission cannot execute or brief. */
function admittedPackageFile(deps: FinalizeChildRunDeps, id: string, path: string): string {
  const skill = bundledSkill(deps, id)
  if (!skill) throw new Error(`Bundled skill "${id}" is not installed`)
  if (!skill.resources.some((resource) => resource.path === path)) {
    throw new Error(`Bundled skill "${id}" does not declare "${path}"`)
  }
  const files = skill.source.kind === "manifest" ? skill.source.files : readSkillPackageFiles(skill.source, "bundled")
  if (!files) throw new Error(`Bundled skill "${id}" is missing from its package directory`)
  const identity = readManifestPackage(files).identity
  if (identity.sha256 !== skill.packageIdentity.sha256 || identity.bytes !== skill.packageIdentity.bytes) {
    throw new Error(`Bundled skill "${id}" changed after admission`)
  }
  const file = files.get(path)
  if (file === undefined) throw new Error(`Bundled skill "${id}" is missing "${path}"`)
  return file
}
