import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import type { ChildRunSelection } from "../../../module-contract/module-seams.js"
import { recoverProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import { heldProjection, pinHeldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import { createSubagentParentRuns, type ChildSessionRuns, type SubagentParentRunsView } from "./parent-runs.js"
import type { SubagentRunEntry } from "./subagent-run-types.js"

interface SubagentRunsCatchUp {
  /** Latest relevant local or linked-child run fact position, or zero. */
  readonly position: number
  /** The calls whose newest run, or its Resume calls, changed since this
   *  reader's previous catch-up. A new reader starts with no change: it asks
   *  `runs` for the calls it shows. */
  readonly changedToolUseIds: ReadonlySet<string>
  /** The runs of each call whose entry, session totals, or Resume calls
   *  changed since this reader's previous catch-up. */
  readonly changedRunIdsByToolUseId: ReadonlyMap<string, ReadonlySet<string>>
  readonly runs: SubagentParentRunsView
}

interface SubagentRunsByToolUseIdCursorReader {
  replay(): Promise<SubagentRunsCatchUp>
  /** Stops collecting changes for this reader. Idempotent. */
  dispose(): void
}

/** One reader of the parent's held run owner. The owner is shared, so the
 *  card summaries and the completion sweep of a parent fold its children's
 *  run facts once between them, and each reader collects only the changes
 *  after it began. */
export function createSubagentRunsByToolUseIdCursorReader(
  reader: AsyncEventStateReadSurface,
  sessionId: string,
): SubagentRunsByToolUseIdCursorReader {
  const owner = heldSubagentParentRuns(reader, sessionId)
  const feed = owner.watch()
  return {
    async replay() {
      await owner.replay()
      const { toolUseIds, runIdsByToolUseId } = feed.take()
      return { position: owner.position, changedToolUseIds: toolUseIds, changedRunIdsByToolUseId: runIdsByToolUseId, runs: owner.view }
    },
    dispose: feed.close,
  }
}

/** The parent's runs after one catch-up of its held owner. */
export async function readSubagentParentRuns(reader: AsyncEventStateReadSurface, sessionId: string): Promise<SubagentParentRunsView> {
  const owner = heldSubagentParentRuns(reader, sessionId)
  await owner.replay()
  return owner.view
}

/** The runs of each named child of `parentSessionId`: every run of a child
 *  that maps to undefined, and for the others only the selected runs. One catch-up of the parent's held owner serves every child,
 *  and it reads the pages of the named children only. */
export async function readSubagentParentReconciliationRuns(
  reader: AsyncEventStateReadSurface,
  parentSessionId: string,
  children: ReadonlyMap<string, ChildRunSelection | undefined>,
): Promise<ReadonlyMap<string, ChildSessionRuns>> {
  const owner = heldSubagentParentRuns(reader, parentSessionId)
  return recoverProjectionPages(async () => {
    await owner.replay()
    return new Map([...children].map(([childSessionId, selection]) => [childSessionId, owner.childRuns(childSessionId, selection)]))
  })
}

/** The parent's run owner. While an owner of the parent holds it
 *  (`holdSubagentParentRuns`), the registry keeps it through churn of its
 *  family. A dropped owner opens its pages again where the reader has a fold
 *  cache, and otherwise folds every child's runs again. */
function heldSubagentParentRuns(reader: AsyncEventStateReadSurface, sessionId: string) {
  return heldProjection(reader, `subagent-parent-runs:${sessionId}`, () => createSubagentParentRuns(reader, sessionId, true))
}

/** Keeps the run owner of `parentSessionId` held until the returned release,
 *  which is idempotent. The registry keeps the one owner of the key, so the
 *  readers that already hold it, such as an open transcript's tool
 *  summaries, keep folding the same instance as the parent's sweeps. */
export function holdSubagentParentRuns(reader: AsyncEventStateReadSurface, parentSessionId: string): () => void {
  return pinHeldProjection(reader, `subagent-parent-runs:${parentSessionId}`)
}

/** One fresh fold of a parent's runs by call, apart from the held owner. */
export async function readSubagentRunsByToolUseId(
  reader: AsyncEventStateReadSurface,
  sessionId: string,
): Promise<ReadonlyMap<string, SubagentRunEntry>> {
  const owner = createSubagentParentRuns(reader, sessionId, false)
  await owner.replay()
  return new Map([...owner.view.calls()].flatMap((toolUseId) => {
    const run = owner.view.call(toolUseId)
    return run ? [[toolUseId, run] as const] : []
  }))
}
