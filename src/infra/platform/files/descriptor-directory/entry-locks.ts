import { FFIType } from "bun:ffi";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { bindLibc, libcErrno, libcError } from "../../libc.js";
import { errnoCode } from "../system-error.js";

/** Kernel locks on directory entries, for the records that name a process.
 *
 *  A pid names a process only inside its own pid namespace, so a process in
 *  one container cannot ask the kernel by pid about a process in another one.
 *  Both have the same kernel, and it answers for a lock on a file that both
 *  can open: the lock lasts as long as a descriptor of its owner is open, and
 *  the kernel closes the descriptors of a process that ends for any reason.
 *
 *  Only Linux has pid namespaces, so no other platform has these locks. */
export interface EntryLocks {
  /** Creates `name` with `content` and holds its lock. The entry is locked
   *  before a byte is written, so a reader never finds a record that claims a
   *  lock and does not have it. `content` gets the device number of the locked
   *  file, or undefined where the file system refuses the lock; the entry then
   *  exists without one and nothing is held. A failure leaves no entry. */
  create(name: string, content: (device: number | undefined) => string): HeldEntryLock | undefined;
  /** Whether a process still holds the lock of `name`, whose record gives
   *  `device`. An absent entry is free. A device number names one mount of a
   *  file system in one kernel, and `another-device` is an entry read through
   *  another mount, whose kernel locks are not those of the writer: it proves
   *  nothing. Throws when the file system does not answer. */
  state(name: string, device: number): "held" | "free" | "another-device";
}

/** A lock that this process holds until it releases it or ends. */
export interface HeldEntryLock {
  release(): void;
}

/** The operations of one directory that its entry locks rest on. */
interface EntryAccess {
  open(name: string, flags: number, mode: number): number;
  remove(name: string): void;
}

/** `O_CLOEXEC`, which Node's constants do not have. A command that Flywheel
 *  starts and that outlives it would otherwise keep the lock. The number is
 *  the same on every Linux architecture that Flywheel runs on. */
const O_CLOEXEC = 0o2000000;
const NEW_ENTRY_FLAGS = constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | O_CLOEXEC;
const EXISTING_ENTRY_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | O_CLOEXEC;
const FILE_MODE = 0o600;

const LOCK_SHARED = 1;
const LOCK_EXCLUSIVE = 2;
const LOCK_WITHOUT_WAITING = 4;

let flock: ((fd: number, operation: number) => number) | null | undefined;

/** The entry locks of the directory that `access` opens, or undefined on a
 *  platform that has none. */
export function entryLocksOver(access: EntryAccess): EntryLocks | undefined {
  if (process.platform !== "linux") return undefined;
  if (flock === undefined) flock = bindLibc({ flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } })?.flock ?? null;
  const lock = flock;
  if (lock === null) return undefined;
  return {
    create(name, content) {
      const fd = access.open(name, NEW_ENTRY_FLAGS, FILE_MODE);
      let held = false;
      try {
        held = lock(fd, LOCK_EXCLUSIVE | LOCK_WITHOUT_WAITING) === 0;
        fchmodSync(fd, FILE_MODE);
        writeFileSync(fd, content(held ? fstatSync(fd).dev : undefined), "utf-8");
        fsyncSync(fd);
      } catch (error) {
        closeSync(fd);
        access.remove(name);
        throw error;
      }
      if (held) return { release: () => { closeSync(fd); } };
      closeSync(fd);
      return undefined;
    },
    state(name, device) {
      let fd: number;
      try {
        fd = access.open(name, EXISTING_ENTRY_FLAGS, 0);
      } catch (error) {
        if (errnoCode(error) === "ENOENT") return "free";
        throw error;
      }
      try {
        if (fstatSync(fd).dev !== device) return "another-device";
        // A shared lock, so two readers never take each other for the holder.
        if (lock(fd, LOCK_SHARED | LOCK_WITHOUT_WAITING) === 0) return "free";
        if (libcErrno() === osConstants.errno.EWOULDBLOCK) return "held";
        throw libcError("flock");
      } finally {
        closeSync(fd);
      }
    },
  };
}