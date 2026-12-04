import { Schema } from "effect"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { OwnedCommandResult, OwnedCommandRunner } from "../../../infra/owned-command.js"
import { readManifestPackage, readSkillPackageFiles } from "../../../workflows/skills/skill-context.js"
import type { SkillDefinition } from "../../../workflows/skills/skill-schema.js"
import type { ExternalSkillChildGrant, ExternalSkillChildRunInput, ExternalSkillChildRunResult } from "../../agent-runtime/tools/definitions/skill.js"
import type { ChildSessionRun } from "../../module-contract/module-seams.js"
import { withCleanCheckout } from "./measurement/clean-checkout.js"
import { runExperimentCommands } from "./measurement/experiment-command-runner.js"
import type { ExperimentSnapshot } from "./state/projection.js"

const FINALIZE_SKILL_ID = "experiment-finalize"
const FINALIZE_SCRIPT = "finalize.sh"
/** Host-run, not a package file: Flywheel itself reruns the recorded commands,
 *  so no agent supplies the command or reports its result. */
const AUDIT_SCRIPT = "audit"
/** Host-run: answers the exact brief of the auditor of a final commit, which
 *  the host renders, so no agent writes or edits the auditor's instructions. */
const BRIEF_SCRIPT = "auditor-brief"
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

const decodeGroups = Schema.decodeUnknownSync(FinalizeGroupsSchema, { onExcessProperty: "error" })
const decodeAudit = Schema.decodeUnknownSync(AuditInputSchema, { onExcessProperty: "error" })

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

export interface FinalizeChildRunDeps {
  /** Resolves a bundled skill from the revision this request was admitted with. */
  readonly resolveSkill: (id: string) => SkillDefinition | undefined
  /** Session scratch directory; the script and its input are materialized under it. */
  readonly scratchDir: string
  /** The experiment working tree the script runs Git in. */
  readonly workDir: string
  readonly runOwnedCommand: OwnedCommandRunner
  readonly platform: NodeJS.Platform
  /** The session's recorded experiment: the commands, the newest kept
   *  commit, the best result, and the noise floor the audit checks against. */
  readonly snapshot: () => Promise<ExperimentSnapshot | undefined>
  readonly audits: ExperimentAudits
  /** The session that runs the finalization, the auditor's parent. */
  readonly sessionId: string
  /** The newest run of each child session that this session dispatched. */
  readonly readChildRuns: () => Promise<readonly ChildSessionRun[]>
}

/** The bundled child-run grant of `experiment-finalize`. `auditor-brief`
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
  const run = async (request: ExternalSkillChildRunInput, progress?: (text: string) => void): Promise<ExternalSkillChildRunResult> => {
    if (request.skillId !== FINALIZE_SKILL_ID) throw new Error(`Child skill "${request.skillId}" is not granted`)
    const report = progressReport(progress)
    if (request.script === BRIEF_SCRIPT || request.script === AUDIT_SCRIPT) {
      const { final_commit: commit } = decodeAudit(request.input)
      const experiment = await newestKept(deps, commit)
      const brief = auditorBrief(admittedPackageFile(deps.resolveSkill(FINALIZE_SKILL_ID), GAMING_AUDIT), commit)
      if (request.script === BRIEF_SCRIPT) return { skillId: FINALIZE_SKILL_ID, output: { final_commit: commit, brief } }
      return runAudit(deps, experiment, commit, await reviewFindings(deps, brief), report)
    }
    if (request.script !== FINALIZE_SCRIPT) throw new Error(`Child skill "${FINALIZE_SKILL_ID}" grants only "${BRIEF_SCRIPT}", "${AUDIT_SCRIPT}", and "${FINALIZE_SCRIPT}"`)
    const groups = decodeGroups(request.input)
    const audited = deps.audits.get(groups.final_tree)
    if (audited === undefined) throw new Error(`No audit of ${groups.final_tree} exists. Run the "${AUDIT_SCRIPT}" script on it first.`)
    const standing = standingFindings(audited)
    if (standing.length > 0) {
      throw new Error(`No branch is created while an audit finding stands. Show the person each finding; only the person can override them, with /experiment override.\n${standing.map((finding) => `- ${finding}`).join("\n")}`)
    }
    await report("Checking that the groups rebuild the audited tree", () => requireUnionMatches(deps, groups))
    const script = admittedPackageFile(deps.resolveSkill(FINALIZE_SKILL_ID), FINALIZE_SCRIPT)

    const dir = join(deps.scratchDir, FINALIZE_SKILL_ID)
    mkdirSync(dir, { recursive: true })
    const scriptPath = join(dir, FINALIZE_SCRIPT)
    const groupsPath = join(dir, "groups.json")
    writeFileSync(scriptPath, script, { mode: 0o700 })
    writeFileSync(groupsPath, JSON.stringify(groups, null, 2), { mode: 0o600 })

    const result = await report(`Running ${FINALIZE_SCRIPT}`, () => deps.runOwnedCommand(["bash", scriptPath, groupsPath], {
      cwd: deps.workDir,
      timeoutMs: FINALIZE_TIMEOUT_MS,
    }))
    const output = [result.stdout, result.stderr].filter(Boolean).join("\n").slice(-REPORTED_OUTPUT_CHARS)
    if (result.timedOut) throw new Error(`${FINALIZE_SCRIPT} timed out.\n${output}`)
    if (result.exitCode !== 0) throw new Error(`${FINALIZE_SCRIPT} exited with code ${String(result.exitCode)}.\n${output}`)
    return { skillId: FINALIZE_SKILL_ID, output: { exitCode: 0, stdout: result.stdout, stderr: result.stderr } }
  }
  return { skillIds: Object.freeze([FINALIZE_SKILL_ID]), run }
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

type RecordedExperiment = ExperimentSnapshot & { readonly configuration: NonNullable<ExperimentSnapshot["configuration"]> }

/** The recorded experiment, when `commit` is its newest kept commit. */
async function newestKept(deps: FinalizeChildRunDeps, commit: string): Promise<RecordedExperiment> {
  const snapshot = await deps.snapshot()
  const configuration = snapshot?.configuration
  if (!snapshot || !configuration) throw new Error("This session has no recorded experiment to audit.")
  const keptTip = snapshot.runs.findLast((run) => run.status === "keep")
  if (keptTip === undefined) throw new Error("This experiment has no kept result to audit.")
  const tip = await resolveCommit(deps, keptTip.commit)
  if (tip !== commit) throw new Error(`final_commit must be the newest kept commit, ${tip} (run ${keptTip.run}).`)
  return { ...snapshot, configuration }
}

