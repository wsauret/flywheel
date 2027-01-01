import { errorDetail, errorMessage } from "../../infra/diagnostics/error-message.js";
import { errnoCode } from "../../infra/platform/files/system-error.js";
import { Log } from "../../infra/diagnostics/log.js";
import { ownerPidRelativePath, resolveOwnerPidPath } from "../../infra/platform/files/paths.js";
import { stateDirLocation, type ProjectStateDir } from "../../infra/platform/files/project-state-directory.js";
import { decodeHolderText, encodeHolderText, processHolders, type GoneProof } from "../../infra/process/process-holder.js";
import { readFileUnder, removeFileUnder, writeFileUnder, type ContainedFileLocation } from "../../infra/platform/files/write-file-under.js";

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
 *  from the data folder and follows no link, so a replaced `sessions`,
 *  session-id, or `owner.pid` entry cannot move this write, read, or removal out
 *  of the data folder. The absolute path is only ever a diagnostic. */
export function writeOwnerPid(sessionId: string, stateDir: ProjectStateDir): void {
  const { baseDir, relativePath } = ownerPidLocation(sessionId, stateDir);
  writeFileUnder(baseDir, relativePath, encodeHolderText(process.pid, processHolders.own()));
}

export function removeOwnerPid(sessionId: string, stateDir: ProjectStateDir): void {
  try {
    const { baseDir, relativePath } = ownerPidLocation(sessionId, stateDir);
    removeFileUnder(baseDir, relativePath);
  } catch (err) {
    const pidPath = resolveOwnerPidPath(sessionId, stateDir);
    log.debug("owner pid lock removal skipped", { sessionId, pidPath, error: errorMessage(err), errorDetail: errorDetail(err) });
  }
}

function ownerPidLocation(sessionId: string, stateDir: ProjectStateDir): ContainedFileLocation {
  return stateDirLocation(stateDir, ownerPidRelativePath(sessionId));
}

function readOwnerPid(sessionId: string, stateDir: ProjectStateDir): Buffer | undefined {
  const { baseDir, relativePath } = ownerPidLocation(sessionId, stateDir);
  return readFileUnder(baseDir, relativePath, { maxBytes: MAX_PID_BYTES });
}

/** Whether the process that owned a session is proven gone. It is the one
 *  answer that lets a recovery act on the session: set it inactive, finish its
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
 *  that pid runs. */
export function isSessionOwnerGone(sessionId: string, stateDir: ProjectStateDir): boolean {
  return sessionOwnerAbsence(sessionId, stateDir) !== undefined;
}

/** The proof that permits recovery. Only another boot proves a reboot;
 *  a missing record and a dead process do not. */
export function sessionOwnerAbsence(sessionId: string, stateDir: ProjectStateDir): GoneProof | "missing" | undefined {
  const pidPath = resolveOwnerPidPath(sessionId, stateDir);
  let bytes: Buffer | undefined;
  try {
    bytes = readOwnerPid(sessionId, stateDir);
  } catch (err) {
    warnUnknownOnce({ sessionId, pidPath, code: errnoCode(err), reason: errorMessage(err) });
    return undefined;
  }
  if (bytes === undefined) return "missing";
  const content = bytes.toString("utf-8");
  const holder = decodeHolderText(content);
  if (holder === undefined) {
    log.info("owner pid lock contains invalid pid", { sessionId, pidPath, bytes: bytes.length });
    return "missing";
  }
  const state = processHolders.state(holder);
  if (state.kind === "unknown") warnUnknownOnce({ sessionId, pidPath, pid: holder.pid, reason: state.reason });
  return state.kind === "gone" ? state.proof : undefined;
}

/** A missing or unreadable lock proves no ownership, even when it permits
 *  passive history repair. */
function ownerRecord(sessionId: string, stateDir: ProjectStateDir): string | undefined {
  try {
    return readOwnerPid(sessionId, stateDir)?.toString("utf-8");
  } catch {
    return undefined;
  }
}

/** Whether the live process `ownerPid` holds the session's owner record: the
 *  record names that pid and, when it names an identity, the identity of the
 *  process that runs at that pid now. A record that cannot be read is not its. */
export function isSessionOwnedBy(sessionId: string, stateDir: ProjectStateDir, ownerPid: number): boolean {
  const record = ownerRecord(sessionId, stateDir);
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
