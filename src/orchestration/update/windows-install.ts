/** The Windows launcher directory: the one place a Windows installation
 *  writes outside the account's versions tree.
 *
 *  A Windows build is installed exactly as a macOS or Linux build is: one
 *  immutable directory in the account's versions tree, activated by renaming
 *  one pointer over `current` (ARCH-DISTRIBUTION-015, ARCH-DISTRIBUTION-017). What differs is the program on PATH.
 *  Windows runs a program only through an executable file, so each Windows
 *  build carries two variants of the same small launcher. The console
 *  `flywheel.exe` is on PATH, and Task Scheduler runs the windowless
 *  `flywheel-service.exe`. Both run the build the pointer names.
 *
 *  An install record beside it, `.flywheel-install.json`, states that the
 *  launcher directory holds the versions layout, whose launchers are
 *  Flywheel's to replace. It is the Windows counterpart of the POSIX
 *  wrapper's ownership marker: in a directory without a record this
 *  installer recognizes, no entry is ever replaced or removed, and a record
 *  of a shape this build does not know refuses the installation with a
 *  warning instead of being read as permission.
 *
 *  A running executable cannot be replaced or deleted on Windows, and it can
 *  be renamed. So a launcher that differs from the build's is replaced by
 *  renaming the one in place to a retired name and renaming the new one into
 *  `flywheel.exe`. A retired launcher is deleted once nothing runs it, which
 *  is when Windows lets the deletion happen: a launcher runs as long as the
 *  service or terminal it started. */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import type { ContainedDirectory } from "../../infra/platform/files/descriptor-directory/descriptor-directory-contract.js";
import { openExistingContainedDirectory } from "../../infra/platform/files/descriptor-directory.js";
import { errorMessage } from "../../infra/diagnostics/error-message.js";
import { Log } from "../../infra/diagnostics/log.js";
import { WINDOWS_LAUNCHER_EXECUTABLE, WINDOWS_SERVICE_LAUNCHER_EXECUTABLE } from "../../infra/platform/native-assets.js";
import { isProcessAlive } from "../../infra/platform/process-liveness.js";
import { activeBuildDir } from "../../infra/update/active-build.js";
import { NATIVE_DIR } from "../../infra/update/build-identity.js";
import { WINDOWS_LAUNCHER_NAME, WINDOWS_SERVICE_LAUNCHER_NAME } from "../../infra/update/wrapper-directory.js";

const log = Log.create({ service: "windows-install" });

export const WINDOWS_LAUNCHERS = [
  { kind: "console", installedName: WINDOWS_LAUNCHER_NAME, nativeName: WINDOWS_LAUNCHER_EXECUTABLE },
  { kind: "service", installedName: WINDOWS_SERVICE_LAUNCHER_NAME, nativeName: WINDOWS_SERVICE_LAUNCHER_EXECUTABLE },
] as const;
const RECORD = ".flywheel-install.json";
const RECORD_MAX_BYTES = 4096;
/** An executable renamed out of the way while it may still run. Nothing else in the directory is named this way. */
const RETIRED = /^\.flywheel-retired-[0-9a-f]{16}\.exe$/;
/** The private name each file this installer writes has before its rename,
 *  `.<name>.<pid>.<hex>`. The pid names its writer, so the name an
 *  interrupted write left is removed once that writer is gone. */
const PENDING = /^\.(?:flywheel(?:-service)?\.exe|flywheel-install\.json)\.([1-9][0-9]*)\.[0-9a-f]{16}$/;

/** The entries of the flat installation that a release before v0.0.11 kept in
 *  the launcher directory. An installer that converted one names in the record
 *  the entries it left while the flat build still ran, and a collection
 *  removes them. Compatibility: last written by v0.1.7. */
const RETIRING_NAMES: ReadonlySet<string> = new Set(["build.json", "fonts", "native", "webview"]);

/** What the launcher directory holds, proved before anything is placed: no
 *  launcher and no record, or this installer's record, with the launchers that
 *  are not in place. */
export type WindowsLauncherOwnership =
  | { readonly kind: "absent" }
  | { readonly kind: "launcher"; readonly missing: readonly ("console" | "service")[] };

export interface WindowsLaunchers {
  readonly console: Uint8Array;
  readonly service: Uint8Array;
}

/** The launcher directory refuses this installation. */
class WindowsLauncherError extends Error {}

function refuse(message: string): never {
  throw new WindowsLauncherError(message);
}

/** The record this installer writes, as exact text: the versions layout, and
 *  the entries still waiting for collection. The layout owns every
 *  launcher in `WINDOWS_LAUNCHERS`, although `owns` names only the console
 *  launcher. The text is frozen: a rollback returns the account to an earlier
 *  build, whose installer accepts only the exact text it wrote, so a record
 *  that named the service launcher would refuse every later installation
 *  that build attempts. */
function launcherRecord(retiring: readonly string[]): string {
  return JSON.stringify(retiring.length === 0
    ? { installedBy: "flywheel", layout: "versions", owns: [WINDOWS_LAUNCHER_NAME] }
    : { installedBy: "flywheel", layout: "versions", owns: [WINDOWS_LAUNCHER_NAME], retiring: [...retiring].sort() });
}

