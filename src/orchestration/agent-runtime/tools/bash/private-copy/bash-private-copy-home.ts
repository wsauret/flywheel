/**
 * The home of a private project copy: the directories of it that Flywheel
 * creates and a command can replace, and the removal of a copy. The copy and
 * the pool that owns it both read a home through this file.
 */

import { lstatSync, mkdirSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Log } from "../../../../../infra/diagnostics/log.js";
import { EVENT_IGNORED_DIR, PRIVATE_COPY_RECORD } from "../../../../../infra/platform/files/paths.js";
import { errnoCode } from "../../../../../infra/platform/files/system-error.js";
import type { RuntimePlatform } from "../bash-script.js";

const log = Log.create({ service: "bash-private-copy" });

/** The entries of a home `<parent>/mutations/<id>` that Flywheel creates: the
 *  directory of the copies and the home. A command can replace either, by a
 *  link, a junction, or a file. The parent is the session scratch directory
 *  or the system temporary directory, which can be a person's own link, so
 *  it is never checked or removed. */
export function homeChain(home: string): readonly [mutations: string, home: string] {
  return [dirname(home), home];
}

/** The first of `paths`, in order, that is not a real directory. Reads with
 *  `lstat` only, so a link or junction is never followed, and a path below a
 *  replaced one is never read. A path that cannot be read counts as replaced. */
export function firstReplaced(paths: readonly string[]): { readonly path: string; readonly kind: "link" | "other" | "missing" } | undefined {
  for (const path of paths) {
    let stats;
    try {
      stats = lstatSync(path, { throwIfNoEntry: false });
    } catch {
      return { path, kind: "other" };
    }
    if (stats?.isDirectory()) continue;
    return { path, kind: stats?.isSymbolicLink() ? "link" : stats ? "other" : "missing" };
  }
  return undefined;
}

/** Removes `path`, unless an entry of `chain`, the directories that lead to
 *  it, is no longer a real directory. Such an entry is removed itself, never
 *  joined through. Answers whether `path` was removed. */
async function removeBelow(chain: readonly string[], path: string): Promise<boolean> {
  const replaced = firstReplaced(chain);
  if (!replaced) {
    await rm(path, { recursive: chain.includes(path), force: true, maxRetries: 3 });
    return true;
  }
  if (replaced.kind !== "missing") {
    log.warn("private copy removal met a replaced directory; only the replacement is removed", { kind: replaced.kind });
    await rm(replaced.path, { force: true, maxRetries: 3 });
  }
  return false;
}

/** Renames `home` into the sibling folder whose file events macOS ignores
 *  (`EVENT_IGNORED_DIR`), and answers its new place with the chain of
 *  directories to it, or `undefined` when it stays where it is. A command can replace that folder
 *  too, so a home is never renamed through one that is not a real directory.
 *  The folder stays after the deletion: removing it could fail the rename of
 *  another deletion of the session. The scratch sweep removes it once idle. */
function renameIntoIgnored(home: string): { readonly chain: readonly string[]; readonly home: string } | undefined {
  const mutations = dirname(home);
  const ignored = join(mutations, EVENT_IGNORED_DIR);
  if (firstReplaced(homeChain(home))) return undefined;
  try {
    // Recursive, so that a folder that exists is not an error.
    mkdirSync(ignored, { recursive: true });
    const replaced = firstReplaced([ignored]);
    if (!replaced) {
      const renamed = join(ignored, basename(home));
      renameSync(home, renamed);
      return { chain: [mutations, ignored, renamed], home: renamed };
    }
    log.warn("private copy is deleted in place", { ignoredFolder: replaced.kind });
  } catch (error) {
    log.warn("private copy is deleted in place", { code: errnoCode(error) });
  }
  return undefined;
}

/** Deletes the copy in `home` off the command's critical path. Links are
 *  removed, never followed. The record goes first: a home without one is a copy no landing
 *  can read, which the idle scratch sweep removes within an hour, so a copy
 *  whose files cannot be removed now, such as a full clone on Windows with a
 *  file still open, never waits for the sweep's large-entry rule. On macOS the
 *  home is then renamed to where its deletion sends no file events
 *  (`renameIntoIgnored`); when that fails, it is deleted in place. Before each
 *  step the chain of directories to the home is checked: an entry of it that
 *  is no longer a real directory is removed itself, never joined through, and
 *  the removal ends there. The returned promise settles when the removal
 *  ended; it never rejects. Only the pool that owns the copy calls this
 *  (`PrivateCopyPool.discard`), so its close waits for the removal. */
export async function discardPrivateCopy(home: string, platform: RuntimePlatform): Promise<void> {
  try {
    if (!await removeBelow(homeChain(home), join(home, PRIVATE_COPY_RECORD))) return;
    const place = (platform === "darwin" ? renameIntoIgnored(home) : undefined) ?? { chain: homeChain(home), home };
    await removeBelow(place.chain, place.home);
  } catch (error) {
    log.warn("private copy removal failed; the scratch sweep retries it", { home, error: error instanceof Error ? error.message : String(error) });
  }
}
