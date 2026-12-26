import type { AgentFailureKind, AgentOutcome } from "../../../workflows/vm/host/agent-outcome.js"
import type { AgentFailureReason, AgentRunResult } from "../../agent-runtime/types.js"
import { describeAgentFailure, formatAgentFailure } from "../../agent-runtime/runner/failure-message.js"

/** Maps the runner's terminal result to workflow completion, preserving typed failures and persistence errors. */
export function workerOutcome(result: AgentRunResult): AgentOutcome {
  const terminal = result.terminal
  switch (terminal.kind) {
    case "local_persistence_error": throw new Error(formatAgentFailure(terminal), { cause: terminal.error })
    // The budget asks the agent to wrap up and never fails it (PI-AGENT-138): the attempt reads the handoff that its
    // exhaustion turn wrote, or reports a missing one, as after any other completion.
    case "completed": return { output: "completed" }
    case "budget_exhausted": return { output: "completed", budgetEnded: true }
    case "context_overflow": return { output: "context_overflow" }
    case "interrupted": return stated(terminal.kind, "Interrupted before the attempt completed")
    case "input_closed": return stated(terminal.kind, "Worker input source closed mid-run. This indicates a runtime bug: an agent's input queue must outlive its worker.")
    case "output_overflow":
    case "aborted": return described(terminal)
    case "api_error": return described(terminal, terminal.contentRefused ? undefined : terminal.message)
    // An unlisted model id is a configuration error, whose own message names the id.
    case "model_unavailable": return terminal.missing === "offering" ? stated(terminal.kind, terminal.message) : described(terminal, terminal.message)
    case "transient_disconnect":
    case "stream_stalled":
    case "api_overloaded": return described(terminal, terminal.message)
  }
}

type FailedOutcome = Extract<AgentOutcome, { output: "failed" }>

/** A failure whose whole cause is `failureMessage`. */
function stated(failureKind: AgentFailureKind, failureMessage: string): FailedOutcome {
  return { output: "failed", failureKind, failureMessage, failureDetail: failureMessage }
}

/** A failure in its plain words, with the provider's own text apart, so a
 *  person reads the cause first and the parent agent still gets every fact.
 *  `raw` is the text that classification reads. The person's next step is
 *  left out, because nobody sends a message to a failed workflow agent. */
function described(failure: Extract<AgentFailureReason, { readonly kind: AgentFailureKind }>, raw?: string): FailedOutcome {
  const { message, detail } = describeAgentFailure(failure)
  return { ...stated(failure.kind, message), ...(raw === undefined ? {} : { failureDetail: raw }), ...(detail === undefined ? {} : { providerDetail: detail }) }
}
