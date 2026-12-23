/** Audited memory store writes (ARCH-LEARNING-007). The memory tool and
 *  unattended memory maintenance write through the same writer, so every
 *  write records the same evidence and recovers the same way. */

import { randomUUID } from "node:crypto"
import { dirname } from "node:path"
import type { LearningScope } from "../../../infra/definitions/learning/learning-scope.js"
import { errorMessage } from "../../../infra/diagnostics/error-message.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { requireContainedDirectory } from "../../../infra/platform/files/write-file-under.js"
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { memoryWrittenFact } from "../../../workflows/learning/memory/memory-fact-writers.js"
import type { MemoryWrittenFact } from "../../../workflows/learning/memory/memory-facts.js"
import type { SessionFactWriter } from "../../session/persistence/session-fact-writer.js"
import type { MemoryCurationApplyDeps } from "./curation/memory-curation-apply.js"
import { applyMemoryBatch, memoryStorePath, type MemoryMutationResult, type MemoryPublication, type MemoryStoreConfig } from "./memory-store.js"
import { convertMarkdownStore } from "./migrations/markdown-memory.js"
import { openPendingAudit, reconcilePendingAudits, settlePendingAudit, type PendingAudit } from "./skills/learning-journal.js"

const log = Log.create({ service: "memory-write" })

export interface MemoryWriteAudit {
  readonly writer: SessionFactWriter | undefined
  readonly pending: () => PendingAudit | undefined
}

export type AuditedMemoryWrite = (
  target: LearningScope,
  action: MemoryWrittenFact["payload"]["action"],
  apply: (beforePublish: (publication: MemoryPublication) => void) => Promise<MemoryMutationResult>,
) => Promise<{ readonly result: MemoryMutationResult; readonly audit: MemoryWriteAudit }>

/** One store write with its audit evidence. The audit fact is journalled
 *  beside the store before the bytes land, so a crash after publication loses
 *  no evidence, and anything an earlier crash left is replayed here by the
 *  next writer of the same workspace. A store whose Markdown file still cannot
 *  be converted refuses the write. */
export function auditedMemoryWrite(input: {
  readonly config: MemoryStoreConfig
  readonly origin: MemoryWrittenFact["payload"]["origin"]
  readonly projectRoot: string
  readonly writer: SessionFactWriter | undefined
  readonly reader: AsyncEventStateReadSurface | undefined
}): AuditedMemoryWrite {
  const { config, origin, projectRoot, writer, reader } = input
  return async (target, action, apply) => {
    const memoryPath = memoryStorePath(config, target)
    const storeDir = dirname(memoryPath)
    const location = config.locations[target]
    requireContainedDirectory(location.baseDir, dirname(location.relativePath))
    try {
      convertMarkdownStore(config, target)
    } catch (error) {
      return {
        result: { kind: "refused", error: `Refusing to write memory: ${errorMessage(error)}. A new store would hide the entries of that file, so nothing was changed. If the file was temporarily locked, retry in a moment; otherwise tell the user the memory file needs repair.` },
        audit: { writer, pending: () => undefined },
      }
    }
    if (writer && reader) {
      await reconcilePendingAudits({ storeDir, workspace: projectRoot, writer, reader })
    }
    let pending: PendingAudit | undefined
    const result = await apply((publication) => {
      pending = openPendingAudit({
        storeDir,
        workspace: projectRoot,
        fact: memoryWrittenFact({
          target,
          action,
          origin,
          // Identity of this one write, journalled with the fact: a replay
          // after a crash matches it against the store instead of appending
          // the same evidence twice.
          mutationId: randomUUID(),
          contentHash: publication.contentHash,
          changes: { previousContentHash: publication.previousContentHash, added: publication.added, removed: publication.removed },
        }),
        // The entry is true once the store file holds exactly this content.
        // The pre-state is carried with it, so a replay can tell a write that
        // never landed from one a later write has already moved past: the
        // first is dropped, the second keeps its evidence.
        intended: {
          kind: "file",
          path: memoryPath,
          sha256: publication.contentHash,
          previous: publication.previousContentHash,
        },
      })
    })
    return { result, audit: { writer, pending: () => pending } }
  }
}

/** Record a write's journalled audit evidence and wait for it. Returns false
 *  when the event store did not accept it, because the append failed or this
 *  runtime records nothing; the journalled fact is then replayed by the next
 *  writer of this workspace. */
export async function recordMemoryWriteEvidence(audit: MemoryWriteAudit, target: LearningScope): Promise<boolean> {
  const pending = audit.pending()
  if (!pending) return true
  if (audit.writer && await settlePendingAudit(pending, audit.writer)) return true
  log.warn("memory.written fact deferred to the audit journal", { target })
  return false
}

/** The store write of a curation apply: one audited, all-or-nothing batch.
 *  `onWritten` reports each landed batch and whether its evidence is
 *  recorded. */
export function curationBatchWrite(
  write: AuditedMemoryWrite,
  config: MemoryStoreConfig,
  onWritten: (target: LearningScope, evidenceRecorded: boolean) => void,
): MemoryCurationApplyDeps["write"] {
  return async (target, operations) => {
    const { result, audit } = await write(target, "batch", (beforePublish) => applyMemoryBatch(config, target, operations, beforePublish))
    if (result.kind === "written") onWritten(target, await recordMemoryWriteEvidence(audit, target))
    return result
  }
}
