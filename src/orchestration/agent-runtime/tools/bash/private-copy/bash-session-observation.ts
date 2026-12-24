import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import type { MutationFileEvidence, UndiffedPatch } from "../../../../../infra/substrate/file-mutations/mutation-evidence.js";
import { MUTATION_EVIDENCE_BUDGET } from "../../../../../infra/substrate/file-mutations/mutation-evidence-schema.js";
import { BACKGROUND_COMMAND_FILE_PREFIX, SCRATCH_MUTATIONS_DIR, SESSIONS_DIR } from "../../../../../infra/platform/files/paths.js";
import { fileFingerprint, sameObservedState, type FileFingerprint } from "../../file-edits/file-state.js";
import { cloneEntry, mirrorTree, RACY_WINDOW_NS, type MirrorPlan, type MirrorState, type MirrorTally } from "./bash-private-copy-mirror.js";
import { removedDirectories, type RemovedDirectory } from "./bash-private-copy-tree.js";

/** The home directory that holds the session folder as the command starts. */
export const BEFORE_IMAGE = "session-before";

/** The largest regular file the before image clones. A clone of a larger file
 *  would hold its disk after the session deletes the file, so the image keeps
 *  only its fingerprint, and a change to it is evidence omitted for size. */
export const MAX_BEFORE_IMAGE_FILE_BYTES = 16 * 1024 * 1024;

export interface SessionFolderSnapshot {
  readonly startedNs: bigint;
  readonly files: ReadonlyMap<string, FileFingerprint>;
  readonly imageFiles: ReadonlyMap<string, FileFingerprint>;
}

/** What the evidence budget of the command leaves for its session-folder changes: the diffs that it can still keep
 *  and the changed files that it can still list. */
export interface SessionEvidenceLimits {
  readonly diffs: number;
  readonly files: number;
}

/** Regular session-folder contents that already landed, not publication
 *  requests. A `text` change carries the bytes that its diff needs. An
 *  `identified` one, a binary file or a file past the diff limit, carries only
 *  the identities of its contents. A `fingerprinted` one, a file over
 *  `MAX_BEFORE_IMAGE_FILE_BYTES` at either endpoint or past the file limit,
 *  carries only its change, which its fingerprints decided. */
export type ObservedSessionChange =
  | { readonly kind: "text"; readonly path: string; readonly before: Uint8Array | undefined; readonly after: Uint8Array | undefined }
  | { readonly kind: "identified"; readonly path: string; readonly before: MutationFileEvidence["before"]; readonly after: MutationFileEvidence["after"]; readonly patch: UndiffedPatch }
  | { readonly kind: "fingerprinted"; readonly path: string; readonly change: MutationFileEvidence["change"]; readonly reason: "target_over_bound" | "call_over_budget" };

export type SessionFolderObservation = { readonly kind: "observed"; readonly changes: readonly ObservedSessionChange[]; readonly removedDirectories: readonly RemovedDirectory[] } | { readonly kind: "damaged" };

/** Mirrors the session folder into the home's before image without changing
 * its shared execution paths, and returns the snapshot with the mirror's state.
 * With `prior`, the state of the previous image in this home, only drifted
 * entries are written again. Runtime-owned files are excluded only where their
 * producers create them. Adds what it writes to `tally`. Answers undefined
 * outside a session folder. */
