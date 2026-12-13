import type { MutationEvidence } from "../../../../infra/substrate/file-mutations/mutation-evidence.js"
import type { AgentFailureDisplay, AnyBlock, SystemWatch, WatchCommand } from "../../../../infra/substrate/events/output-blocks.js"
import { advanceWatchCommand } from "../../../../infra/substrate/output/projector/structured-output-state.js"
import type { ToolResultAction } from "../../../../infra/substrate/events/tool-result-action.js"
import type { ToolOutcome } from "../../../../infra/substrate/runtime-facts/tool-outcome.js"

/** Display meta a completed tool's `tool.result.recorded` fact carried.
 *  Edit/replace diffs and filetypes live in the result `details`, not in the
 *  tool_use input the chat tree persists, so derived-history projections read
 *  this map to render the same diffs the live stream did. */
export interface ToolResultDisplayMeta {
  /** Terminal outcome from the real execution result. Deferred acknowledgements
   * in the conversation tree are not terminal evidence. */
  readonly terminalOutcome?: ToolOutcome
  /** Full user-facing result body, independent of model-context budgeting. */
  readonly displayContent?: string
  readonly diff?: string
  readonly filetype?: string
  readonly exitCode?: number
  readonly background?: boolean
  readonly executionOutput?: string
  readonly resultAction?: ToolResultAction
  readonly agentFailure?: AgentFailureDisplay
  /** Canonical artifact of the durable mutation the tool published, from its
   *  result or, for a mutating command that settled later, its settled record. */
  readonly mutationEvidence?: MutationEvidence
  /** The display name of the session the call addressed, whatever its outcome. */
  readonly targetName?: string
  /** The line of an ok result whose work now waits, such as a held message:
   *  its row settles as waiting with this line. */
  readonly statusMessage?: string
  /** The call read a short-form tool's contract (PI-AGENT-131). */
  readonly contractRead?: true
  /** When the background command the call started ended, from its settled
   *  background index record. */
  readonly endedAt?: number
  readonly watchCommand?: WatchCommand
}

/** The conversation owns deliveries, the command facts own identities. Fold
 *  deliveries as entries arrive, then join only calls on the selected branch.
 *  A page can read either side without reading the other. */
export class WatchDeliveries {
  private readonly progress = new Map<string, WatchCommand>()
  private readonly counts = new Map<string, number>()

  add(id: string, watch: SystemWatch, message: string): void {
    const { processId } = watch
    const next = advanceWatchCommand(this.progress.get(processId) ?? { processId, lineCount: 0 }, watch, message)
    this.progress.set(processId, next)
    this.counts.set(id, next.lineCount)
  }

  snapshot(records: ReadonlyMap<string, WatchCommand>, hasCall: (id: string) => boolean) {
    const commands = new Map<string, WatchCommand>()
    const calls = new Map<string, string>()
    const pending: string[] = []
    for (const [id, record] of records) {
      if (!hasCall(id)) continue
      calls.set(record.processId, id)
      const delivery = this.progress.get(record.processId)
      commands.set(id, { ...record, ...delivery })
      if (delivery?.outcome === undefined) pending.push(id)
    }
    const decorate = (block: AnyBlock): AnyBlock => {
      if (block.kind === "tool") {
        const watchCommand = commands.get(block.id)
        if (watchCommand) return { ...block, watchCommand }
      }
      if (block.kind === "system" && block.watch) {
        const toolUseId = calls.get(block.watch.processId)
        if (toolUseId) return { ...block, watch: { ...block.watch, toolUseId, lineCount: this.counts.get(block.id) } }
      }
      return block
    }
    return { pending, decorate }
  }
}
