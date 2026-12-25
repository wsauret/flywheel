import type { DebugLogRecordInput } from "../../diagnostics/debug-log.js"
import { ContainedPathError, type LentDirectory } from "../../platform/files/descriptor-directory/descriptor-directory-contract.js"
import { borrowPosixDirectory } from "../../platform/files/descriptor-directory/descriptor-directory-posix.js"
import { publishEdit, type EditPublicationRequest, type EditPublicationResult } from "../../platform/files/descriptor-directory/edit-publication.js"
import { attemptLock, releaseLockSyncIn, sweepSharedHolders, type Attempt, type LockHold, type RecordFields, type SharedHolders } from "./lock-steps.js"

/** An error as it crosses to another thread. A Worker message keeps only the message and the stack of an error, and
 *  the callers of a step also read its class, its code, and its causes. */
interface SentError {
  readonly containedPath: boolean
  readonly message: string
  readonly stack: string | undefined
  /** The error's own fields, such as `code` and `errno`. */
  readonly fields: object
  readonly cause: SentError | undefined
}

/** What one step answered, with the diagnostic records that it made. The thread that asked writes them to its own log,
 *  so a lock's records stay beside the other records of the process that takes the lock. */
export type StepAnswer<T> = { readonly records: readonly DebugLogRecordInput[] } & (
  | { readonly kind: "done"; readonly value: T }
  | { readonly kind: "failed"; readonly error: SentError }
)

/** How a publication that can wait for its thread ended. `withdrawn` is a change whose caller aborted before the step
 *  began, so the target is as it was. */
export type HostedEditPublicationResult = EditPublicationResult | { readonly status: "withdrawn" }

type FailedEditPublication = Extract<EditPublicationResult, { readonly error: Error }>
type SentEditPublicationResult = Exclude<HostedEditPublicationResult, FailedEditPublication>
  | { readonly status: FailedEditPublication["status"]; readonly error: SentError }

/** The steps that the publication Worker serves, each on a directory that the asking thread lends for its duration. */
export interface ServedPublication {
  /** Answers once the thread is ready for a step. */
  ready(): void
  attemptLock(directory: LentDirectory, name: string, record: RecordFields): StepAnswer<Attempt>
  releaseLock(directory: LentDirectory, hold: LockHold): StepAnswer<void>
  sweepSharedHolders(directory: LentDirectory, gateName: string): StepAnswer<SharedHolders>
  /** `withdrawn` is shared memory whose first element the asking thread sets to withdraw a change that has not begun. */
  publishEdit(directory: LentDirectory, request: EditPublicationRequest, withdrawn: Int32Array): StepAnswer<SentEditPublicationResult>
  close(): void
}

/** `takeRecords` answers the diagnostic records made since it was last called. */
export function servedPublication(takeRecords: () => readonly DebugLogRecordInput[]): ServedPublication {
  const answer = <T>(step: () => T): StepAnswer<T> => {
    try {
      return { kind: "done", value: step(), records: takeRecords() }
    } catch (error) {
      return { kind: "failed", error: sentError(error), records: takeRecords() }
    }
  }
  return {
    ready() {},
    attemptLock: (directory, name, record) => answer(() => attemptLock(borrowPosixDirectory(directory), name, record)),
    releaseLock: (directory, hold) => answer(() => { releaseLockSyncIn(borrowPosixDirectory(directory), hold) }),
    sweepSharedHolders: (directory, gateName) => answer(() => sweepSharedHolders(borrowPosixDirectory(directory), gateName)),
    publishEdit: (directory, request, withdrawn) => answer(() => {
      if (Atomics.load(withdrawn, 0) !== 0) return { status: "withdrawn" }
      const result = publishEdit(borrowPosixDirectory(directory), { ...request, admitted: request.admitted && { ...request.admitted, content: asBuffer(request.admitted.content) } })
      return result.status === "published" ? result : { status: result.status, error: sentError(result.error) }
    }),
    close() {},
  }
}

/** A message carries a Buffer as a plain Uint8Array. */
function asBuffer({ buffer, byteOffset, byteLength }: Uint8Array): Buffer {
  return Buffer.from(buffer, byteOffset, byteLength)
}

/** The value of `answer`. Throws the error that its step threw. */
export function answeredValue<T>(answer: StepAnswer<T>): T {
  if (answer.kind === "failed") throw receivedError(answer.error)
  return answer.value
}

export function receivedEditPublication(result: SentEditPublicationResult): HostedEditPublicationResult {
  return "error" in result ? { status: result.status, error: receivedError(result.error) } : result
}

function sentError(error: unknown): SentError {
  if (!(error instanceof Error)) return sentError(new Error(String(error)))
  return {
    containedPath: error instanceof ContainedPathError, message: error.message, stack: error.stack, fields: { ...error },
    cause: error.cause === undefined ? undefined : sentError(error.cause),
  }
}

function receivedError({ containedPath, message, stack, fields, cause }: SentError): Error {
  const options = cause && { cause: receivedError(cause) }
  return Object.assign(containedPath ? new ContainedPathError(message, options) : new Error(message, options), { stack }, fields)
}