/** The exact brief of every auditor of `finalCommit`: the bundled gaming
 *  audit, then the commit it names. The host is its only author, so an
 *  agent cannot add instructions to it. */
function auditorBrief(gamingAudit: string, finalCommit: string): string {
  return `${gamingAudit.trimEnd()}\n\n## Assignment\n\nThe final commit is ${finalCommit}.`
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
  const briefed = (await deps.readChildRuns()).filter((run) => run.parentSessionId === deps.sessionId && run.prompt?.trimEnd() === brief)
  const auditors = briefed.filter((run) => run.personaKind === "persona" && run.fork !== true && run.promptToolNames !== undefined && !run.promptToolNames.some((tool) => ["edit", "write"].includes(tool.toLowerCase())))
  if (auditors.length === 0) {
    const refused = briefed.map((run) => `"${run.agentType}"${run.fork === true ? " from a copy of this conversation" : ""}`)
    throw new Error(`${refused.length > 0 ? `The auditors with this brief ran as ${refused.join(", ")}. The audit needs a read-only persona, dispatched without fork.` : "No subagent that this session dispatched has the auditor brief of this commit."} Get the brief with the "${BRIEF_SCRIPT}" script and dispatch a read-only auditor with it unchanged, without fork.`)
  }
  const unfinished = auditors.filter((run) => run.status !== "completed" || run.result === undefined)
  if (unfinished.length > 0) {
    const states = unfinished.map((run) => `${run.childSessionId ?? run.childRunId} (status ${run.status})`).join(", ")
    throw new Error(`Every auditor with this brief must complete its review, and these have not: ${states}. Wait for a running auditor; resume one that ended without completing. Another auditor does not replace it.`)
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

/** Exact file text from the bundled package, identity-verified against the
 *  revision so a package edited after admission cannot execute or brief. */
function admittedPackageFile(skill: SkillDefinition | undefined, path: string): string {
  if (!skill || skill.source.authority !== "bundled") throw new Error(`Bundled skill "${FINALIZE_SKILL_ID}" is not installed`)
  if (!skill.resources.some((resource) => resource.path === path)) {
    throw new Error(`Bundled skill "${FINALIZE_SKILL_ID}" does not declare "${path}"`)
  }
  const files = skill.source.kind === "manifest" ? skill.source.files : readSkillPackageFiles(skill.source, "bundled")
  if (!files) throw new Error(`Bundled skill "${FINALIZE_SKILL_ID}" is missing from its package directory`)
  const identity = readManifestPackage(files).identity
  if (identity.sha256 !== skill.packageIdentity.sha256 || identity.bytes !== skill.packageIdentity.bytes) {
    throw new Error(`Bundled skill "${FINALIZE_SKILL_ID}" changed after admission`)
  }
  const file = files.get(path)
  if (file === undefined) throw new Error(`Bundled skill "${FINALIZE_SKILL_ID}" is missing "${path}"`)
  return file
}
