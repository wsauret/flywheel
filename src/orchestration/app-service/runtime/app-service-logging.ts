import { errorDetail, errorMessage } from "../../../infra/diagnostics/error-message.js"
import { loggedOperation, type CompletionLevel, type OperationFailure, type OperationLogger } from "../../../infra/diagnostics/operation-log.js"
import { coalesceRepeats } from "../../../infra/diagnostics/repeat-coalescer.js"
import type { FrontendMutation, FrontendEvent, RuntimeClient } from "../../../protocol/runtime/app-service-types.js"
import { endedAsOutcome } from "../../../protocol/client/runtime/connection-failures.js"

interface MutationLogFields {
  [field: string]: unknown
}

interface QueryCounts {
  [query: string]: number
}

/** A call that takes this long is latency a person notices, and the client's
 *  record set beside the runtime's own shows where the time went. */
const SLOW_CALL_MS = 1_000
/** How long one failure condition collects repeats before reporting them. */
const QUERY_FAILURE_WINDOW_MS = 30_000
/** How many sessions a repeat summary names; the rest count as one number. */
const SUMMARY_SESSIONS = 16

/** Which end of the protocol a wrapped client serves. The runtime records
 *  every user mutation once; background cleanup records its own decision.
 *  The client records a dispatch only when it failed or ran slow. */
type ProtocolSide = "runtime" | "client"

const DISPATCH_LEVEL = {
  runtime: { level: "info" },
  client: { slowMs: SLOW_CALL_MS },
} as const satisfies { readonly [side in ProtocolSide]: CompletionLevel }

/** The client calls of the runtime side of the app service, each recorded.
 *  The composition spreads them over its service, so every member beyond the
 *  client contract, such as the shutdown steps, stays unwrapped: the barrier
 *  that runs the shutdown steps logs every step's start, duration, and
 *  failure by name. */
export function withLoggedAppServiceClient(service: RuntimeClient, log: OperationLogger): RuntimeClient {
  return {
    ...withLoggedRuntimeClient(service, log, "app-service", "runtime"),
    // The protocol handlers record each client stream's subscription once;
    // these are the service-internal steps under it.
    subscribe(listener: (event: FrontendEvent) => void) {
      const unsubscribe = service.subscribe(listener)
      log.debug("subscribed")
      return () => {
        unsubscribe()
        log.debug("unsubscribed")
      }
    },
  }
}

export function withLoggedRuntimeClient(client: RuntimeClient, log: OperationLogger, prefix: string, side: ProtocolSide): RuntimeClient {
  // One lost connection fails every query in flight and every query sent
  // after it. The first failure records with its stack; the rest count by
  // query kind and report once, when a query succeeds again or the window
  // closes.
  const failures = coalesceRepeats<OperationFailure>({
    windowMs: QUERY_FAILURE_WINDOW_MS,
    first: (_key, failure) => {
      log.error(`${prefix} query failed`, { ...failure.fields, durationMs: failure.durationMs, error: errorMessage(failure.error), errorDetail: errorDetail(failure.error) })
    },
    repeated: (key, repeats) => {
      const byQuery: QueryCounts = {}
      // A repeat keeps the session it read, so a failure joins its session's
      // other records also when the first failure named another session.
      const bySession = new Map<string, number>()
      let otherSessions = 0
      for (const failure of repeats.events) {
        const query = String(failure.fields.query)
        byQuery[query] = (byQuery[query] ?? 0) + 1
        const sessionId = failure.fields.sessionId
        if (typeof sessionId !== "string") continue
        if (bySession.has(sessionId) || bySession.size < SUMMARY_SESSIONS) bySession.set(sessionId, (bySession.get(sessionId) ?? 0) + 1)
        else otherSessions += 1
      }
      log.error(`${prefix} query failed again`, {
        error: key, count: repeats.count, windowMs: repeats.windowMs, byQuery,
        ...(bySession.size > 0 ? { bySession: Object.fromEntries(bySession) } : {}),
        ...(otherSessions > 0 ? { otherSessions } : {}),
      })
    },
  })
  return {
    query: (query) => loggedOperation(
      {
        // Both ends record a query only when it failed or ran slow, so one
        // slow read shows on each side with the session it read.
        log, operation: `${prefix} query`, slowMs: SLOW_CALL_MS, fields: { query: query.type, sessionId: "sessionId" in query ? query.sessionId : undefined }, interruptedBy: endedAsOutcome,
        onFailure: (failure) => { failures.observe(errorMessage(failure.error), failure) },
      },
      async () => {
        const result = await client.query(query)
        failures.end()
        return result
      },
    ),
    dispatch: (mutation) => loggedOperation(
      { log, operation: `${prefix} dispatch`, fields: mutationFields(mutation), interruptedBy: endedAsOutcome, ...(side === "runtime" && mutation.type === "session.delete" && mutation.inactiveBefore !== undefined ? { level: "debug" } : DISPATCH_LEVEL[side]) },
      () => client.dispatch(mutation),
    ),
    subscribe: (listener) => client.subscribe(listener),
    close: () => {
      failures.end()
      return loggedOperation({ log, operation: `${prefix} close` }, () => client.close())
    },
  }
}

function mutationFields(mutation: FrontendMutation): MutationLogFields {
  return { mutation: mutation.type, sessionId: "sessionId" in mutation ? mutation.sessionId : undefined }
}
