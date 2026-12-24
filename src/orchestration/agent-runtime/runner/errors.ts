import type { AgentRuntimeError } from "../llm/routing/runtime-errors.js"
import type { AgentFailureReason } from "../types.js"
import { CONTENT_REFUSAL_MESSAGE } from "./failure-message.js"

export function toFailureReason(error: AgentRuntimeError): AgentFailureReason {
  switch (error._tag) {
    case "ContextOverflow": return { kind: "context_overflow" }
    case "OutputOverflow": return { kind: "output_overflow" }
    case "ApiError": return { kind: "api_error", message: error.message, ...(error.copy === undefined ? {} : { copy: error.copy }), recovery: error.recovery }
    case "ModelUnavailable": return { kind: "model_unavailable", message: error.message, missing: error.missing }
    case "AllCandidatesExhausted": return {
      kind: "api_error",
      message: error.message,
      ...(error.copy === undefined ? {} : { copy: error.copy }),
      recovery: error.recovery,
      candidatesExhausted: true,
      ...(error.unserved === undefined ? {} : { unserved: error.unserved }),
      ...(error.requestFault === undefined ? {} : { requestFault: error.requestFault }),
      ...(error.heldRoutes === true ? { heldRoutes: true as const } : {}),
    }
    case "TransientDisconnect": return { kind: "transient_disconnect", message: error.message }
    case "StreamStalled": return { kind: "stream_stalled", message: error.message, attribution: error.attribution }
    case "ApiOverloaded": return { kind: "api_overloaded", message: error.message }
    case "ContentRefused":
    case "ContentFiltered": return { kind: "api_error", message: CONTENT_REFUSAL_MESSAGE, recovery: { kind: "none" }, contentRefused: true }
    case "RequestRefused": return { kind: "api_error", message: error.message, recovery: { kind: "none" } }
    case "AgentAborted": return { kind: "aborted" }
    case "ProviderAuditSettlementError": return { kind: "api_error", message: error.message, recovery: { kind: "retry" } }
    case "ThinkingStall": return { kind: "stream_stalled", message: error.message, attribution: { kind: "unattributed" } }
    // The walk resamples a repeating response and accepts its last attempt, so only a turn that settled during a
    // resampled attempt, such as one that took new input, ends on it; a later run samples again.
    case "DegenerateRepetition": return { kind: "api_error", message: error.message, recovery: { kind: "retry" } }
    // No failure kind states quota coordination, so the account that could not
    // be coordinated has to survive in the message the user reads.
    case "QuotaCoordination": return { kind: "api_error", message: `${error.provider}: ${error.message}`, recovery: { kind: "retry" } }
  }
}
