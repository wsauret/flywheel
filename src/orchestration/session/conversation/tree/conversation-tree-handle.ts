import { ConversationTreeStorage } from "./conversation-tree-storage.js";
import { ConversationTree } from "./conversation-tree.js";
import { isSessionOwnerGone } from "../../pid-lock.js";
import type { ConversationTreeTranscriptEntry } from "../conversation-projection.js";
import type { ProjectStateDir } from "../../../../infra/platform/files/project-state-directory.js";
import type { AsyncEventStateReadSurface, AsyncEventWriter } from "../../../../infra/substrate/store/event-store-types.js";
import type { ConversationEntry } from "../conversation-entry-types.js";
import { abandonedExchangeResults } from "./conversation-history-correction.js";

interface OpenConversationTreeOptions {
  /** Aggregate key for the conversation tree (`conversation:<conversationId>`). */
  conversationId: string;
  /** Owning session id, denormalized onto the event row's `session_id` column so
   *  `events:search --session <sessionId>` surfaces every tree a session owns. */
  sessionId: string;
  /** The workflow whose agent this conversation is (`StorageOptions.workflowId`). */
  workflowId?: string;
  now?: () => string;
  /** Borrowed owner-supplied store; the handle never closes it. */
  store: AsyncEventStateReadSurface;
  writer?: AsyncEventWriter;
}

export async function createConversationTree(options: OpenConversationTreeOptions): Promise<ConversationTree> {
  const storage = await ConversationTreeStorage.create(options);
  return new ConversationTree(storage);
}


/** Open a conversation tree, returning null when no tree has been written yet
 *  for this conversationId. Corruption (malformed event payloads, schema
 *  mismatches) propagates as an exception. */
export async function tryOpenConversationTree(options: OpenConversationTreeOptions): Promise<ConversationTree | null> {
  const storage = await ConversationTreeStorage.tryOpen(options);
  return storage ? new ConversationTree(storage) : null;
}


/** Read the selected branch for transcript display, including safe degraded notices. */
export async function readTranscript(options: Omit<OpenConversationTreeOptions, "writer">): Promise<ConversationTreeTranscriptEntry[] | null> {
  const tree = await tryOpenConversationTree(options);
  if (!tree) return null;
  try {
    return await tree.getTranscript();
  } finally {
    tree.dispose();
  }
}

/** Reconcile the branch, then read it. The name carries Reconciled
 *  deliberately: unlike a plain read, this call may append a fact - a tool
 *  result the crashed turn never recorded - before returning. */
export async function readReconciledBranch(
  options: OpenConversationTreeOptions & { writer: AsyncEventWriter; stateDir: ProjectStateDir; protectedToolUseIds?: ReadonlySet<string> },
): Promise<ConversationEntry[] | null> {
  const tree = await tryOpenConversationTree(options);
  if (!tree) return null;
  try {
    await reconcileConversationTree(tree, options);
    return await tree.getBranch();
  } finally {
    tree.dispose();
  }
}

/** Reconcile crash-surviving entries and read the degraded-aware transcript from
 *  the same refreshed storage handle. The handle is disposed exactly once. */
export async function readReconciledTranscript(
  options: OpenConversationTreeOptions & { writer: AsyncEventWriter; stateDir: ProjectStateDir; protectedToolUseIds?: ReadonlySet<string> },
): Promise<ConversationTreeTranscriptEntry[] | null> {
  const tree = await tryOpenConversationTree(options);
  if (!tree) return null;
  try {
    await reconcileConversationTree(tree, options);
    return await tree.getTranscript();
  } finally {
    tree.dispose();
  }
}

async function reconcileConversationTree(
  tree: ConversationTree,
  options: { readonly sessionId: string; readonly stateDir: ProjectStateDir; readonly protectedToolUseIds?: ReadonlySet<string> },
): Promise<void> {
  if (!isSessionOwnerGone(options.sessionId, options.stateDir)) return;
  // An interrupted turn is reported at context-build time from the facts its
  // actions already wrote, so reconciliation no longer promotes a chain into
  // the branch. Deriving instead of adopting is what removes the cross-process
  // adoption race this function used to arbitrate.
  await persistDanglingToolResults(tree, options.protectedToolUseIds);
}


/** Closes the open exchange that an ended owner left at the end of the
 *  branch, once, with the results that the history owner decides
 *  (`abandonedExchangeResults`), and returns how many calls it closed. Runs
 *  only when the owning process is proven gone, or the owner's run is proven
 *  ended: a live owner's in-flight results must not be raced
 *  (ARCH-SESSIONS-054). */
export async function persistDanglingToolResults(tree: ConversationTree, protectedToolUseIds?: ReadonlySet<string>): Promise<number> {
  const results = abandonedExchangeResults(await tree.getBranchTail(), protectedToolUseIds);
  if (results.length === 0) return 0;
  const outcome = await tree.appendMessages(results);
  // A concurrent ownerless reader may have closed it first; re-read and
  // require the exchange to be closed before treating the race as benign.
  if (outcome.kind === "notCommitted" && abandonedExchangeResults(await tree.getBranchTail(), protectedToolUseIds).length > 0) throw outcome.cause;
  return results.length;
}

export async function durableBranchHasUserMessage(options: OpenConversationTreeOptions): Promise<boolean> {
  const tree = await tryOpenConversationTree(options);
  if (!tree) return false;
  try {
    return tree.branchHasUserMessage();
  } finally {
    tree.dispose();
  }
}
