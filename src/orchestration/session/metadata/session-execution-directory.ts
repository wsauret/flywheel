import { canonicalDirectory, directoryExists } from "../../../infra/platform/files/directory-authorities.js"
import type { Session, SessionMetadataReader } from "./schemas.js"
import { HashMap, Option, Schema } from "effect"
import type { AsyncEventReadSurface, AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import { createEventProjection, parseProjectionFact, type EventProjection } from "../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../infra/substrate/projection/projection-registry.js"
import { workflowRunReader } from "../../module-contract/module-catalog.js"
import { ChatExecutionDirectoryMovedFactSchema } from "./session-metadata-facts.js"
import { Log } from "../../../infra/diagnostics/log.js"

const log = Log.create({ service: "session-execution-directory" })

/** A session or a workflow run, as the record of the directory that its work
 *  runs in. An agent of a workflow records none (`readDirectoryOwner`). */
type DirectoryOwner = { readonly kind?: Session["kind"]; readonly executionCwd?: string }

/** The directory an owner's paths mean (ARCH-DIRECTORIES-007): the execution
 *  directory it records, else the project root (a run that records none, or a
 *  session with no metadata). History reads it as recorded, whether or not it
 *  still exists, so a removed worktree never changes what a recorded relative
 *  path means. Pure: it reads no file system. */
export function recordedExecutionCwd(owner: DirectoryOwner | null, projectRoot: string): string {
  return owner?.executionCwd ?? projectRoot
}

/** The directory that agent work of an owner starts or resumes in: its
 *  current directory (`readCurrentExecutionCwd`), canonicalized. Throws when
 *  the owner has no metadata, and when that directory no longer exists,
 *  because work never moves to a directory its owner did not record. */
export function executionCwdFromSession(
  owner: DirectoryOwner | null,
  ownerId: string,
  projectRoot: string,
  current = recordedExecutionCwd(owner, projectRoot),
): string {
  if (!owner) throw new Error(`session execution directory is unknown: session ${ownerId} has no durable metadata`)
  requireExistingExecutionCwd(current)
  return canonicalDirectory(current, "session execution directory")
}

/** The refusal of work in a current directory that no longer exists. Its
 *  message names the directory for the person; a diagnostic names only its
 *  kind. */
export class MissingExecutionDirectoryError extends Error {
  constructor(directory: string) {
    super(`session execution directory does not exist: ${directory}. Restore the directory to continue.`)
    this.name = "MissingExecutionDirectoryError"
  }
}

/** Refuses work in a current directory that no longer exists, with its name
 *  (ARCH-DIRECTORIES-007). */
function requireExistingExecutionCwd(directory: string): void {
  if (!directoryExists(directory)) throw new MissingExecutionDirectoryError(directory)
}

/** The newest directory that each conversation moved to, by conversation id. */
export type ExecutionDirectoryMoves = HashMap.HashMap<string, string>

const decodeMove = Schema.decodeUnknownSync(ChatExecutionDirectoryMovedFactSchema)

/** The newest directory that each conversation moved to, from its
 *  `chat.execution_directory.moved` facts (ARCH-DIRECTORIES-027). A
 *  conversation's leaf only ever extends its branch, so its newest move is the
 *  move in effect. Moves are rare, so one held fold serves every reader, and
 *  each move costs one persistent-map update. A move this build cannot read
 *  leaves the conversation where its readable history puts it. */
function executionDirectoryMoves(reader: AsyncEventReadSurface): EventProjection<ExecutionDirectoryMoves> {
  return heldProjection(reader, "execution-directory-moves", () => createEventProjection<ExecutionDirectoryMoves>(reader, {
    name: "execution-directory-moves",
    factTypes: ["chat.execution_directory.moved"],
    initialState: () => HashMap.empty(),
    draft: (state) => state,
    reduce: (state, event) => {
      const fact = parseProjectionFact(event, decodeMove)
      const newest = fact.payload.moves.at(-1)
      return newest ? HashMap.set(state, fact.payload.conversationId, newest.directory) : state
    },
    reduceCorruptRow: (state) => state,
    reduceUnreadableFact: (state) => state,
  }))
}

/** The directory that a session's next work runs in (ARCH-DIRECTORIES-009):
 *  the newest move of its conversation, else its recorded directory. It is a
 *  view derived from the conversation, which alone records a move. */
export function currentExecutionCwd(owner: DirectoryOwner & { readonly conversationId?: string } | null, projectRoot: string, moves: ExecutionDirectoryMoves): string {
  // Only a chat moves. A subagent that a fork seeded holds copies of its
  // parent's moves, and it runs where its launch put it.
  const moved = owner?.kind !== "chat" || owner.conversationId === undefined ? undefined : Option.getOrUndefined(HashMap.get(moves, owner.conversationId))
  return moved ?? recordedExecutionCwd(owner, projectRoot)
}

/** The moves that `currentExecutionCwd` reads, caught up. */
export async function readExecutionDirectoryMoves(reader: AsyncEventReadSurface): Promise<ExecutionDirectoryMoves> {
  return executionDirectoryMoves(reader).replay()
}

/** The durable metadata that owns a session's directory. An agent of a
 *  workflow records none: it runs in its workflow's directory, which it reads
 *  through its immutable membership. */
async function readDirectoryOwner(session: Session | null, reader?: AsyncEventStateReadSurface): Promise<DirectoryOwner | null> {
  if (session?.kind !== "workflow-agent") return session
  if (!reader) throw new Error("Workflow execution directory authority is unavailable")
  return workflowRunReader(reader).read(session.workflowMembership.workflowId)
}

/** The recorded directory (`recordedExecutionCwd`) of a session whose
 *  metadata the caller already read, or `null` for a session with none. */
export async function readRecordedExecutionCwd(session: Session | null, projectRoot: string, reader: AsyncEventStateReadSurface): Promise<string> {
  return recordedExecutionCwd(await readDirectoryOwner(session, reader), projectRoot)
}

/** The current directory (`currentExecutionCwd`) of a session whose metadata
 *  the caller already read. An agent of a workflow never moves. */
export async function readCurrentExecutionCwd(session: Session | null, projectRoot: string, reader: AsyncEventStateReadSurface): Promise<string> {
  if (session?.kind !== "chat") return readRecordedExecutionCwd(session, projectRoot, reader)
  return currentExecutionCwd(session, projectRoot, await readExecutionDirectoryMoves(reader))
}

/** The refusal of new work in a session whose current directory is gone, or
 *  undefined when it exists. A refusal writes its one record, which names the
 *  session and the kind, never the directory. */
export async function missingCurrentExecutionCwd(session: Session | null, projectRoot: string, reader: AsyncEventStateReadSurface, ids: { readonly sessionId: string; readonly conversationId: string }): Promise<MissingExecutionDirectoryError | undefined> {
  const directory = await readCurrentExecutionCwd(session, projectRoot, reader)
  if (directoryExists(directory)) return undefined
  recordMissingExecutionDirectoryRefusal(ids)
  return new MissingExecutionDirectoryError(directory)
}

/** The directory that a chat's runner starts in: `executionCwdFromSession`
 *  over its current directory. A current directory that is gone refuses the
 *  chat's work, as a send to a chat with no runner meets it, and the refusal
 *  writes its one record. */
async function chatRunnerExecutionCwd(session: Session | null, projectRoot: string, reader: AsyncEventReadSurface, ids: { readonly sessionId: string; readonly conversationId: string }): Promise<string> {
  try {
    return executionCwdFromSession(session, ids.sessionId, projectRoot, currentExecutionCwd(session, projectRoot, await readExecutionDirectoryMoves(reader)))
  } catch (error) {
    if (error instanceof MissingExecutionDirectoryError) recordMissingExecutionDirectoryRefusal(ids)
    throw error
  }
}

/** The directory that a chat's runner starts in (`chatRunnerExecutionCwd`),
 *  and whether agent work waits for it. A person's shell command starts in the
 *  project root, so a runner `forCommand` starts also while the chat's current
 *  directory is gone, in that directory's recorded path, and agent work then
 *  waits until the directory exists again. */
export async function chatRunnerStartCwd(session: Session | null, projectRoot: string, reader: AsyncEventStateReadSurface, ids: { readonly sessionId: string; readonly conversationId: string }, forCommand: boolean): Promise<{ readonly executionCwd: string; readonly agentDirectoryGone: boolean }> {
  try {
    return { executionCwd: await chatRunnerExecutionCwd(session, projectRoot, reader, ids), agentDirectoryGone: false }
  } catch (error) {
    if (!forCommand || !(error instanceof MissingExecutionDirectoryError)) throw error
    return { executionCwd: await readCurrentExecutionCwd(session, projectRoot, reader), agentDirectoryGone: true }
  }
}

/** The one record of a refusal of work in a session whose current directory
 *  is gone. It names the session and the kind, never the directory. */
function recordMissingExecutionDirectoryRefusal(ids: { readonly sessionId: string; readonly conversationId: string }): void {
  log.info("chat work refused", { ...ids, kind: "missing-execution-directory" })
}

/** Reads the directory that a session's agent work starts in (`executionCwdFromSession`) without writing facts. */
export async function requireSessionExecutionCwd(manager: SessionMetadataReader, sessionId: string, projectRoot: string, reader?: AsyncEventStateReadSurface): Promise<string> {
  const session = await manager.read(sessionId)
  const ownerId = session?.kind === "workflow-agent" ? session.workflowMembership.workflowId : sessionId
  const owner = await readDirectoryOwner(session, reader)
  const current = reader && session?.kind !== "workflow-agent" ? currentExecutionCwd(session, projectRoot, await readExecutionDirectoryMoves(reader)) : undefined
  return executionCwdFromSession(owner, ownerId, projectRoot, current)
}
