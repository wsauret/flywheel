/** Descriptor-contained storage for account-global authentication profiles. */

import { lstatSync, readdirSync, type Stats, watch as watchDirectory } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { coalescedRuns } from "../../../async/coalesced-runs.js";
import { acquireLockIn, releaseLockIn } from "../../../process/locks/ownership-file-lock.js";
import type { ContainedDirectory } from "../../../platform/files/descriptor-directory/descriptor-directory-contract.js";
import { openContainedDirectory, openExistingContainedDirectory } from "../../../platform/files/descriptor-directory.js";
import { lockedJsonRevision } from "./locked-json-store.js";
import { AUTH_STORE_FILE, MAX_AUTH_STORE_BYTES } from "./auth-store-types.js";
import { AUTH_PROFILE_RETIREMENTS_FILE, readAuthProfileRetirements, retireAuthProfile, type AuthProfileRetirements } from "./auth-profile-retirements.js";
import { ensurePrivateRootDirectory } from "../../../platform/files/private-path.js";
import { authProfileDirectories, isAuthProfileDisplayName, requireAuthProfileDisplayName, requireAuthProfileId } from "../../../platform/files/paths.js";
import { heldDirectoryDerivation, leaseDirectoryWatch, noteDirectoryChange, type DirectoryWatchLease } from "../../../platform/files/watched-directory-values.js";

const AUTH_DIRECTORY = "auth";
const PROFILES_DIRECTORY = "profiles";
const PROFILE_LOCKS_DIRECTORY = "profile-locks";
const LOCK_FILE = ".profiles.lock";
const STICKY_FILE = ".active-profile";
const PROFILE_FILE = "profile.json";
const MAX_MARKER_BYTES = 1024;
const MAX_PROFILE_BYTES = 16 * 1024;
const DEFAULT_PROFILE = "default";
const AUTHORITY_WATCH_DEBOUNCE_MS = 25;
const AUTHORITY_WATCH_REVALIDATE_MS = 250;
/** What a catalog inspection reads: the markers, the profile listing, and each listed profile's metadata. */
const CATALOG_INSPECTION = heldDirectoryDerivation<AuthProfileInspection>([STICKY_FILE, AUTH_PROFILE_RETIREMENTS_FILE, PROFILES_DIRECTORY], { listed: listedProfileMetadata });
const UNREADABLE_REVISION = "unreadable";
/** The revision of a profile's auth file as its watch reads it through the profile's descriptor. A refused read
 *  depends on more than the file, so it is read again each time. */
const AUTH_FILE_REVISION = heldDirectoryDerivation<string>([AUTH_STORE_FILE], { holds: (revision) => revision !== UNREADABLE_REVISION });

export interface AuthProfileDescriptor {
  readonly id: string;
  readonly displayName: string;
}

export interface AuthProfileInspection {
  readonly profiles: readonly AuthProfileDescriptor[];
  readonly stickyProfile: string | undefined;
  readonly retirements: AuthProfileRetirements;
}

/** Find a live stored profile or the unretired logical Default, without creating a directory. */
export function findLogicalAuthProfile(profiles: readonly AuthProfileDescriptor[], retirements: AuthProfileRetirements, id: string): AuthProfileDescriptor | undefined {
  return profiles.find((profile) => profile.id === id)
    ?? (id === DEFAULT_PROFILE && retirements[id] === undefined ? { id, displayName: "Default" } : undefined);
}

export interface ActiveProfileWatcherOptions {
  readonly debounceMs?: number;
  readonly revalidateMs?: number;
  readonly watchDirectory?: (directory: string, onChanged: (name?: string) => void) => { close: () => void };
}

export interface ActiveProfileWatcher {
  dispose(): void;
}

/** A path-based mutation names a profile directory that no longer exists. */
export class AuthProfileDirectoryNotFoundError extends Error {
  readonly _tag = "AuthProfileDirectoryNotFoundError" as const;
  readonly directory: string;

  constructor(directory: string) {
    super(`auth profile directory does not exist: ${directory}`);
    this.directory = directory;
  }
}

/** Access to one admitted immutable profile directory. The caller closes it. */
export class AuthProfileAccess {
  readonly #directory: ContainedDirectory;
  readonly #lockDirectory: ContainedDirectory;
  readonly #lockName: string;
  readonly authDirectory: string;

  constructor(directory: ContainedDirectory, lockDirectory: ContainedDirectory, profileId: string, authDirectory: string) {
    this.#directory = directory;
    this.#lockDirectory = lockDirectory;
    this.#lockName = profileLockName(profileId);
    this.authDirectory = authDirectory;
  }

