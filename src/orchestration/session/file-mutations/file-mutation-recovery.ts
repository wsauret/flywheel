import { isAbsolute, parse, relative, sep } from "node:path"
import { InFlightSwapConflictError, type AsyncEventStateReadSurface, type GuardedAppendResult, type GuardedEventStoreAppend } from "../../../infra/substrate/store/event-store-types.js"
import { Log } from "../../../infra/diagnostics/log.js"
import { ContainedFileTooLargeError } from "../../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js"
import type { ProjectStateDir } from "../../../infra/platform/files/project-state-directory.js"
import { withMutationQueueKeys } from "../../../infra/process/locks/file-mutation-queue.js"
import { readFileSnapshotUnder } from "../../../infra/platform/files/write-file-under.js"
import { FILE_MUTATION_IN_FLIGHT_KIND, fileMutationSettledFact, type FileMutationOutcome } from "./file-mutation-fact-writers.js"
import {
  operationCellSwap,
  parseFileMutationOperationHeader,
  readFileMutationOperation,
  snapshotToFileObjectProof,
  type FileMutationOperationCell,
  type FileMutationOperationItem,
  type FileObjectProof,
  type FilePreconditionProof,
} from "./file-mutation-operation.js"
import { isSessionOwnerGone } from "../pid-lock.js"

const RECONCILE_ATTEMPTS = 4
const log = Log.create({ service: "file-mutation-recovery" })

interface PendingOperationCell {
  readonly key: string
  readonly raw: string
  readonly cell: FileMutationOperationCell
}

export interface PendingFileMutations {
  readonly operations: readonly PendingOperationCell[]
  readonly unreadableCells: readonly { readonly key: string; readonly reason: string }[]
}

export interface FileMutationRecoveryWriter {
  appendBatchGuarded(events: readonly GuardedEventStoreAppend[]): Promise<GuardedAppendResult>
}

export class FileMutationRecoveryError extends Error {
  override readonly name = "FileMutationRecoveryError"

  constructor(readonly mutationId: string, readonly path: string, detail: string) {
    super(`Cannot safely reconcile file mutation ${mutationId} at ${path}: ${detail}`)
  }
}

export interface WorkspaceFileMutationRecoveryResult {
  readonly sessionId: string
  readonly failures: readonly FileMutationRecoveryError[]
}

/** Reads the operation cells of a session strictly. An unreadable cell stays intact and is reported. */
export async function loadSessionPendingFileMutations(store: AsyncEventStateReadSurface, sessionId: string): Promise<PendingFileMutations> {
  const operations: PendingOperationCell[] = []
  const unreadableCells: { key: string; reason: string }[] = []
  for (const row of await store.readInFlight(sessionId, FILE_MUTATION_IN_FLIGHT_KIND)) {
    try {
      operations.push({ key: row.key, raw: row.raw, cell: await loadOperation(store, sessionId, row.payload) })
    } catch (error) {
      unreadableCells.push({ key: row.key, reason: errorMessage(error) })
      log.warn("unreadable in-flight file mutation skipped", { sessionId, key: row.key, error: errorMessage(error) })
    }
  }
  return { operations, unreadableCells }
}

/** Settles only the attempted item in each operation, without attributing an
 * unproven publication. Retirement drops the untouched suffix. */
export async function reconcilePendingFileMutations(options: {
  sessionId: string
  store: AsyncEventStateReadSurface
  writer: FileMutationRecoveryWriter
  initial?: PendingFileMutations
}): Promise<readonly FileMutationRecoveryError[]> {
  const initial = options.initial ?? await loadSessionPendingFileMutations(options.store, options.sessionId)
  const failures: FileMutationRecoveryError[] = initial.unreadableCells.map(row =>
    new FileMutationRecoveryError(row.key.slice(0, 128), "unknown", "Flywheel could not inspect this pending file operation. Its recovery record was kept; no remaining files were published."))
  for (const operation of initial.operations) {
    const item = currentOperationItem(operation.cell)
    try {
      await reconcileOperation(options, operation)
    } catch (error) {
      failures.push(recoveryError(item.evidence.mutationId, item.evidence.path, error))
    }
  }
  return failures
}

export async function reconcileWorkspacePendingFileMutations(options: {
  stateDir: ProjectStateDir
  store: AsyncEventStateReadSurface
  writer: FileMutationRecoveryWriter
}): Promise<readonly WorkspaceFileMutationRecoveryResult[]> {
  const results: WorkspaceFileMutationRecoveryResult[] = []
  for (const sessionId of (await options.store.sessionsWithInFlight(FILE_MUTATION_IN_FLIGHT_KIND)).toSorted()) {
    if (!isSessionOwnerGone(sessionId, options.stateDir)) continue
    if (await options.store.readLatestPayloadByAggregateAndType(`session:${sessionId}`, "session.deleted") !== null) continue
    results.push({ sessionId, failures: await reconcilePendingFileMutations({ sessionId, store: options.store, writer: options.writer }) })
  }
  return results
}

