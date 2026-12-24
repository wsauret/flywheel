import { isDeepStrictEqual } from "node:util"

import type { AsyncEventAppender, AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js"
import { copyMutationEvidence } from "../../../../infra/substrate/file-mutations/mutation-evidence.js"
import { copySessionContentTree, type ReadSessionContentNode, type StageSessionContentNodes } from "../../../../infra/substrate/session-content.js"
import type { ConversationEntry } from "../conversation-entry-types.js"
import { runInTaskSlices } from "../../../../infra/process/task-scheduling.js"
import { validateRawForkBranchWork, withoutOpenToolExchangeWork } from "./conversation-tree-context.js"
import {
  ConversationTreeStorage,
  type CommittedActiveBranchCapture,
} from "./conversation-tree-storage.js"

export interface ForkConversationTreeOptions {
  readonly source: CommittedActiveBranchCapture
  /** The session whose content the source's evidence and tool state reference. */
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
  if (options.writer) await copyReferencedContent(entries, options, options.writer)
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

/** Reads the content nodes of the session that a fork copies. Each read rejects when the store serves no nodes. */
export function sessionContentNodeReader(store: AsyncEventStateReadSurface, sourceSessionId: string): ReadSessionContentNode {
  return async (sha256) => {
    if (!store.readSessionContentNode) throw new Error("This store cannot read the content that the fork copies")
    return store.readSessionContentNode(sourceSessionId, sha256)
  }
}

/** The destination session must prove the references in its own content tree. */
async function copyReferencedContent(entries: readonly ConversationEntry[], options: ForkConversationTreeOptions, writer: Pick<AsyncEventWriter, "stageSessionContentNodes">): Promise<void> {
  const read = sessionContentNodeReader(options.store, options.sourceSessionId)
  const stage: StageSessionContentNodes = (nodes) => writer.stageSessionContentNodes(options.destinationSessionId, nodes)
  const staged = new Set<string>()
  for (const entry of entries) {
    if (entry.kind !== "message") continue
    const { message } = entry
    if (message.kind === "toolResult" && message.toolState) await copySessionContentTree(message.toolState.content.root, read, stage, undefined, staged)
    if ("mutationEvidence" in message && message.mutationEvidence) await copyMutationEvidence(message.mutationEvidence, read, stage)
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