/** The entries that the install record leaves for collection, or nothing when
 *  the directory holds no record. The record is read only when its text is
 *  exactly one this build knows. Anything else is a layout of an earlier or a
 *  newer Flywheel, or of something else, and is reported and refused rather
 *  than guessed at or overwritten. */
function readRecord(directory: ContainedDirectory, wrapperDir: string): readonly string[] | undefined {
  let raw: Buffer | undefined;
  try {
    raw = directory.readFile(RECORD, RECORD_MAX_BYTES);
  } catch (error) {
    refuse(`${JSON.stringify(path.join(wrapperDir, RECORD))} is not an install record this installer can read: ${errorMessage(error)}`);
  }
  if (raw === undefined) return undefined;
  const text = raw.toString("utf8");
  const retiring = recognizedRecord(text);
  if (retiring) return retiring;
  log.warn("the Windows install record states a layout this build does not know", { wrapperDir, bytes: raw.byteLength });
  refuse(`${JSON.stringify(path.join(wrapperDir, RECORD))} states an installation this version of Flywheel does not know, so nothing was changed. If a newer Flywheel wrote it, install that version. Otherwise delete the Flywheel files in ${JSON.stringify(wrapperDir)}, then run the installer again.`);
}

function recognizedRecord(text: string): readonly string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const retiring: unknown = "retiring" in parsed ? parsed.retiring : [];
  if (!Array.isArray(retiring) || !retiring.every((name) => typeof name === "string" && RETIRING_NAMES.has(name))) return undefined;
  return text === launcherRecord(retiring) ? retiring : undefined;
}

/** What the launcher directory holds, read before anything is placed so an
 *  entry this installer did not write refuses the whole installation instead
 *  of half of it.
 *
 *  A build that carries no launcher under the names this build knows, as a
 *  later release may, is installed when both launchers are already in place:
 *  they read `current`, so they run its build. A directory that needs a
 *  launcher placed refuses it here, before anything moves. */
export function proveWindowsLauncher(directory: ContainedDirectory, wrapperDir: string, launchers: WindowsLaunchers | undefined): WindowsLauncherOwnership {
  const ownership = launcherOwnership(directory, wrapperDir);
  if (launchers === undefined && (ownership.kind === "absent" || ownership.missing.length > 0)) {
    refuse("the build carries no Windows launcher, and this directory needs one placed");
  }
  return ownership;
}

function launcherOwnership(directory: ContainedDirectory, wrapperDir: string): WindowsLauncherOwnership {
  if (readRecord(directory, wrapperDir) !== undefined) {
    return { kind: "launcher", missing: WINDOWS_LAUNCHERS.filter(({ installedName }) => !directory.hasEntry(installedName)).map(({ kind }) => kind) };
  }
  for (const { installedName } of WINDOWS_LAUNCHERS) {
    if (directory.hasEntry(installedName)) refuse(`${JSON.stringify(path.join(wrapperDir, installedName))} is not a Flywheel entry this installer may replace. Move it away, then run the installer again.`);
  }
  return { kind: "absent" };
}

/** Place the activated build's launchers over the entries the same ownership
 *  proof still admits. The build is already active, so a launcher being
 *  replaced reaches a runnable build right up to the rename that replaces it.
 *  `launchers` are the ones the build carries, or nothing when it carries none
 *  under the names this build knows.
 *
 *  An empty directory states its record first, because a launcher that no
 *  record claims is one no later installation may replace. */
export async function publishWindowsLauncher(directory: ContainedDirectory, wrapperDir: string, ownership: WindowsLauncherOwnership, launchers: WindowsLaunchers | undefined): Promise<void> {
  const found = proveWindowsLauncher(directory, wrapperDir, launchers);
  if (found.kind !== ownership.kind
    || (found.kind === "launcher" && ownership.kind === "launcher" && found.missing.join(",") !== ownership.missing.join(","))) {
    refuse("the launcher installation changed while the build was being prepared");
  }
  // The proof above admits no launchers only where both are in place.
  if (launchers === undefined) return;
  if (ownership.kind === "absent") writeRecord(directory, launcherRecord([]));
  await placeLaunchers(directory, launchers);
}

async function placeLaunchers(directory: ContainedDirectory, launchers: WindowsLaunchers): Promise<void> {
  for (const { kind, installedName } of WINDOWS_LAUNCHERS) {
    const launcher = launchers[kind];
    if (!sameLauncher(directory, installedName, launcher)) await placeLauncher(directory, installedName, launcher);
  }
}

function sameLauncher(directory: ContainedDirectory, name: string, launcher: Uint8Array): boolean {
  try {
    // A file larger than the launcher cannot be it, so the read stops there.
    return directory.readFile(name, launcher.byteLength)?.equals(launcher) === true;
  } catch {
    return false;
  }
}

