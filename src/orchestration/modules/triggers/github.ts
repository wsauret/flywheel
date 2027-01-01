import { createHash } from "node:crypto"
import { Schema } from "effect"
import type { OwnedCommandRunner } from "../../../infra/owned-command.js"
import { readPull } from "./github-reading.js"
import type { Observation, PullSource, Reasons } from "./source.js"

type OpenPull = Extract<Awaited<ReturnType<typeof readPull>>, { state: "OPEN" }>
const REQUIRED_SKIPPED = "A required check did not pass"
const FAILED = "Checks failed"
const cursorSchema = Schema.Struct({
  head: Schema.String, feedback: Schema.String, failures: Schema.Array(Schema.String), conflict: Schema.Boolean,
  snapshot: Schema.String, since: Schema.Number, milestone: Schema.String,
})
const decodeCursor = Schema.decodeUnknownSync(Schema.fromJsonString(cursorSchema))

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url")
}

function checkReading(source: PullSource, { pr, checks }: OpenPull) {
  const required = new Set([...source.requiredChecks, ...pr.baseRef?.refUpdateRule?.requiredStatusCheckContexts ?? []])
  // Reruns replace a check, but two workflows or event types can share its name.
  const latest = new Map<string, { name: string; id: string; time: string; result: string | null; required: boolean }>()
  for (const check of checks) {
    const run = check.__typename === "CheckRun" ? check.checkSuite : null
    const name = check.__typename === "CheckRun" ? check.name : check.context
    // A queued rerun has no start time. Do not let an earlier pass hide it.
    const queued = check.__typename === "CheckRun" && !check.startedAt && check.status !== "COMPLETED"
    const key = queued ? check.id : JSON.stringify([check.__typename, name, run?.app?.id, run?.workflowRun])
    const time = check.__typename === "CheckRun" ? check.startedAt ?? "" : check.createdAt
    const earlier = latest.get(key)
    if (earlier && earlier.time > time) continue
    const result = check.__typename === "StatusContext" ? check.state : check.status === "COMPLETED" ? check.conclusion : null
    latest.set(key, { id: check.id, name, time, result, required: check.isRequired || required.has(name) })
  }
  const current = [...latest.values()].sort((a, b) => a.id.localeCompare(b.id))
  const failures = []
  let pending = false
  let skipped = false
  let passed = false
  for (const check of current) {
    required.delete(check.name)
    switch (check.result) {
      case "SUCCESS": passed = true; break
      case "SKIPPED":
      case "NEUTRAL":
        if (check.required) {
          failures.push(check)
          skipped = true
        }
        break
      case null:
      case "EXPECTED":
      case "PENDING": pending = true; break
      default: failures.push(check)
    }
  }
  const missing = required.size > 0
  return {
    snapshot: digest([current, [...required].sort()]),
    failures: failures.map(check => digest([check.id, check.time, check.result])),
    blocked: skipped ? REQUIRED_SKIPPED : failures.length ? FAILED : "",
    pending, missing, passed,
  } as const
}

function readyToMerge({ pr, inline }: OpenPull) {
  return !pr.isDraft && pr.mergeable === "MERGEABLE" && pr.mergeStateStatus === "CLEAN"
    && (pr.reviewDecision === null || pr.reviewDecision === "APPROVED")
    && !inline.some(thread => !thread.isOutdated && !thread.isResolved)
}

/** Reconcile GitHub through the caller's owned gh runner. Persist cursor and nextAt (epoch ms)
 * together. An unchanged terminal reading stays final but emits no duplicate event.
 * Rejects failed or incomplete reads so they cannot advance settlement. */
export async function observePull(source: PullSource, previous: string | null, now: number, signal: AbortSignal, run: OwnedCommandRunner): Promise<Observation> {
  const pull = await readPull(source, signal, run)
  const prior = previous === null ? null : decodeCursor(previous)
  const nextAt = now + 60_000
  if (pull.state !== "OPEN") {
    const status = pull.state === "MERGED" ? "Pull request merged" : "Pull request closed"
    const cursor = JSON.stringify({ head: "", feedback: "", failures: [], conflict: false, snapshot: "", since: 0, milestone: status })
    return { cursor, status, events: prior?.milestone === status ? {} : { milestone: status }, final: true, nextAt,
      withdrawn: ["checks", "conflict", "head"] }
  }

  const { pr, discussion, decisions, inline } = pull
  const head = pr.headRefOid
  const conflict = pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY"
  const feedback = discussion.length || decisions.length || inline.length || pr.reviewDecision === "CHANGES_REQUESTED"
    ? digest([discussion, decisions, inline, pr.reviewDecision]) : ""
  const checks = checkReading(source, pull)
  const snapshot = digest([head, feedback, conflict, checks.snapshot])
  const since = prior?.snapshot === snapshot ? prior.since : now
  const settled = now - since >= 120_000 && !checks.pending
  const green = !conflict && settled && checks.passed && !checks.missing && !checks.blocked
  const ready = green && readyToMerge(pull)
  const incomplete = checks.missing ? "Waiting for required checks" : "No checks passed"
  const milestone = ready && source.until !== "green" ? "Ready to merge"
    : green ? "Checks green"
    : settled && !conflict && !checks.blocked ? incomplete
    : ""
  const waiting = checks.pending || checks.missing || !checks.passed ? "Waiting for checks" : "Checks settling"
  const status = conflict ? "Merge conflict" : checks.blocked || milestone || waiting
  const sameHead = prior?.head === head
  const reported = new Set(sameHead ? prior.failures : [])
  const failed = checks.failures.some(attempt => !reported.has(attempt))
  for (const attempt of checks.failures) reported.add(attempt)
  const cursor = JSON.stringify({ head, feedback, failures: [...reported], conflict, snapshot, since, milestone })
  const milestoneChanged = milestone !== prior?.milestone
  const events: Reasons = {
    ...(prior && !sameHead ? { head: "Head changed" } : {}),
    ...(feedback !== (prior?.feedback ?? "") ? { feedback: "Reviews or comments changed" } : {}),
    ...(conflict !== (prior?.conflict ?? false) ? { conflict: conflict ? "Merge conflict" : "Merge conflict cleared" } : {}),
    ...(checks.blocked && failed ? { checks: checks.blocked } : {}),
    ...(milestone && milestoneChanged ? { milestone } : {}),
  }
  const settlement = source.until === "green" && green ? "Checks green" : source.until === "ready" && ready ? "Ready to merge" : undefined
  const withdrawn: (keyof Reasons)[] = []
  if (!checks.blocked || !sameHead) withdrawn.push("checks")
  if (milestoneChanged) withdrawn.push("milestone")
  return { cursor, status, events, final: settlement !== undefined, nextAt, withdrawn, ...(settlement ? { settledMilestone: settlement } : {}) }
}