async function reconcileOperation(
  options: { sessionId: string; store: AsyncEventStateReadSurface; writer: FileMutationRecoveryWriter },
  initial: PendingOperationCell,
): Promise<void> {
  const aggregateId = `session:${options.sessionId}`
  let pending = initial
  for (let attempt = 1; attempt <= RECONCILE_ATTEMPTS; attempt += 1) {
    const { key, raw, cell } = pending
    try {
      const reconciled = await withMutationQueueKeys(cell.items.slice(cell.cursor).map(item => item.evidence.path), async () => {
        const current = (await options.store.readInFlight(options.sessionId, FILE_MUTATION_IN_FLIGHT_KIND)).find(candidate => candidate.key === key)
        if (!current) return true
        // A publisher can advance the cell while recovery waits. New evidence needs its own queue set.
        if (current.raw !== raw) return false
        const item = currentOperationItem(cell)
        const outcome = classifyOperationItem(item)
        const result = await options.writer.appendBatchGuarded([{
          ...fileMutationSettledFact(item.evidence.mutationId, outcome),
          aggregateId,
          sessionId: options.sessionId,
          timestamp: Date.now(),
          expectedSeq: await options.store.aggregateSeq(aggregateId) + 1,
          inFlight: [operationCellSwap(key, current.raw, null)],
        }])
        if (result.kind === "stored" && outcome === "indeterminate") {
          log.warn("file mutation recovery settled an indeterminate outcome; no change was attributed", {
            sessionId: options.sessionId, mutationId: item.evidence.mutationId,
          })
        }
        return result.kind === "stored"
      })
      if (reconciled) return
    } catch (error) {
      if (!(error instanceof InFlightSwapConflictError)) throw error
    }
    const row = (await options.store.readInFlight(options.sessionId, FILE_MUTATION_IN_FLIGHT_KIND)).find(candidate => candidate.key === key)
    if (!row) return
    pending = { key, raw: row.raw, cell: await loadOperation(options.store, options.sessionId, row.payload) }
  }
  throw new FileMutationRecoveryError(initial.key, "unknown", "operation cell stayed contended")
}

function currentOperationItem(cell: FileMutationOperationCell): FileMutationOperationItem {
  const item = cell.items[cell.cursor]
  if (!item) throw new Error("File mutation operation cursor has no current item")
  return item
}

async function loadOperation(store: AsyncEventStateReadSurface, sessionId: string, payload: unknown): Promise<FileMutationOperationCell> {
  const header = parseFileMutationOperationHeader(payload)
  const read = store.readSessionContentNode?.bind(store)
  if (!read) throw new Error("File mutation plan reader is unavailable")
  return readFileMutationOperation(header, hash => read(sessionId, hash))
}

function classifyOperationItem(item: FileMutationOperationItem): FileMutationOutcome {
  const observed = observe(item.evidence.path, proofBytes(item.precondition))
  if (!matchesPrecondition(observed, item.precondition)) return "indeterminate"
  if (observed.kind === "absent" && item.mayCreateMissingParents) return "indeterminate"
  return "not_applied"
}

type ObservedFile = { readonly kind: "absent" | "too_large" } | FileObjectProof

function observe(targetPath: string, maxBytes: number): ObservedFile {
  if (!isAbsolute(targetPath)) throw new Error("target path is not absolute")
  const root = parse(targetPath).root
  const relativePath = relative(root, targetPath).split(sep).join("/")
  try {
    const snapshot = readFileSnapshotUnder(root, relativePath, { maxBytes, noFollowBase: true })
    return snapshot ? snapshotToFileObjectProof(snapshot) : { kind: "absent" }
  } catch (error) {
    if (error instanceof ContainedFileTooLargeError) return { kind: "too_large" }
    throw error
  }
}

function matchesPrecondition(observed: ObservedFile, expected: FilePreconditionProof): boolean {
  return expected.kind === "absent"
    ? observed.kind === "absent"
    : observed.kind === "file" && sameObjectProof(observed, expected)
}

function sameObjectProof(left: FileObjectProof, right: FileObjectProof): boolean {
  return left.identity === right.identity && left.bytes === right.bytes && left.sha256 === right.sha256
    && left.linkCount === right.linkCount && left.executable === right.executable && sameAccess(left.access, right.access)
}

function sameAccess(left: FileObjectProof["access"], right: FileObjectProof["access"]): boolean {
  return left.kind === "posix"
    ? right.kind === "posix" && left.mode === right.mode
    : right.kind === "win32" && left.daclBase64 === right.daclBase64
}

function proofBytes(proof: FilePreconditionProof): number {
  return proof.kind === "file" ? proof.bytes : 0
}

function recoveryError(mutationId: string, path: string, error: unknown): FileMutationRecoveryError {
  return error instanceof FileMutationRecoveryError ? error : new FileMutationRecoveryError(mutationId, path, errorMessage(error))
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