/** The new launcher under a private name, then the one in place renamed to a
 *  retired name, because Windows refuses to replace an executable that runs,
 *  then the new one renamed into its place. Each rename retries a sharing
 *  refusal for a bounded time (`renameInto`). A failed swap puts the previous
 *  launcher back, always removes the private copy, and answers the failure
 *  that stopped it. */
async function placeLauncher(directory: ContainedDirectory, name: string, launcher: Uint8Array): Promise<void> {
  if (sameLauncher(directory, name, launcher)) return;
  const pending = pendingName(name);
  await directory.writeStreamExclusive(pending, [launcher], { maxBytes: launcher.byteLength });
  let retired: string | undefined;
  try {
    if (directory.hasEntry(name)) {
      retired = `.flywheel-retired-${randomBytes(8).toString("hex")}.exe`;
      directory.renameInto(name, directory, retired);
    }
    directory.renameInto(pending, directory, name);
  } catch (error) {
    if (retired !== undefined) restoreLauncher(directory, name, retired);
    try {
      directory.removeFile(pending);
    } catch (cleanup) {
      log.warn("the private copy of the Windows launcher could not be removed; a later collection removes it", { error: errorMessage(cleanup) });
    }
    throw error;
  }
  log.info("Windows launcher placed", { replaced: retired !== undefined });
}

function restoreLauncher(directory: ContainedDirectory, name: string, retired: string): void {
  try {
    if (!directory.hasEntry(name)) directory.renameInto(retired, directory, name);
  } catch (error) {
    log.warn("the previous Windows launcher could not be put back; the next installation resumes the swap", { error: errorMessage(error) });
  }
}

function writeRecord(directory: ContainedDirectory, text: string): void {
  directory.publishFileThrough(pendingName(RECORD), RECORD, text);
}

function pendingName(name: string): string {
  return `.${name.replace(/^\./, "")}.${process.pid}.${randomBytes(8).toString("hex")}`;
}

/** The launchers the account's active build carries, which are the launchers a
 *  finished installation placed. */
export function activeLaunchers(userDataRoot: string, platformArch: string): WindowsLaunchers | undefined {
  const build = activeBuildDir(userDataRoot);
  if (build === undefined) return undefined;
  try {
    return {
      console: new Uint8Array(readFileSync(path.join(build, NATIVE_DIR, platformArch, WINDOWS_LAUNCHER_EXECUTABLE))),
      service: new Uint8Array(readFileSync(path.join(build, NATIVE_DIR, platformArch, WINDOWS_SERVICE_LAUNCHER_EXECUTABLE))),
    };
  } catch {
    return undefined;
  }
}

/** Remove what the launcher directory no longer needs, once nothing runs it:
 *  each private copy whose writer is gone, each retired executable Windows
 *  now lets be deleted, and then, when no retired executable is left and
 *  both installed launchers match the active build, the entries the record
 *  leaves for collection. A deletion Windows refuses is an executable that
 *  still runs, which the next collection tries again. */
export function collectWindowsLauncherDirectory(wrapperDir: string, launchers: WindowsLaunchers | undefined): void {
  withLauncherDirectory(wrapperDir, (directory) => {
    for (const name of directory.entryNames()) {
      const [, writer] = PENDING.exec(name) ?? [];
      if (writer !== undefined && !isProcessAlive(Number(writer))) directory.removeFile(name);
    }
    let running = 0;
    for (const name of directory.entryNames().filter((entry) => RETIRED.test(entry))) {
      try {
        directory.removeFile(name);
      } catch (error) {
        running += 1;
        log.debug("a retired Windows executable still runs", { name, error: errorMessage(error) });
      }
    }
    if (running > 0 || launchers === undefined || WINDOWS_LAUNCHERS.some(({ kind, installedName }) => !sameLauncher(directory, installedName, launchers[kind]))) return;
    const retiring = readRecord(directory, wrapperDir) ?? [];
    if (retiring.length === 0) return;
    for (const name of retiring) directory.removeTree(name);
    writeRecord(directory, launcherRecord([]));
    log.info("flat Windows installation collected", { wrapperDir, entries: retiring.length });
  });
}

/** Whether a collection of the launcher directory would find anything to
 *  try: one read of the directory, which removes nothing. A retired
 *  executable that still runs answers true until it ends, because only a
 *  deletion can tell a running executable from a free one. */
export function windowsLauncherCollectionPending(wrapperDir: string): boolean {
  try {
    return withLauncherDirectory(wrapperDir, (directory) => {
      const entries = directory.entryNames();
      if (entries.some((entry) => RETIRED.test(entry) || PENDING.test(entry))) return true;
      return (readRecord(directory, wrapperDir) ?? []).length > 0;
    }) ?? false;
  } catch (error) {
    log.debug("the Windows launcher directory could not be surveyed", { error: errorMessage(error) });
    return false;
  }
}

function withLauncherDirectory<T>(wrapperDir: string, use: (directory: ContainedDirectory) => T): T | undefined {
  const directory = openExistingContainedDirectory(path.dirname(wrapperDir), [path.basename(wrapperDir)], { noFollowBase: true });
  if (directory === undefined) return undefined;
  try {
    return use(directory);
  } finally {
    directory.close();
  }
}