  readFile(name: string, maxBytes: number): Buffer | undefined {
    return this.#directory.readFile(name, maxBytes);
  }

  /** A returned failure follows a publication that may have landed; a throw precedes it. */
  writeFile(name: string, content: string): void {
    const failure = this.#directory.writeFile(name, content);
    noteDirectoryChange(this.authDirectory, name);
    if (failure !== undefined) throw failure;
  }

  /** The entry can be gone when the directory sync after it throws. */
  removeFile(name: string): void {
    try { this.#directory.removeFile(name); } finally { noteDirectoryChange(this.authDirectory, name); }
  }

  async withLock<T>(use: () => T | Promise<T>): Promise<T> {
    const hold = await acquireLockIn(this.#lockDirectory, this.#lockName);
    try {
      return await use();
    } finally {
      await releaseLockIn(this.#lockDirectory, hold);
    }
  }

  close(): void {
    this.#directory.close();
    this.#lockDirectory.close();
  }
}

/** Admit an existing profile directory without creating a missing component. */
export function openExistingAuthProfileDirectory(directory: string): AuthProfileAccess {
  const resolved = resolve(directory);
  const id = requireAuthProfileId(basename(resolved));
  const parentPath = dirname(resolved);
  const profile = openExistingContainedDirectory(parentPath, [basename(resolved)], { noFollowBase: true, privateDirectories: true });
  if (profile === undefined) throw new AuthProfileDirectoryNotFoundError(resolved);
  const parent = openExistingContainedDirectory(dirname(parentPath), [basename(parentPath)], { noFollowBase: true });
  if (parent === undefined) {
    profile.close();
    throw new AuthProfileDirectoryNotFoundError(resolved);
  }
  const locks = parent.openChild(PROFILE_LOCKS_DIRECTORY, { privateDirectories: true });
  parent.close();
  return new AuthProfileAccess(profile, locks, id, resolved);
}

export type AuthProfilePreRemove = (id: string) => Promise<() => void>;
/** Profile operations available only while the store owns its cross-process lock. */
export interface AuthProfileOperation {
  list(): readonly AuthProfileDescriptor[];
  retirements(): AuthProfileRetirements;
  /** Commit the transfer before cleanup. The destination must be stored. The source need not be: it can be the synthetic
   *  Default, or an id that only another computer's chats name. */
  retire(id: string, successorId: string): void;
  /** Remove only an unpublished profile that still contains metadata alone. */
  discardUnpublished(id: string): Promise<void>;
  create(id: string, displayName?: string): AuthProfileAccess;
  open(id: string): AuthProfileAccess | undefined;
  rename(id: string, displayName: string): void;
  delete(id: string, preRemove?: AuthProfilePreRemove): Promise<void>;
  readStickyProfile(): string | undefined;
  writeStickyProfile(id: string): void;
}

/** Owns profile enumeration, metadata, and descriptor-backed access. */
export class AuthProfileStore {
  readonly #userDataRoot: string;
  /** The directory whose files `inspect` derives from. */
  readonly #catalogPath: string;

  constructor(userDataRoot: string) {
    this.#userDataRoot = userDataRoot;
    this.#catalogPath = resolve(userDataRoot, AUTH_DIRECTORY);
  }

  /** Observe catalog metadata publications, including creation of a missing auth directory.
   * The watcher carries no catalog state and never creates storage. While it watches the
   * auth directory itself, it also holds the selection data that `inspect` reads. */
  watchCatalog(onChange: () => void, onError: (error: unknown) => void, options: { readonly revalidateMs?: number } = {}): ActiveProfileWatcher {
    const authPath = this.#catalogPath;
    let disposed = false;
    let watchedPath = "";
    let watcher: ReturnType<typeof watchDirectory> | undefined;
    let lease: DirectoryWatchLease | undefined;
    let revalidation: ReturnType<typeof setInterval> | undefined;
    const stopHolding = (): void => { clearInterval(revalidation); lease?.release(); };
    const arm = (): void => {
      let directory = authPath;
      while (lstatSync(directory, { throwIfNoEntry: false }) === undefined) directory = dirname(directory);
      if (directory === watchedPath) return;
      watcher?.close();
      stopHolding();
      watchedPath = directory;
      lease = undefined;
      watcher = watchDirectory(directory, { recursive: directory === authPath }, (_event, filename) => {
        if (disposed) return;
        try {
          if (watchedPath !== authPath) {
            const nextComponent = relative(watchedPath, authPath).replaceAll("\\", "/").split("/")[0];
            if (filename !== null && filename.toString() !== nextComponent) return;
            arm();
            onChange();
            return;
          }
          const name = filename?.toString().replaceAll("\\", "/");
          if (name === `${PROFILES_DIRECTORY}/${PROFILE_LOCKS_DIRECTORY}`) return;
          const catalogEntry = name === undefined || name === AUTH_PROFILE_RETIREMENTS_FILE || name === PROFILES_DIRECTORY
            || /^profiles\/[^/]+(?:\/profile\.json)?$/.test(name);
          if (catalogEntry || name === STICKY_FILE) lease?.changed();
          if (catalogEntry) onChange();
        } catch (error) { onError(error); }
      });
      watcher.on("error", (error) => { stopHolding(); onError(error); });
      watcher.unref();
      if (directory !== authPath) return;
      const held = leaseDirectoryWatch(authPath);
      lease = held;
      revalidation = setInterval(coalescedRuns(() => held.revalidate(true)), options.revalidateMs ?? AUTHORITY_WATCH_REVALIDATE_MS).unref();
    };
    arm();
    return { dispose: () => { disposed = true; watcher?.close(); stopHolding(); } };
  }

  /** Observe active-profile marker publications. */
  watchActiveProfile(onChange: () => void, options: ActiveProfileWatcherOptions = {}): ActiveProfileWatcher {
    const stickyFile = resolve(this.#userDataRoot, AUTH_DIRECTORY, STICKY_FILE);
    return revalidatingDirectoryWatch(dirname(stickyFile), {
      baseline: publishedIdentitySync(stickyFile),
      examine: () => publishedIdentity(stickyFile),
      changed: onChange,
    }, options);
  }

  /** Observe one admitted profile's exact auth bytes without following a replacement directory.
   *  While it watches, it also holds the values that requests derive from the profile's files
   *  (`heldDirectoryDerivation`), and its periodic revalidation keeps them fresh. Its own revision of the
   *  auth file is one of those values, so a period in which the file kept its identity reads nothing. The
   *  hold ends when another directory takes the path, and the watch then reads through its descriptor each time. */
  watchAuthFile(profileDirectory: string, onChange: () => void, options: ActiveProfileWatcherOptions = {}): ActiveProfileWatcher {
    const access = openExistingAuthProfileDirectory(profileDirectory);
    const revision = (): string => AUTH_FILE_REVISION.read(profileDirectory, () => {
      try {
        return lockedJsonRevision(access.readFile(AUTH_STORE_FILE, MAX_AUTH_STORE_BYTES));
      } catch {
        return UNREADABLE_REVISION;
      }
    });
    const lease = leaseDirectoryWatch(profileDirectory);
    const watcher = revalidatingDirectoryWatch(profileDirectory, {
      event: (name) => { lease.changed(name); },
      failed: () => { lease.release(); },
      tick: (watching) => lease.revalidate(watching),
      baseline: revision(),
      examine: revision,
      // A value that was held after the last event can predate a change whose own event was lost, so `onChange` must not read it.
      changed: () => { lease.changed(AUTH_STORE_FILE); onChange(); },
    }, options);
    let disposed = false;
    return { dispose: () => { if (disposed) return; disposed = true; watcher.dispose(); lease.release(); access.close(); } };
  }

  /** Own one uninterrupted profile mutation window. */
  async withOperation<T>(use: (operation: AuthProfileOperation) => T | Promise<T>): Promise<T> {
    const auth = this.#openAuth(true);
    if (auth === undefined) throw new Error("created auth directory is absent");
    try {
      const hold = await acquireLockIn(auth, LOCK_FILE);
      try {
        readAuthProfileRetirements(auth);
        return await use(this.#operation(auth));
      } finally {
        await releaseLockIn(auth, hold);
      }
    } finally {
      auth.close();
    }
  }

  async list(): Promise<readonly AuthProfileDescriptor[]> {
    const auth = this.#openAuth(false);
    if (auth === undefined) return [];
    try {
      return await this.#withLock(auth, () => this.#list(auth));
    } finally {
      auth.close();
    }
  }

  /** Read profile selection data without creating, locking, or changing permissions.
   *  Every session change inspects, so the result is held while a catalog watch confirms the auth directory. */
  inspect(): AuthProfileInspection {
    return CATALOG_INSPECTION.read(this.#catalogPath, () => this.#inspectNow());
  }

  #inspectNow(): AuthProfileInspection {
    const auth = openExistingContainedDirectory(this.#userDataRoot, [AUTH_DIRECTORY], { noFollowBase: true });
    if (auth === undefined) return { profiles: [], stickyProfile: undefined, retirements: Object.freeze(Object.create(null)) };
    try {
      const bytes = auth.readFile(STICKY_FILE, MAX_MARKER_BYTES);
      return {
        profiles: this.#list(auth),
        retirements: readAuthProfileRetirements(auth),
        stickyProfile: bytes === undefined ? undefined : requireAuthProfileId(bytes.toString("utf8")),
      };
    } finally {
      auth.close();
    }
  }

  async create(id: string, displayName?: string): Promise<AuthProfileAccess> {
    return this.withOperation((operation) => operation.create(id, displayName));
  }

  async open(id: string): Promise<AuthProfileAccess | undefined> {
    return this.withOperation((operation) => operation.open(id));
  }

  async rename(id: string, displayName: string): Promise<void> {
    await this.withOperation((operation) => operation.rename(id, displayName));
  }

  async delete(id: string, preRemove?: AuthProfilePreRemove): Promise<void> {
    await this.withOperation((operation) => operation.delete(id, preRemove));
  }

  async readStickyProfile(): Promise<string | undefined> {
    const auth = this.#openAuth(false);
    if (auth === undefined) return undefined;
    try {
      return this.#operation(auth).readStickyProfile();
    } finally {
      auth.close();
    }
  }

  async writeStickyProfile(id: string): Promise<void> {
    requireAuthProfileId(id);
    const auth = this.#openAuth(true);
    if (auth === undefined) throw new Error("created auth directory is absent");
    try {
      await this.#withLock(auth, () => { this.#operation(auth).writeStickyProfile(id); });
    } finally {
      auth.close();
    }
  }

  #list(auth: ContainedDirectory): readonly AuthProfileDescriptor[] {
    const retired = readAuthProfileRetirements(auth);
    const profiles = auth.openExistingChild(PROFILES_DIRECTORY);
    if (profiles === undefined) return [];
    try {
      return [...authProfileDirectories(profiles.directoryEntryNames().filter((name) => name !== PROFILE_LOCKS_DIRECTORY))]
        .filter(([id]) => !Object.hasOwn(retired, id))
        .map(([id, name]) => {
          const profile = profiles.openExistingChild(name);
          if (profile === undefined) throw new Error(`auth profile does not exist: ${id}`);
          try {
            return readProfileDescriptor(profile, id, name);
          } finally {
            profile.close();
          }
        }).sort((left, right) => left.id.localeCompare(right.id));
    } finally {
      profiles.close();
    }
  }

  #profileLocks(auth: ContainedDirectory): ContainedDirectory {
    const profiles = auth.openChild(PROFILES_DIRECTORY, { privateDirectories: true });
    const locks = profiles.openChild(PROFILE_LOCKS_DIRECTORY, { privateDirectories: true });
    profiles.close();
    return locks;
  }

  /** Each mutation notes its catalog change before it returns, because a caller
   *  can yield between mutations of one operation while `inspect` reads. */
  #operation(auth: ContainedDirectory): AuthProfileOperation {
    const profiles = () => auth.openChild(PROFILES_DIRECTORY, { privateDirectories: true });
    const authDirectory = (name: string): string => resolve(this.#catalogPath, PROFILES_DIRECTORY, name);
    const directoryName = (directory: ContainedDirectory, id: string): string => authProfileDirectories(directory.directoryEntryNames()).get(id) ?? id;
    const changed = (name?: string): void => { noteDirectoryChange(this.#catalogPath, name); };
    return {
      list: () => this.#list(auth),
      retirements: () => readAuthProfileRetirements(auth),
      retire: (reference, successor) => {
        const id = requireAuthProfileId(reference);
        const successorId = requireAuthProfileId(successor);
        if (id === successorId || !this.#list(auth).some((profile) => profile.id === successorId)) throw new Error("profile transfer requires another live profile as its destination");
        try { retireAuthProfile(auth, id, successorId); } finally { changed(AUTH_PROFILE_RETIREMENTS_FILE); }
      },
      discardUnpublished: async (reference) => {
        const id = requireAuthProfileId(reference);
        const directory = profiles();
        const locks = this.#profileLocks(auth);
        const hold = await acquireLockIn(locks, profileLockName(id));
        try {
          const profile = directory.openExistingChild(id);
          if (profile === undefined) return;
          let safe: boolean;
          try {
            safe = profile.entryNames().every((name) => name === PROFILE_FILE);
          } finally {
            profile.close();
          }
          if (!safe) return;
          try { directory.removeTree(id); } finally { changed(); }
        } finally {
          await releaseLockIn(locks, hold);
          locks.close();
          directory.close();
        }
      },
      open: (reference) => {
        const id = requireAuthProfileId(reference);
        if (Object.hasOwn(readAuthProfileRetirements(auth), id)) return undefined;
        const directory = profiles();
        const name = directoryName(directory, id);
        const profile = directory.openExistingChild(name);
        directory.close();
        return profile === undefined ? undefined : new AuthProfileAccess(profile, this.#profileLocks(auth), id, authDirectory(name));
      },
      create: (reference, displayName) => {
        const id = requireAuthProfileId(reference);
        if (Object.hasOwn(readAuthProfileRetirements(auth), id)) throw new Error(`auth profile id is retired: ${id}`);
        if (displayName !== undefined) requireAuthProfileDisplayName(displayName);
        const directory = profiles();
        const existing = directory.openExistingChild(directoryName(directory, id));
        if (existing !== undefined) {
          existing.close();
          directory.close();
          throw new Error(`auth profile already exists: ${id}`);
        }
        const profile = directory.openChild(id, { privateDirectories: true });
        directory.close();
        // The metadata write follows without a yield, so this note is before any reader.
        changed();
        try {
          if (displayName !== undefined) writeProfileMetadata(profile, displayName);
          return new AuthProfileAccess(profile, this.#profileLocks(auth), id, authDirectory(id));
        } catch (error) {
          profile.close();
          throw error;
        }
      },
      delete: async (reference, preRemove) => {
        const id = requireAuthProfileId(reference);
        const directory = profiles();
        const name = directoryName(directory, id);
        const profile = directory.openExistingChild(name);
        if (profile === undefined) {
          directory.close();
          if (Object.hasOwn(readAuthProfileRetirements(auth), id)) return;
          throw new Error(`auth profile does not exist: ${id}`);
        }
        profile.close();
        const locks = this.#profileLocks(auth);
        const hold = await acquireLockIn(locks, profileLockName(id));
        try {
          const removed = await preRemove?.(id);
          try {
            directory.removeTree(name);
          } finally {
            changed();
            noteDirectoryChange(authDirectory(name));
            removed?.();
          }
        } finally {
          await releaseLockIn(locks, hold);
          locks.close();
          directory.close();
        }
      },
      rename: (reference, displayName) => {
        const id = requireAuthProfileId(reference);
        requireAuthProfileDisplayName(displayName);
        const directory = profiles();
        try {
          const name = directoryName(directory, id);
          const profile = directory.openExistingChild(name);
          if (profile === undefined) throw new Error(`auth profile does not exist: ${id}`);
          try {
            writeProfileMetadata(profile, displayName);
          } finally {
            changed(`${PROFILES_DIRECTORY}/${name}/${PROFILE_FILE}`);
            profile.close();
          }
        } finally {
          directory.close();
        }
      },
      readStickyProfile: () => {
        const bytes = auth.readFile(STICKY_FILE, MAX_MARKER_BYTES);
        return bytes === undefined ? undefined : requireAuthProfileId(bytes.toString("utf8"));
      },
      writeStickyProfile: (id) => {
        const failure = auth.writeFile(STICKY_FILE, requireAuthProfileId(id));
        changed(STICKY_FILE);
        if (failure !== undefined) throw failure;
      },
    };
  }

  #openAuth(create: boolean): ContainedDirectory | undefined {
    if (create) ensurePrivateRootDirectory(this.#userDataRoot);
    return (create ? openContainedDirectory : openExistingContainedDirectory)(this.#userDataRoot, [AUTH_DIRECTORY], { noFollowBase: true, privateDirectories: true });
  }

  async #withLock<T>(auth: ContainedDirectory, use: () => T | Promise<T>): Promise<T> {
    const hold = await acquireLockIn(auth, LOCK_FILE);
    try {
      return await use();
    } finally {
      await releaseLockIn(auth, hold);
    }
  }
}

/** Examines what a directory's file states after each burst of directory
 *  events and once each revalidation period, which stays the freshness
 *  guarantee when the platform watch cannot arm or stops delivering, and calls
 *  `changed` when an examination differs from the one before it. `baseline` is
 *  the first of them, taken by the caller before the watch arms, so a change
 *  that the watch misses while it arms differs at the first revalidation.
 *  `tick` runs first in each period only, with `watching` stating that the
 *  watch armed. Neither `tick` nor `examine` rejects, and neither makes a
 *  synchronous file call while nothing changed. One examination runs at a time,
 *  so each compares with what the one before it saw. */
function revalidatingDirectoryWatch(directory: string, handlers: {
  readonly event?: (name?: string) => void;
  readonly failed?: () => void;
  readonly tick?: (watching: boolean) => Promise<void>;
  readonly baseline: string;
  readonly examine: () => string | Promise<string>;
  readonly changed: () => void;
}, options: ActiveProfileWatcherOptions): ActiveProfileWatcher {
  let pending: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let close: (() => void) | undefined;
  let observed = handlers.baseline;
  const revalidate = coalescedRuns(async () => {
    if (disposed) return;
    const next = await handlers.examine();
    if (disposed || next === observed) return;
    observed = next;
    handlers.changed();
  });
  const schedule = (name?: string): void => {
    if (disposed) return;
    handlers.event?.(name);
    clearTimeout(pending);
    pending = setTimeout(revalidate, options.debounceMs ?? AUTHORITY_WATCH_DEBOUNCE_MS);
    pending.unref();
  };
  const watch = options.watchDirectory ?? ((watched: string, onChanged: (name?: string) => void) => {
    const watcher = watchDirectory(watched, (_event, name) => { onChanged(name ?? undefined); });
    watcher.on("error", () => { handlers.failed?.(); });
    watcher.unref();
    return { close: () => watcher.close() };
  });
  try {
    close = watch(directory, schedule).close;
  } catch {
    // Revalidation remains the freshness guarantee when a platform watch cannot arm.
  }
  const revalidation = setInterval(coalescedRuns(async () => {
    await handlers.tick?.(close !== undefined);
    await revalidate();
  }), options.revalidateMs ?? AUTHORITY_WATCH_REVALIDATE_MS);
  revalidation.unref();
  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearInterval(revalidation);
      clearTimeout(pending);
      close?.();
    },
  };
}

/** The metadata file of each profile listed in the auth directory `authPath`. */
function listedProfileMetadata(authPath: string): readonly string[] {
  const profiles = join(authPath, PROFILES_DIRECTORY);
  const ids = lstatSync(profiles, { throwIfNoEntry: false })?.isDirectory() === true ? readdirSync(profiles).filter((id) => id !== PROFILE_LOCKS_DIRECTORY) : [];
  return ids.map((id) => `${PROFILES_DIRECTORY}/${id}/${PROFILE_FILE}`);
}

function profileLockName(id: string): string {
  return `.profile.${id}.lock`;
}

function identityOf(stats: Stats | undefined): string {
  return stats === undefined ? "" : `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
}

/** Which file is published at `file` now: `""` when there is none or it cannot be examined. */
async function publishedIdentity(file: string): Promise<string> {
  try {
    return identityOf(await lstat(file));
  } catch {
    return "";
  }
}

/** `publishedIdentity` for the baseline that a watch takes before it arms. */
function publishedIdentitySync(file: string): string {
  try {
    return identityOf(lstatSync(file, { throwIfNoEntry: false }));
  } catch {
    return "";
  }
}

/** A profile with no metadata of its own shows the spelling of its directory, which is what the person typed. */
function readProfileDescriptor(profile: ContainedDirectory, id: string, directoryName: string): AuthProfileDescriptor {
  const unnamed = { id, displayName: directoryName === DEFAULT_PROFILE ? "Default" : directoryName };
  const bytes = profile.readFile(PROFILE_FILE, MAX_PROFILE_BYTES);
  if (bytes === undefined) return unnamed;
  try {
    const metadata: unknown = JSON.parse(bytes.toString("utf8"));
    if (typeof metadata === "object" && metadata !== null && Object.keys(metadata).length === 1 && "displayName" in metadata && typeof metadata.displayName === "string" && isAuthProfileDisplayName(metadata.displayName)) {
      return { id, displayName: metadata.displayName };
    }
  } catch {
    // Invalid metadata must not put terminal control characters on a display surface.
  }
  return unnamed;
}

function writeProfileMetadata(profile: ContainedDirectory, displayName: string): void {
  const failure = profile.writeFile(PROFILE_FILE, JSON.stringify({ displayName }));
  if (failure !== undefined) throw failure;
}
