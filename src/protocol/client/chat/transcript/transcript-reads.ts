import { computeBackoffMs, type BackoffOptions } from "../../../../infra/timing/backoff.js"
import { errorMessage } from "../../../../infra/diagnostics/error-message.js"
import type { HydratedOutputBlockBody, TranscriptUnavailable } from "../../../transcript/transcript-protocol-types.js"
import { createReadRetry } from "../../runtime/background-reads.js"
import type { RuntimeConnection } from "../../runtime/connection.js"
import { lostWithLane } from "../../runtime/connection-failures.js"

/** The lane that a read starts on, and the wait for the lane that follows it. */
interface TranscriptLanes {
  readonly lane: () => number
  readonly waitForLane: (lane: number) => Promise<void>
}

/** What one transcript rejoin reports when it ends: what asked for it, how
 *  long it waited behind earlier reads, how long its reads ran, and the most
 *  live patches the intake held at once while it was pending. A hold that
 *  overflowed shows as the bound it reached, with a second read. */
export interface TranscriptRejoin {
  readonly cause: "attach" | "repair" | "latest" | "repave"
  outcome: "failed" | "installed" | "merged" | "seeded"
  queueWaitMs: number
  reads: number
  readMs: number
  heldPatches: number
}

/** A rejoin that waits and reads this long holds a pane a person sees. */
const SLOW_REJOIN_MS = 1_000

/** Whether a rejoin is worth a record at the default level: it failed, or a
 *  person waited on it. Every client records every other rejoin only at
 *  debug, or not at all. */
export function isNotableRejoin(rejoin: TranscriptRejoin): boolean {
  return rejoin.outcome === "failed" || rejoin.queueWaitMs + rejoin.readMs >= SLOW_REJOIN_MS
}

/** Retry one transcript read: a window, or a page of history. A lost lane
 * waits for its successor; exhausted reads return a failure without changing
 * the resident presentation. */
export async function readTranscriptWindow<T>(options: TranscriptLanes & {
  readonly read: () => Promise<T>
  readonly disposed: () => boolean
  readonly backoff: BackoffOptions
  readonly maxAttempts: number
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- diagnostic sink: callers pass any caught value or context record for logging
  readonly onDiagnostic?: (message: string, detail?: unknown) => void
}): Promise<{ readonly snapshot: T } | { readonly failure: TranscriptUnavailable } | undefined> {
  for (let attempt = 0; ; attempt += 1) {
    const lane = options.lane()
    try {
      const snapshot = await options.read()
      return options.disposed() ? undefined : { snapshot }
    } catch (cause) {
      if (options.disposed()) return undefined
      if (lostWithLane(cause)) {
        await options.waitForLane(lane)
        if (options.disposed()) return undefined
        attempt = -1
        continue
      }
      if (attempt + 1 < options.maxAttempts) {
        options.onDiagnostic?.("transcript window read failed; retrying", { attempt, cause })
        await new Promise((resolve) => { setTimeout(resolve, computeBackoffMs(attempt, options.backoff)) })
        if (options.disposed()) return undefined
        continue
      }
      options.onDiagnostic?.("transcript window read failed", cause)
      return { failure: { title: "Transcript could not be recovered", message: "Could not read this session's transcript.", diagnostic: errorMessage(cause) } }
    }
  }
}

export interface BlockBodyRead {
  /** Resolves when the body was adopted or the read stopped, however many attempts that took. */
  readonly settled: Promise<void>
  /** Ends a backoff now: the read asks again at once, or stops when its owner is gone. */
  expedite(): void
  /** Stops the read and releases its timer and its share of the failure notice. A late answer is not adopted. */
  dispose(): void
}

/** Reads one block's body until it arrives or `owned` turns false (PI-INTERACTION-063). A failed read
 * waits for the shared backoff, and a read lost with its lane waits for the next lane. `failed` hears
 * the first failure of an episode, and none that the connection explains. */
export function readBlockBody(options: TranscriptLanes & {
  readonly connection: Pick<RuntimeConnection, "query">
  readonly query: () => Promise<HydratedOutputBlockBody>
  readonly owned: () => boolean
  readonly adopt: (body: HydratedOutputBlockBody) => Promise<void> | void
  // oxlint-disable-next-line anti-slop/no-unknown-parameters -- diagnostic sink: callers pass any caught value or context record for logging
  readonly failed: (cause: unknown) => void
}): BlockBodyRead {
  // The loop below reads again itself, so the retry's own callback has nothing to start.
  const retry = createReadRetry(options.connection, "transcript body", () => {}, options.failed)
  let stopped = false
  const wanted = () => !stopped && options.owned()

  async function load(): Promise<void> {
    let body: HydratedOutputBlockBody | undefined
    while (body === undefined && wanted()) {
      let lane = options.lane()
      try {
        body = await retry.read(async () => {
          // The backoff can outlast a lane or the owner.
          lane = options.lane()
          return wanted() ? options.query() : undefined
        })
      } catch (cause) {
        if (!wanted()) break
        retry.failed(cause)
        if (lostWithLane(cause)) await options.waitForLane(lane)
      }
    }
    if (body !== undefined) retry.succeeded()
    retry.dispose()
    if (body !== undefined && wanted()) await options.adopt(body)
  }

  return {
    settled: load(),
    expedite: retry.expedite,
    dispose() {
      stopped = true
      retry.dispose()
    },
  }
}
