import type { DoctorSection } from "../../commands/command-catalog-protocol-types.js"
import type { RuntimeClient } from "../../runtime/app-service-types.js"
import { readRetainedQuery, type QueryReading } from "./retained-query.js"

export const DOCTOR = {
  checking: "Checking…",
  again: "Check again",
  attention: "Needs attention",
  empty: "Nothing to report.",
  unavailable: "No enabled module has a health check.",
} as const

/** A failed repeat check leaves the last report available to read. */
export function readDoctor(client: Pick<RuntimeClient, "query">, signal: AbortSignal, previous: QueryReading<readonly DoctorSection[]> | undefined) {
  return readRetainedQuery("doctor", () => client.query({ type: "doctorReport" }, { signal }), previous)
}
