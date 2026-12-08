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
