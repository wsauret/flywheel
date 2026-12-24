import { Log } from "../../../infra/diagnostics/log.js"
import type { PausedBy } from "../../../infra/substrate/events/output-blocks.js"
import { interruptsRun } from "../../../workflows/run/run-facts.js"
import { addressReachesAgent, type AddressedAgent } from "../../../workflows/context-bundle/context-facts.js"
import { addressesWholeWorkflow, type WorkflowDeliveryAddress } from "../../session/conversation/addressed-workflow-messages.js"
import { nextRunCut, type WorkflowRunCut } from "../../session/metadata/workflow-run-record.js"

const log = Log.create({ service: "workflow-run-cut" })

type RunCut = WorkflowRunCut<PausedBy>

/** The one live value of a run's cut, which `workflow.run.cut.updated`
 *  copies. Each change applies at once and makes no store read, so an
 *  Interrupt holds the run's starts before anything waits; `saved` then
 *  resolves once every change is stored. While the cut is set, no agent that
 *  never ran starts (ARCH-WORKFLOWS-038). Only a hand-back of the whole
 *  workflow ends it. */
export interface WorkflowRunCutOwner {
  readonly cut: RunCut | null
  /** The recorded cut that a new runner of the run starts with. A cut of the
   *  whole run covers the agents that ran before, because the runtime can
   *  end after it saves the run's cut and before each agent saves its own.
   *  Once narrowed, only each agent's own record says whether it is cut. */
  restore(recorded: RunCut): void
  /** Interrupts the whole run. False when an equal or stronger cut of the
   *  whole run stands already. */
  interrupt(by: PausedBy): boolean
  /** Hands back what `address` reaches: the whole workflow ends the cut, and
   *  single agents or items narrow it. */
  handBack(address: WorkflowDeliveryAddress): void
  /** The cut that `agent` opens with: it ran before, or its start was
   *  committing, when the run was interrupted, and no hand-back reached it. */
  covering(agent: AddressedAgent): RunCut | undefined
  /** Resolves once the store holds the live value. A failed save rejects,
   *  and the next call tries it again. */
  saved(): Promise<void>
  /** Whether the store does not hold the live value yet. */
  readonly saving: boolean
}

export function createWorkflowRunCut(input: {
  readonly sessionId: string
  readonly save: (cut: RunCut | null) => Promise<void>
  /** The cut changed, or the store now holds it. */
  readonly onChange: () => void
  /** How many agents of the run, as its plan names them now, have not started. */
  readonly unstartedAgents: () => number
}): WorkflowRunCutOwner {
  let cut: RunCut | null = null
  // The interrupt that agents open with, and the hand-backs since it.
  let coverage: { readonly cut: RunCut; readonly handedBack: WorkflowDeliveryAddress[] } | null = null
  // Every change in order: the record's own fold keeps a stronger author, so
  // it must see the release between two cuts.
  const unsaved: (RunCut | null)[] = []
  let saving: Promise<void> = Promise.resolve()

  function change(next: RunCut | null): boolean {
    if (next === cut) return false
    cut = next
    unsaved.push(next)
    log.info(next === null ? "a workflow's hold on new agents ended" : next.scope === undefined ? "an interrupt holds a workflow's new agents" : "single agents continue while the workflow stays held", { sessionId: input.sessionId, by: next?.by, unstartedAgents: input.unstartedAgents() })
    input.onChange()
    return true
  }
  async function drain(): Promise<void> {
    for (let next = unsaved[0]; next !== undefined; next = unsaved[0]) {
      await input.save(next)
      unsaved.shift()
    }
    input.onChange()
  }

  return {
    get cut() { return cut },
    restore(recorded) {
      cut = recorded
      if (interruptsRun(recorded)) coverage = { cut: recorded, handedBack: [] }
      input.onChange()
    },
    interrupt(by) {
      const next = nextRunCut<PausedBy>(cut, { by, timestamp: Date.now() })
      if (next === null || next === cut) return false
      coverage = { cut: next, handedBack: [] }
      return change(next)
    },
    handBack(address) {
      if (cut === null) return
      if (addressesWholeWorkflow(address)) {
        coverage = null
        change(null)
        return
      }
      coverage?.handedBack.push(address)
      if (cut.scope === undefined) change({ ...cut, scope: "unstarted" })
    },
    covering: (agent) => coverage === null || coverage.handedBack.some(({ addressedTo }) => addressReachesAgent(addressedTo, agent)) ? undefined : coverage.cut,
    get saving() { return unsaved.length > 0 },
    saved() {
      if (unsaved.length === 0) return saving
      saving = saving.catch(() => {}).then(drain)
      return saving
    },
  }
}

/** The nodes of `tree` that an Interrupt of the whole run keeps from their
 *  start: work that did not start, or a repeat that can open another round.
 *  Undefined for a run whose tree is not read yet, which has all its work
 *  left. */
export function unstartedWork(tree: { readonly nodes: readonly { readonly id: string; readonly kind: string; readonly disposition: string }[] } | undefined, started: ReadonlySet<string>): readonly { readonly kind: string }[] | undefined {
  return tree?.nodes.filter(({ id, kind, disposition }) => !started.has(id)
    && (disposition === "pending" || disposition === "conditional" || (kind === "repeat" && disposition === "running")))
}
