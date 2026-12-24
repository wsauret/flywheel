import type { AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js"
import type { ChildRunSelection } from "../../../module-contract/module-seams.js"
import { recoverProjectionPages } from "../../../../infra/substrate/projection/projection-pages.js"
import { heldProjection, pinHeldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import { readForkSources } from "../../../session/metadata/catalog/session-fork-summary.js"
import { createSubagentParentRuns, parentRunsKey, type ChildSessionRuns, type SubagentParentRunsView } from "./parent-runs.js"
import type { SubagentRunEntry } from "./subagent-run-types.js"

type ParentRuns = ReturnType<typeof createSubagentParentRuns>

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
  /** The runs of the session's own calls and, in a forked chat, of the calls
   *  that it copied (`withCopiedRuns`). */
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
 *  after it began. In a forked chat it also shows the runs of the copied
 *  calls. Its first replay finds the chats that made them, once, and folds
 *  their runs through the fork point, which no later fact changes. */
export function createSubagentRunsByToolUseIdCursorReader(
  reader: AsyncEventStateReadSurface,
  sessionId: string,
): SubagentRunsByToolUseIdCursorReader {
  const owner = heldSubagentParentRuns(reader, sessionId)
  const feed = owner.watch()
  let copied: Promise<readonly ParentRuns[]> | undefined
  async function openCopied(): Promise<readonly ParentRuns[]> {
    try {
      return (await readForkSources(sessionId, reader)).map((source) => heldSubagentParentRuns(reader, source.sessionId, source.through))
    } catch (error) {
      // The next replay reads the sources again.
      copied = undefined
      throw error
    }
  }
  return {
    async replay() {
      copied ??= openCopied()
      const [sources] = await Promise.all([copied, owner.replay()])
      await Promise.all(sources.map((source) => source.replay()))
      const { toolUseIds, runIdsByToolUseId } = feed.take()
      return { position: owner.position, changedToolUseIds: toolUseIds, changedRunIdsByToolUseId: runIdsByToolUseId, runs: withCopiedRuns(owner.view, sources) }
    },
    dispose: feed.close,
  }
}

/** `own`, the runs of a forked chat's own calls, with the runs of the calls
 *  that it copied from `sources`, nearest source first. Only lookups and the
 *  list of calls reach the sources. The sets that find work to supervise
 *  (`liveCalls`, `pausedRuns`, `callsOf`) stay the chat's own, because a fork
 *  controls no child of its source (ARCH-SESSIONS-013). A lookup reads each
 *  source's newest view: its content never changes, and a source whose pages
 *  failed folds them again. */
function withCopiedRuns(own: SubagentParentRunsView, sources: readonly ParentRuns[]): SubagentParentRunsView {
  if (sources.length === 0) return own
  const find = <T>(read: (runs: SubagentParentRunsView) => T | undefined): T | undefined => {
    const found = read(own)
    if (found !== undefined) return found
    for (const source of sources) {
      const copied = read(source.view)
      if (copied !== undefined) return copied
    }
    return undefined
  }
  return {
    ...own,
    call: (toolUseId) => find((runs) => runs.call(toolUseId)),
    callRunIds: (toolUseId) => find((runs) => runs.call(toolUseId) && runs.callRunIds(toolUseId)) ?? [],
    run: (childRunId) => find((runs) => runs.run(childRunId)),
    sessionTotals: (childRunId) => find((runs) => runs.sessionTotals(childRunId)),
    resumesOf: (childRunId) => find((runs) => runs.run(childRunId) && runs.resumesOf(childRunId)) ?? [],
    sessionCalls: (childSessionId) => find((runs) => {
      const calls = runs.sessionCalls(childSessionId)
      return calls.first === undefined ? undefined : calls
    }) ?? {},
    * calls() {
      for (const source of sources.toReversed()) yield* source.view.calls()
      yield* own.calls()
    },
    callCount: () => sources.reduce((count, source) => count + source.view.callCount(), own.callCount()),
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
 *  cache, and otherwise folds every child's runs again. With `through`, the
 *  owner of the runs that a chat forked at that position copied. */
function heldSubagentParentRuns(reader: AsyncEventStateReadSurface, sessionId: string, through?: number): ParentRuns {
  return heldProjection(reader, parentRunsKey(sessionId, through), () => createSubagentParentRuns(reader, sessionId, true, through))
}

/** Keeps the run owner of `parentSessionId` held until the returned release,
 *  which is idempotent. The registry keeps the one owner of the key, so the
 *  readers that already hold it, such as an open transcript's tool
 *  summaries, keep folding the same instance as the parent's sweeps. */
export function holdSubagentParentRuns(reader: AsyncEventStateReadSurface, parentSessionId: string): () => void {
  return pinHeldProjection(reader, parentRunsKey(parentSessionId))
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
