import { openExistingContainedDirectory } from "../../infra/platform/files/descriptor-directory.js";
import { FLYWHEEL_DIR_NAME } from "../../infra/platform/files/directory-authorities.js";
import { errorDetail, errorMessage } from "../../infra/diagnostics/error-message.js";
import { errnoCode } from "../../infra/platform/files/system-error.js";
import { Log } from "../../infra/diagnostics/log.js";
import { ownerPidRelativePath, requireSessionIdComponent, resolveOwnerPidPath, workflowRelativeDir } from "../../infra/platform/files/paths.js";
import { decodeHolderText, encodeHolderText, processHolders } from "../../infra/process/process-holder.js";
import { directoryComponents, ensureDirectoryUnder, readFileUnder, removeFileUnder, writeFileUnder } from "../../infra/platform/files/write-file-under.js";

const log = Log.create({ service: "session-pid-lock" });

/** Earlier builds read at most 64 bytes of `owner.pid`, and a version 1
 *  record is at most 63, so every build reads every record this build writes.
 *  A larger file is no record any build wrote. */
const MAX_PID_BYTES = 64;

/** The owner records whose answer was unknown, each warned about once in this
 *  process: the answer repeats at every recovery read until it changes. */
const warnedUnknown = new Set<string>();

/** Record this process as the owner of a session. `owner.pid` holds the
 *  process's holder identity in its text encoding, `<pid> <v> <start>[ <boot>]`
 *  (src/infra/process/process-holder.ts), with no newline, so an earlier build that
 *  takes the leading pid still reads the owner. A process that cannot read its
 *  own identity writes its pid alone, which a recovery reads as a live owner
 *  while that pid runs; the next write asks for the identity again.
 *
 *  Every operation on the record walks the session tree component by component
 *  below the project root and follows no link, so a replaced `sessions`,
 *  session-id, or `owner.pid` entry cannot move this write, read, or removal out
 *  of the project. The absolute path is only ever a diagnostic. */
export function writeOwnerPid(sessionId: string, projectRoot: string, scope: "session" | "workflow" = "session"): void {
  writeFileUnder(projectRoot, ownerPidRelativePath(sessionId, scope), encodeHolderText(process.pid, processHolders.own()));
}

export function removeOwnerPid(sessionId: string, projectRoot: string, scope: "session" | "workflow" = "session"): void {
  try {
    removeFileUnder(projectRoot, ownerPidRelativePath(sessionId, scope));
  } catch (err) {
    const pidPath = resolveOwnerPidPath(sessionId, projectRoot, scope);
    log.debug("owner pid lock removal skipped", { sessionId, pidPath, error: errorMessage(err), errorDetail: errorDetail(err) });
  }
}

/** Whether the process that owned a session is proven gone. It is the one
 *  answer that lets a recovery act on the session: pause it, finish its
 *  in-flight cells, or record the turn it left unfinished.
 *
 *  A missing record is gone, because a closed session has none. Content that
 *  names no pid is gone, because no build writes it. Otherwise the answer is
 *  the holder's: it is gone only when its pid holds no process, holds a
 *  process with another start stamp, or the record names another boot. A
 *  record that cannot be read, a pid the kernel does not answer for, and an
 *  identity version this build does not know keep the session as it is, and
 *  the next read asks again. Acting under a live owner would record its
 *  in-flight turn twice. A bare pid that an earlier build wrote is kept while
 *  that pid runs, unless the project's replacement claim fenced that
 *  predecessor and handed its recovery to this service. */
export function isSessionOwnerGone(sessionId: string, projectRoot: string, scope: "session" | "workflow" = "session", predecessorPids: readonly number[] = []): boolean {
  const pidPath = resolveOwnerPidPath(sessionId, projectRoot, scope);
  let bytes: Buffer | undefined;
  try {
    bytes = readFileUnder(projectRoot, ownerPidRelativePath(sessionId, scope), { maxBytes: MAX_PID_BYTES });
  } catch (err) {
    warnUnknownOnce({ sessionId, pidPath, code: errnoCode(err), reason: errorMessage(err) });
    return false;
  }
  if (bytes === undefined) return true;
  const content = bytes.toString("utf-8");
  const holder = decodeHolderText(content);
  if (holder === undefined) {
    log.info("owner pid lock contains invalid pid", { sessionId, pidPath, bytes: bytes.length });
    return true;
  }
  // The caller proves these predecessors released the project, or is recovering
  // this pid's previous image before the new image admits session work.
  if (predecessorPids.includes(holder.pid)) return true;
  const state = processHolders.state(holder);
  if (state.kind === "unknown") warnUnknownOnce({ sessionId, pidPath, pid: holder.pid, reason: state.reason });
  return state.kind === "gone";
}

