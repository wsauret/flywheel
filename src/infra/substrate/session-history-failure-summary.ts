import { createHash } from "node:crypto"
import { InvariantViolation } from "../guards/invariant.js"
import type { StoredFact } from "./store/event-store-types.js"
import type { RecurringConditionReport } from "../diagnostics/recurring-condition.js"

/** One session whose history a pass could not read, with the facts of that
 *  session the pass had read. */
export interface SessionHistoryFailure {
  readonly sessionId: string
  readonly error: unknown
  readonly facts: readonly StoredFact[]
}

/** How many versions of one failure group the summary shows an example of. */
const EXAMPLE_VERSIONS = 2

interface FailureIdentity {
  readonly sessionId: string
  readonly kind: string
  readonly errorClass?: string
  readonly type?: string
  readonly version?: number
  readonly position?: number
  readonly eventId?: string
}

interface FailureExample {
  readonly sessionId: string
  readonly eventId?: string
  readonly position?: number
  readonly version?: number
  sessions: number
}

interface FailureGroup {
  readonly kind: string
  readonly errorClass?: string
  readonly type?: string
  sessions: number
  readonly examples: FailureExample[]
  omittedSessions: number
}

/** The failures of one complete pass as one bounded report, or undefined
 *  when no session failed. Sessions group by failure kind, which is the
 *  invariant's kind or `other` with the error's class, then by fact type.
 *  A group shows one example for each of its first two versions, with the
 *  sessions of each, and counts the sessions of its other versions. The
 *  digest covers every failed session in pass order. The report holds ids,
 *  positions, versions, and code identities only: never an error's message,
 *  detail, cause, or stack, nor any payload, because a decoder's message
 *  quotes the stored body it refused (ARCH-RUNTIME-075). An invariant
 *  failure makes the report ERROR, and any other makes it WARN. */
export function summarizeSessionHistoryFailures(failures: readonly SessionHistoryFailure[]): RecurringConditionReport | undefined {
  const first = failures[0]
  if (first === undefined) return undefined
  const identities = failures.map(identify)
  const groups = new Map<string, FailureGroup>()
  for (const identity of identities) {
    const key = JSON.stringify([identity.kind, identity.errorClass, identity.type])
    let group = groups.get(key)
    if (!group) {
      group = { kind: identity.kind, errorClass: identity.errorClass, type: identity.type, sessions: 0, examples: [], omittedSessions: 0 }
      groups.set(key, group)
    }
    group.sessions += 1
    const example = group.examples.find(({ version }) => version === identity.version)
    if (example) example.sessions += 1
    else if (group.examples.length < EXAMPLE_VERSIONS) group.examples.push({ sessionId: identity.sessionId, eventId: identity.eventId, position: identity.position, version: identity.version, sessions: 1 })
    else group.omittedSessions += 1
  }
  const digest = createHash("sha256")
    .update(JSON.stringify(identities.map(({ kind, errorClass, sessionId, type, version, position }) => [kind, errorClass, sessionId, type, version, position])))
    .digest("hex")
  return {
    level: failures.some(({ error }) => error instanceof InvariantViolation) ? "ERROR" : "WARN",
    sessionId: first.sessionId,
    digest,
    fields: { failedSessions: failures.length, failures: [...groups.values()] },
  }
}

/** The failure's identity, read from the stored row the failure names. */
function identify({ sessionId, error, facts }: SessionHistoryFailure): FailureIdentity {
  if (!(error instanceof InvariantViolation)) return { sessionId, kind: "other", errorClass: error instanceof Error ? error.constructor.name : typeof error }
  const fact = facts.find(({ position }) => position === error.eventPosition)
  return { sessionId, kind: error.kind, type: fact?.type, version: fact?.version, position: error.eventPosition, eventId: fact?.id }
}
