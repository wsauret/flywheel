import { CorruptEventRowError, type AsyncEventStateReadSurface, type StoredFact } from "../../infra/substrate/store/event-store-types.js"
import type { WorkflowRecoveryDegradationReason } from "../control-facts/family.js"
import { workflowAggregateId } from "../run/run-facts.js"
import { WORKFLOW_ROOT_FACT_TYPES, workflowFamilyBoundary } from "../control-facts/workflow-root.js"
import { parseWorkflowContextFact, WORKFLOW_CONTEXT_FACT_TYPES, type WorkflowContextFact } from "./context-facts.js"
import { isOneOf } from "../../infra/guards/is-one-of.js"

type Seed = Extract<WorkflowContextFact, { type: "context.input.seeded" }>
type Recorded = Exclude<WorkflowContextFact, { type: "context.input.seeded" }>
export interface RecoveredWorkflowContext {
  readonly seed: { readonly fact: Seed; readonly timestamp: number } | null
  /** Handoff entries and request addenda in one recorded order. The context
   *  places a branch addendum that a join promotes at the join entry's
   *  position, so recovery keeps entries and addenda interleaved as they
   *  were recorded. */
  readonly records: readonly { readonly fact: Recorded; readonly timestamp: number }[]
  readonly reasons: readonly WorkflowRecoveryDegradationReason[]
}

const CONTEXT_FACT_TYPES: ReadonlySet<string> = new Set(WORKFLOW_CONTEXT_FACT_TYPES)

/** Reads the original input in the current recoverable epoch without publishing recovery. */
export async function readWorkflowInputSeed(reader: AsyncEventStateReadSurface, sessionId: string): Promise<string | null> {
  const { facts } = await reader.readSlice({
    aggregateId: workflowAggregateId(sessionId),
    types: [...WORKFLOW_ROOT_FACT_TYPES, "context.input.seeded"],
  }, true)
  const context = recoverWorkflowContext(facts)
  return context.seed?.fact.payload.userRequest ?? null
}

/** Recover context in its current epoch without changing historical bytes.
 * Valid initialization
 * preserves its preceding input seed; malformed and unsupported roots fence. */
export function recoverWorkflowContext(events: readonly (StoredFact | CorruptEventRowError)[]): RecoveredWorkflowContext {
  let start = 0
  for (let index = events.length - 1; index >= 0; index -= 1) {
    // SAFETY: The reverse loop bounds index within this unchanged event array.
    const event = events[index]!
    const type = event instanceof CorruptEventRowError ? event.row.type : event.type
    if (!isOneOf(WORKFLOW_ROOT_FACT_TYPES, type)) continue
    try {
      if (workflowFamilyBoundary([event]) === null) continue
    } catch {
      // An unreadable root still fences context, but readable later facts can survive.
    }
    start = index + 1
    break
  }
  let seed: RecoveredWorkflowContext["seed"] = null
  const records: Array<{ fact: Recorded; timestamp: number }> = []
  const reasons: WorkflowRecoveryDegradationReason[] = []
  for (const event of events.slice(start)) {
    const envelope = event instanceof CorruptEventRowError ? event.row : event
    if (!CONTEXT_FACT_TYPES.has(envelope.type)) continue
    try {
      // oxlint-disable-next-line no-throw-literal -- CorruptEventRowError extends Error and retains the damaged row evidence.
      if (event instanceof CorruptEventRowError) throw event
      const fact = parseWorkflowContextFact({ type: event.type, version: event.version, actor: event.actor, payload: event.payload })
      if (fact.type === "context.input.seeded") seed = { fact, timestamp: event.timestamp }
      else records.push({ fact, timestamp: event.timestamp })
    } catch {
      reasons.push({ kind: "malformed_fact", seq: envelope.seq })
    }
  }
  return { seed, records, reasons }
}