/** A missing or unreadable lock proves no ownership, even when it permits
 *  passive history repair. */
function ownerRecord(sessionId: string, projectRoot: string, scope: "session" | "workflow"): string | undefined {
  try {
    return readFileUnder(projectRoot, ownerPidRelativePath(sessionId, scope), { maxBytes: MAX_PID_BYTES })?.toString("utf-8");
  } catch {
    return undefined;
  }
}

/** Only the full identity of a fenced serving process authorizes continuation.
 *  A bare pid may have been reused. */
export function ownedByGeneration(sessionId: string, projectRoot: string, scope: "session" | "workflow", ownerStamps: readonly string[]): boolean {
  const record = ownerRecord(sessionId, projectRoot, scope);
  return record !== undefined && ownerStamps.includes(record) && decodeHolderText(record)?.kind === "identified";
}

/** Whether the live process `ownerPid` holds the session's owner record: the
 *  record names that pid and, when it names an identity, the identity of the
 *  process that runs at that pid now. A record that cannot be read is not its. */
export function isSessionOwnedBy(sessionId: string, projectRoot: string, ownerPid: number): boolean {
  const record = ownerRecord(sessionId, projectRoot, "session");
  const holder = record === undefined ? undefined : decodeHolderText(record);
  if (holder?.pid !== ownerPid) return false;
  return processHolders.state(holder).kind === "alive";
}

/** An owner record whose holder is neither proven alive nor proven gone. */
interface UnknownOwner {
  readonly sessionId: string;
  readonly pidPath: string;
  readonly reason: string;
  /** The read error's code, when the record could not be read. */
  readonly code?: string;
  /** The pid the record names, when it could be read. */
  readonly pid?: number;
}

function warnUnknownOnce(owner: UnknownOwner): void {
  if (warnedUnknown.has(owner.pidPath)) return;
  warnedUnknown.add(owner.pidPath);
  log.warn("session owner could not be proven gone, so recovery leaves the session as it is", { ...owner });
}

const ownersDirectory = `${FLYWHEEL_DIR_NAME}/workflow-owners`
const ownerSuffix = ".owner"
const indexEntry = (workflowId: string): string => `${ownersDirectory}/${requireSessionIdComponent(workflowId)}${ownerSuffix}`

/** Records a discoverable owner before workflow preflight can start work. The
 * index holds only names, and a name without a matching owner stamp proves
 * nothing. Earlier builds have no account witness that can authorize a cut. */
export function claimWorkflowOwner(projectRoot: string, workflowId: string): void {
  ensureDirectoryUnder(projectRoot, workflowRelativeDir(workflowId))
  writeFileUnder(projectRoot, indexEntry(workflowId), "")
  writeOwnerPid(workflowId, projectRoot, "workflow")
}

/** Releases a settled or durably claimed workflow. Remove the proof before
 * its index entry so a crash in cleanup cannot authorize another cut. */
export function releaseWorkflowOwner(projectRoot: string, workflowId: string): void {
  removeOwnerPid(workflowId, projectRoot, "workflow")
  try {
    removeFileUnder(projectRoot, indexEntry(workflowId))
  } catch (error) {
    log.warn("workflow owner index entry could not be removed", { workflowId, errorKind: error instanceof Error ? error.name : typeof error })
  }
}

/** Returns candidate owners without traversing the historical workflows. The
 * caller must check the actual owner stamp before authorizing recovery. */
export function indexedWorkflowOwners(projectRoot: string): readonly string[] {
  const directory = openExistingContainedDirectory(projectRoot, directoryComponents(ownersDirectory))
  if (!directory) return []
  try {
    return directory.entryNames().filter((name) => name.endsWith(ownerSuffix)).map((name) => name.slice(0, -ownerSuffix.length))
  } finally {
    directory.close()
  }
}
