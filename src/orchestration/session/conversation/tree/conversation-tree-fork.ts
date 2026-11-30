import { isDeepStrictEqual } from "node:util"

import type { AsyncEventAppender, AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import { copyMutationEvidence } from "../../../../infra/substrate/file-mutations/mutation-evidence.js"
import type { ConversationEntry } from "../conversation-entry-types.js"
import { runInTaskSlices } from "../../../../infra/process/task-scheduling.js"
import { validateRawForkBranchWork, withoutOpenToolExchangeWork } from "./conversation-tree-context.js"
import {
  ConversationTreeStorage,
  type CommittedActiveBranchCapture,
} from "./conversation-tree-storage.js"

export interface ForkConversationTreeOptions {
  readonly source: CommittedActiveBranchCapture
  /** The session whose content the source's mutation evidence references. */
  readonly sourceSessionId: string
  readonly destinationConversationId: string
  readonly destinationSessionId: string
  readonly store: AsyncEventStateReadSurface
  readonly writer?: AsyncEventAppender & Pick<AsyncEventWriter, "stageSessionContentNodes">
  readonly now?: () => string
}

export interface ConversationForkPublication {
  readonly sourcePrefixPosition: number
  readonly entryCount: number
  readonly rootEntryId: string
  readonly leafEntryId: string
}

/** Copy one validated committed branch, without a tool exchange still open
 * at its end, into a private destination aggregate. This function does not
 * publish session metadata or a fork relationship. */
export async function forkConversationTree(options: ForkConversationTreeOptions): Promise<ConversationForkPublication> {
  if (options.source.degraded) throw new Error("Cannot fork a degraded conversation branch")
  const { entries, sourceMessages } = await runInTaskSlices("conversation:fork-validate", (function* () {
    const kept = yield* withoutOpenToolExchangeWork(options.source.entries)
    return { entries: kept, sourceMessages: yield* validateRawForkBranchWork(kept) }
  })())
  if (entries.length === 0) throw new Error("Cannot fork an empty conversation branch")

  const rootEntryId = entries[0]?.id ?? null
  const leafEntryId = entries.at(-1)?.id ?? null
  const destinationOptions = {
    conversationId: options.destinationConversationId,
    sessionId: options.destinationSessionId,
    store: options.store,
    ...(options.writer ? { writer: options.writer } : {}),
    ...(options.now ? { now: options.now } : {}),
  }
  if (options.writer) await copyEvidence(entries, options, options.writer)
  const destination = await ConversationTreeStorage.create(destinationOptions)
  try {
    const outcome = await destination.appendEntries(entries)
    if (outcome.kind !== "committed") {
      throw new Error("Destination conversation branch append was not committed", { cause: outcome.cause })
    }
  } finally {
    destination.dispose()
  }

  const reopened = await ConversationTreeStorage.open(destinationOptions)
  try {
    const capture = await reopened.captureInput()
    const matches = await runInTaskSlices("conversation:fork-verify", (function* () {
      const copied = yield* reopened.committedActiveBranchWork(capture)
      const copiedMessages = yield* validateRawForkBranchWork(copied.entries)
      return !copied.degraded
        && copied.rootEntryId === rootEntryId
        && copied.leafEntryId === leafEntryId
        && (yield* sameItemsWork(copied.entries, entries))
        && (yield* sameItemsWork(copiedMessages, sourceMessages))
    })())
    if (!matches) throw new Error("Destination conversation branch failed strict copy validation")
  } finally {
    reopened.dispose()
  }

  if (rootEntryId === null || leafEntryId === null) throw new Error("Forked conversation branch has no publication boundary")
  return {
    sourcePrefixPosition: options.source.foldedPosition,
    entryCount: entries.length,
    rootEntryId,
    leafEntryId,
  }
}

/** Copies the content that the entries' mutation evidence references into
 *  the destination session, which proves each such entry on append. */
async function copyEvidence(entries: readonly ConversationEntry[], options: ForkConversationTreeOptions, writer: Pick<AsyncEventWriter, "stageSessionContentNodes">): Promise<void> {
  const readNode = options.store.readSessionContentNode
  for (const entry of entries) {
    const evidence = entry.kind === "message" && "mutationEvidence" in entry.message ? entry.message.mutationEvidence : undefined
    if (evidence === undefined) continue
    if (!readNode) throw new Error("This store cannot read the change evidence that the fork copies")
    await copyMutationEvidence(evidence,
      (sha256) => readNode.call(options.store, options.sourceSessionId, sha256),
      (nodes) => writer.stageSessionContentNodes(options.destinationSessionId, nodes))
  }
}

/** Deep-compare two histories one item at a time, so a long branch yields between entries. */
function* sameItemsWork<T>(left: readonly T[], right: readonly T[]): Generator<void, boolean> {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    yield
    if (!isDeepStrictEqual(left[index], right[index])) return false
  }
  return true
}