export function snapshotSessionFolder(home: string, prior?: MirrorState, tally?: MirrorTally): { readonly snapshot: SessionFolderSnapshot; readonly state: MirrorState } | undefined {
  const sessionDir = sessionFolder(home);
  if (!sessionDir || !lstatSync(sessionDir, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const startedNs = BigInt(Date.now()) * 1_000_000n;
  const state = mirrorTree({ source: sessionDir, target: join(home, BEFORE_IMAGE), plan: sessionPlan, prior, startedNs, pin: true, clone: cloneEntry, maxCloneBytes: MAX_BEFORE_IMAGE_FILE_BYTES, ...(tally ? { tally } : {}) });
  const files = new Map([...[...state.files].map(([path, file]) => [path, file.source] as const), ...state.fingerprinted]);
  const imageFiles = new Map([...state.files].map(([path, file]) => [path, file.target]));
  return { snapshot: { startedNs, files, imageFiles }, state };
}

/** Compares the real session folder with the copy-local before image. Links are not followed; only regular file
 * contents participate. A file over `MAX_BEFORE_IMAGE_FILE_BYTES` at either endpoint is
 * compared by fingerprint, and none of its bytes are read. The same holds for every file past `limits.files`
 * changes, in path order. Concurrent session-folder
 * writers are attributed to this command. */
export function scanSessionChanges(home: string, projectRoot: string | undefined, snapshot?: SessionFolderSnapshot, limits: SessionEvidenceLimits = MUTATION_EVIDENCE_BUDGET): SessionFolderObservation {
  const sessionDir = sessionFolder(home);
  if (!sessionDir) return { kind: "observed", changes: [], removedDirectories: [] };
  const evidencePath = (path: string): string => projectRoot === undefined ? join(sessionDir, path) : relative(projectRoot, join(sessionDir, path));
  const beforeRoot = join(home, BEFORE_IMAGE);
  if (!lstatSync(beforeRoot, { throwIfNoEntry: false })?.isDirectory()) return { kind: "damaged" };
  const imageFiles = sessionFiles(beforeRoot);
  if (snapshot && (imageFiles.size !== snapshot.imageFiles.size || [...snapshot.imageFiles].some(([path, expected]) => {
    const current = imageFiles.get(path);
    return !current || !sameObservedState(current, expected);
  }))) return { kind: "damaged" };
  const beforeFiles = snapshot?.files ?? imageFiles;
  const afterFiles = sessionFiles(sessionDir);
  const changes: ObservedSessionChange[] = [];
  let diffs = limits.diffs;
  const candidates = [...new Set([...beforeFiles.keys(), ...afterFiles.keys()])].filter((path) => {
    // Recent same-tick writes require byte comparison. Adopted copies have no
    // in-memory observations and trust regular files in the retained image.
    const original = snapshot?.files.get(path);
    const current = afterFiles.get(path);
    return !(original && current && snapshot && original.mtimeNs < snapshot.startedNs - RACY_WINDOW_NS && original.ctimeNs < snapshot.startedNs - RACY_WINDOW_NS && sameObservedState(current, original));
  });
  for (const path of candidates.sort((a, b) => a.localeCompare(b))) {
    const current = afterFiles.get(path);
    const beforeFile = beforeFiles.get(path);
    const overBound = (beforeFile && beforeFile.size > MAX_BEFORE_IMAGE_FILE_BYTES) || (current && current.size > MAX_BEFORE_IMAGE_FILE_BYTES);
    if (overBound || changes.length >= limits.files) {
      if (!sameFingerprint(snapshot?.files.get(path), beforeFile, current)) changes.push({ kind: "fingerprinted", path: evidencePath(path), change: !beforeFile ? "added" : !current ? "removed" : "modified", reason: overBound ? "target_over_bound" : "call_over_budget" });
      continue;
    }
    if (beforeFiles.has(path) && !imageFiles.has(path)) return { kind: "damaged" };
    const before = imageFiles.has(path) ? readFileSync(join(beforeRoot, path)) : undefined;
    const after = afterFiles.has(path) ? readFileSync(join(sessionDir, path)) : undefined;
    if (before && after && before.equals(after)) continue;
    if (diffs > 0 && isText(before) && isText(after)) {
      diffs -= 1;
      changes.push({ kind: "text", path: evidencePath(path), before, after });
    } else changes.push({ kind: "identified", path: evidencePath(path), before: identityOf(before), after: identityOf(after), patch: diffs > 0 ? { kind: "unavailable" } : { kind: "omitted", reason: "call_over_budget" } });
  }
  const removed = removedDirectories(beforeRoot, sessionDir, [...beforeFiles].map(([path, file]) => [path, file.size] as const), excludedSessionEntry);
  return {
    kind: "observed",
    changes,
    removedDirectories: removed.map(directory => ({ ...directory, path: evidencePath(directory.path) })),
  };
}

/** Whether fingerprints alone show that a file kept its contents. `original` is its state as the command started. An
 *  adopted copy has none, so its clone `image` stands in: the clone was made after the last change of a file that it
 *  still equals, so a later change time or another size means a change. */
function sameFingerprint(original: FileFingerprint | undefined, image: FileFingerprint | undefined, current: FileFingerprint | undefined): boolean {
  if (!current) return false;
  if (original) return sameObservedState(current, original);
  return image !== undefined && current.size === image.size && current.ctimeNs <= image.ctimeNs;
}

function isText(bytes: Uint8Array | undefined): boolean {
  try {
    if (bytes) new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Runs on the scanning Worker, so a large file never hashes on the runtime thread. */
function identityOf(bytes: Uint8Array | undefined): MutationFileEvidence["before"] {
  return bytes === undefined ? null : { bytes: bytes.byteLength, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

function sessionFolder(home: string): string | undefined {
  const mutations = dirname(home);
  const scratch = dirname(mutations);
  const session = dirname(scratch);
  // Only a real session folder qualifies: anything else would observe runtime stores such as flywheel.sqlite.
  return basename(mutations) === SCRATCH_MUTATIONS_DIR && basename(scratch) === "scratch" && dirname(session).endsWith(`${sep}${join(SESSIONS_DIR)}`) ? session : undefined;
}

function sessionPlan(directory: string, name: string): MirrorPlan {
  if (excludedSessionEntry(directory, name)) return "omit";
  return directory === "" && name === "scratch" ? "descend" : "mirror";
}

function excludedSessionEntry(directory: string, name: string): boolean {
  return (directory === "" && name === "owner.pid") || (directory === "scratch" && (name === SCRATCH_MUTATIONS_DIR || name.startsWith(BACKGROUND_COMMAND_FILE_PREFIX)));
}

function sessionFiles(root: string): ReadonlyMap<string, FileFingerprint> {
  const files = new Map<string, FileFingerprint>();
  const walk = (directory: string): void => {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      if (excludedSessionEntry(directory, entry.name)) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.set(path, fileFingerprint(lstatSync(join(root, path), { bigint: true })));
    }
  };
  if (lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) walk("");
  return files;
}
