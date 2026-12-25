import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { uptime } from "node:os";
import { basename, join } from "node:path";
import { openContainedDirectory } from "../../../../../src/infra/platform/files/descriptor-directory.js";
import type { EntryLocks } from "../../../../../src/infra/platform/files/descriptor-directory/entry-locks.js";
import * as systemIdentityModule from "../../../../../src/infra/process/kernel/system-identity.js";
import { containerIdentity, nameSystem, pidNamespace, systemIdentity } from "../../../../../src/infra/process/kernel/system-identity.js";
import { holdersOnOtherSystemsIn, liveSharedHoldersIn, registerSharedHolderIn, releaseSharedHolderIn, removeHoldersOnOtherSystemsIn, sharedHoldersIn, type LockDirectory } from "../../../../../src/infra/process/locks/lock-steps.js";
import { acquireDrainedGateIn, acquireLock, acquireLockSyncIn, releaseLock, releaseLockIn, tryAcquireLockSyncIn } from "../../../../../src/infra/process/locks/ownership-file-lock.js";
import { decodeHolderFields, processHolders } from "../../../../../src/infra/process/process-holder.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";
import { contentOf, memoryLockDirectory } from "../../../../helpers/lock-directory.js";

const temporaryDirectory = temporaryDirectories();

/** A pid no host gives to a process. */
const DEAD_PID = 2_147_483_647;

/** The fields of a record that a case changes. */
interface RecordChange {
  readonly pid?: number;
  readonly system?: string;
  readonly boot?: string | undefined;
  readonly start?: string;
  readonly pidns?: number | undefined;
  readonly container?: string | undefined;
  readonly flock?: number | undefined;
}

// The kernel of this system does not answer for a process on another one, such
// as a container that has the same folder, and neither do the locks of a store.
describe("holders on another system", () => {
  const GATE = "gate.lock";
  const OTHER_KIND = process.platform === "linux" ? "darwin" : "linux";
  const OTHER_BOOT = "0".repeat(32);
  /** This system by a name that tells it from every other one, as a Linux without a machine id does not have. */
  const THIS_SYSTEM = process.platform === "linux" ? "linux-ba9876543210" : process.platform;
  const identity = processHolders.own() ?? expect.unreachable("the kernel did not give this test process its identity");
  const systemStart = Date.now() - uptime() * 1000;
  /** The record of this process, as `fields` changes it, last written at `writtenAt`. */
  const holderIn = (path: string, fields: RecordChange, writtenAt = Date.now()): string => {
    const file = join(path, `${GATE}.shared.${randomUUID()}`);
    const { v, start, boot } = identity;
    writeFileSync(file, JSON.stringify({ pid: process.pid, owner: "other", v, start, boot, ...fields }));
    utimesSync(file, writtenAt / 1000, writtenAt / 1000);
    return file;
  };

  test("a new record names its system, and the decoder of v0.1.7 still reads its holder", async () => {
    const lockPath = join(temporaryDirectory("other-system-record-"), "auth.json.lock");
    const lock = await acquireLock(lockPath);
    const record: { pid: number; system?: unknown; v?: unknown; start?: unknown; boot?: unknown } = JSON.parse(readFileSync(lockPath, "utf-8"));
    expect(record.system).toBe(systemIdentity());
    expect(decodeHolderFields(record.pid, record)).toEqual({ kind: "identified", pid: process.pid, identity });
    releaseLock(lock);
  });

  test.each([
    { name: "a record that names another system", fields: { system: OTHER_KIND }, writtenAt: Date.now(), elsewhere: true },
    { name: "one that is older than the start of this system", fields: { system: OTHER_KIND, boot: OTHER_BOOT }, writtenAt: systemStart - 86_400_000, elsewhere: true },
    { name: "one without a boot, as Windows writes it", fields: { system: "win32-other", boot: undefined }, writtenAt: Date.now(), elsewhere: true },
    { name: "a newer record of another boot, by a second system of this kind", fields: { system: THIS_SYSTEM, boot: OTHER_BOOT }, writtenAt: Date.now(), elsewhere: true },
    { name: "a newer record of another boot that names no system", fields: { boot: OTHER_BOOT }, writtenAt: Date.now(), elsewhere: true },
    { name: "an earlier boot of this system", fields: { system: THIS_SYSTEM, boot: OTHER_BOOT }, writtenAt: systemStart - 60_000, elsewhere: false },
    { name: "an earlier boot that names no system", fields: { boot: OTHER_BOOT }, writtenAt: systemStart - 60_000, elsewhere: false },
  ])("$name: elsewhere $elsewhere", ({ fields, writtenAt, elsewhere }) => {
    using _system = spyOn(systemIdentityModule, "systemIdentity").mockReturnValue(THIS_SYSTEM);
    // A Windows creation time is absolute, so an earlier start of Windows is proven by the pid, not by a boot.
    const recorded = !elsewhere && process.platform === "win32" ? { ...fields, boot: undefined, start: "1" } : fields;
    const path = temporaryDirectory("other-system-");
    const file = holderIn(path, recorded, writtenAt);
    const directory = openContainedDirectory(path, []);
    try {
      expect(holdersOnOtherSystemsIn(directory, GATE)).toEqual(elsewhere ? { count: 1, running: false, since: statSync(file).mtimeMs } : undefined);
      // The sweep reports the holders of this system alone, and removes only those that are gone.
      expect(sharedHoldersIn(directory, GATE)).toEqual({ pids: [], unreadable: 0 });
      expect(existsSync(file)).toBe(elsewhere);
    } finally {
      directory.close();
    }
  });

  test("the lock itself is kept only for a caller that asks for it, and a person's word gives it up", () => {
    const gone = JSON.stringify({ pid: DEAD_PID, owner: "other", system: OTHER_KIND, v: 1, start: "1" });
    const held = memoryLockDirectory([[GATE, gone]]);
    expect(() => acquireLockSyncIn(held, GATE, 0, { otherSystems: "hold" })).toThrow("is on another system");
    expect(contentOf(held, GATE)).toBe(gone);
    expect(tryAcquireLockSyncIn(held, GATE, { otherSystems: { endedUntil: Date.now() } })).toBeDefined();
    expect(tryAcquireLockSyncIn(memoryLockDirectory([[GATE, gone]]), GATE)).toBeDefined();
  });

  test("a person's word removes the lock records of other systems and nothing else", () => {
    const path = temporaryDirectory("other-system-ended-");
    const other = holderIn(path, { system: OTHER_KIND });
    const own = holderIn(path, { system: systemIdentity() });
    const notALock = join(path, "notes.json");
    writeFileSync(notALock, readFileSync(other));
    const serving = join(path, "serving.dev.lock.shared.x");
    writeFileSync(serving, readFileSync(other));
    utimesSync(serving, 1_000, 1_000);
    const directory = openContainedDirectory(path, []);
    try {
      const { since } = holdersOnOtherSystemsIn(directory, GATE) ?? expect.unreachable("another system holds the gate");
      expect(removeHoldersOnOtherSystemsIn(directory, since)).toBe(2);
      expect(readdirSync(path).sort()).toEqual([basename(own), "notes.json"].sort());
    } finally {
      directory.close();
    }
  });

  test("a person's word covers no holder that came after the time the person was told", () => {
    const path = temporaryDirectory("other-system-later-");
    const asked = holderIn(path, { system: OTHER_KIND }, 1_000_000);
    const later = holderIn(path, { system: OTHER_KIND }, 2_000_000);
    const directory = openContainedDirectory(path, []);
    try {
      expect(holdersOnOtherSystemsIn(directory, GATE)).toEqual({ count: 2, running: false, since: 2_000_000 });
      expect(removeHoldersOnOtherSystemsIn(directory, 1_000_000)).toBe(1);
      expect([existsSync(asked), existsSync(later)]).toEqual([false, true]);
      expect(holdersOnOtherSystemsIn(directory, GATE)).toEqual({ count: 1, running: false, since: 2_000_000 });
      // The gate itself follows the same rule.
      writeFileSync(join(path, GATE), JSON.stringify({ pid: DEAD_PID, owner: "other", system: OTHER_KIND }));
      utimesSync(join(path, GATE), 2_000, 2_000);
      expect(tryAcquireLockSyncIn(directory, GATE, { otherSystems: { endedUntil: 1_000_000 } })).toBeUndefined();
      const hold = tryAcquireLockSyncIn(directory, GATE, { otherSystems: { endedUntil: 2_000_000 } }) ?? expect.unreachable("the holder has ended");
      releaseLockIn(directory, hold);
    } finally {
      directory.close();
    }
  });

  // The host of a container can have started long before it, so a record of the
  // host is older than the container's start and still names a running process.
  test.skipIf(identity.boot === undefined)("a Linux without a machine id keeps an old record of another boot that names no system, and sweeps one that names it", () => {
    using _system = spyOn(systemIdentityModule, "systemIdentity").mockReturnValue("linux");
    const path = temporaryDirectory("other-system-container-");
    const old = systemStart - 86_400_000;
    const unnamed = holderIn(path, { boot: OTHER_BOOT }, old);
    const named = holderIn(path, { boot: OTHER_BOOT, system: "linux" }, old);
    const directory = openContainedDirectory(path, []);
    try {
      expect(sharedHoldersIn(directory, GATE)).toEqual({ pids: [], unreadable: 0 });
      expect([existsSync(unnamed), existsSync(named)]).toEqual([true, false]);
      expect(holdersOnOtherSystemsIn(directory, GATE)?.count).toBe(1);
    } finally {
      directory.close();
    }
  });

  test("a Linux system is told from another by a hash of its machine id, and never by the id itself", () => {
    const id = "0123456789abcdef0123456789abcdef";
    const named = nameSystem("linux", () => `${id}\n`);
    expect(named).toMatch(/^linux-[0-9a-f]{12}$/);
    expect(id).not.toContain(named.slice("linux-".length));
    expect(nameSystem("linux", () => "uninitialized\n")).toBe("linux");
    expect(nameSystem("linux", () => { throw new Error("ENOENT") })).toBe("linux");
    expect(nameSystem("darwin", () => id)).toBe("darwin");
  });
});

// Two containers on one kernel, a container and its Linux host, or a sandboxed
// command: a pid of one names nothing in the other, and only the kernel lock on
// the record's file tells whether the holder there runs.
describe("holders in another pid namespace of this kernel", () => {
  const GATE = "gate.lock";
  const DEVICE = 41;
  /** A pid namespace that no test process runs in: the kernel numbers them from a much higher base. */
  const OTHER_NAMESPACE = 7;
  const OTHER_CONTAINER = "7-8";
  const OTHER_SYSTEM = "linux-0123456789ab";
  const { v, start, boot } = processHolders.own() ?? expect.unreachable("the kernel did not give this test process its identity");
  type LockState = ReturnType<EntryLocks["state"]>;
  /** A directory with one record, whose file lock the kernel answers for with `state`. */
  const directoryWith = (name: string, fields: RecordChange, state: () => LockState) => {
    const asked: number[] = [];
    const directory: LockDirectory = {
      ...memoryLockDirectory([[name, JSON.stringify({ pid: DEAD_PID, owner: "other", system: systemIdentity(), pidns: OTHER_NAMESPACE, container: containerIdentity(), v, start, boot, flock: DEVICE, ...fields })]]),
      entryLocks: {
        create: () => expect.unreachable("a read publishes nothing"),
        state: (_name, device) => {
          asked.push(device);
          return state();
        },
      },
    };
    return { directory, asked };
  };
  const failing = (): LockState => { throw new Error("EIO"); };

  // Windows records name no boot, so nothing there claims to share a kernel.
  describe.skipIf(boot === undefined).each([
    { holder: "a sandboxed process of this system", fields: {}, here: true },
    { holder: "a process of another container", fields: { container: OTHER_CONTAINER }, here: false },
    { holder: "a process of another container that names another system", fields: { container: OTHER_CONTAINER, system: OTHER_SYSTEM }, here: false },
  ] as const)("$holder", ({ fields, here }) => {
    // Its pid there says nothing here, so it is absent in one case and this process's own in the other.
    test.each([
      { answer: "a held lock proves that it runs", state: () => "held", claims: {}, gone: false, running: true },
      { answer: "a free lock proves that it is gone", state: () => "free", claims: {}, gone: true, running: false },
      { answer: "a lock that the kernel does not answer for proves nothing", state: failing, claims: {}, gone: false, running: false },
      { answer: "a lock seen through another mount proves nothing", state: () => "another-device", claims: {}, gone: false, running: false },
      { answer: "a record that claims no lock proves nothing", state: () => "held", claims: { flock: undefined }, gone: false, running: false },
    ] as const)("$answer", ({ state, claims, gone, running }) => {
      for (const pid of [DEAD_PID, process.pid]) {
        const name = `${GATE}.shared.other`;
        const { directory } = directoryWith(name, { ...fields, ...claims, pid }, state);
        // The kernel's silence about a process of this system is not a question for a person.
        const answeredHere = here && (running || state === failing);
        const elsewhere = !gone && !answeredHere;
        const counted = running || answeredHere;
        const holders = holdersOnOtherSystemsIn(directory, GATE);
        expect(holders).toEqual(elsewhere ? { count: 1, running, since: expect.any(Number) } : undefined);
        expect(sharedHoldersIn(directory, GATE)).toEqual({ pids: [], unreadable: 0, ...(counted ? { otherNamespacePids: [pid] } : {}) });
        expect(liveSharedHoldersIn(directory, GATE)).toBe(counted ? 1 : 0);
        // A person's word covers only a holder that nothing here answers for.
        expect(removeHoldersOnOtherSystemsIn(directory, Infinity)).toBe(elsewhere && !running ? 1 : 0);
        expect(directory.entryNames()).toEqual(counted ? [name] : []);
      }
    });
  });

  test.skipIf(boot === undefined)("a lock of another boot is not asked for", () => {
    const { directory, asked } = directoryWith(`${GATE}.shared.other`, { system: OTHER_SYSTEM, boot: "0".repeat(32) }, () => "free");
    expect(holdersOnOtherSystemsIn(directory, GATE)).toMatchObject({ count: 1, running: false });
    expect(asked).toEqual([]);
  });

  test.skipIf(boot === undefined)("a holder that is proven to run gives the time, beside a newer one that nothing here answers for", () => {
    const path = temporaryDirectory("other-container-");
    const write = (name: string, fields: RecordChange, writtenAt: number) => {
      const file = join(path, `${GATE}.shared.${name}`);
      writeFileSync(file, JSON.stringify({ pid: 1, owner: name, system: systemIdentity(), pidns: OTHER_NAMESPACE, container: OTHER_CONTAINER, v, start, boot, flock: DEVICE, ...fields }));
      utimesSync(file, writtenAt / 1000, writtenAt / 1000);
    };
    write("running", {}, 1_000_000);
    write("unknown", { flock: undefined }, 2_000_000);
    const contained = openContainedDirectory(path, []);
    try {
      const directory: LockDirectory = {
        readFile: (name, maxBytes) => contained.readFile(name, maxBytes),
        createExclusive: () => expect.unreachable("a read creates nothing"),
        linkFile: () => expect.unreachable("a read links nothing"),
        removeFile: () => expect.unreachable("a read removes nothing"),
        entryNames: () => contained.entryNames(),
        regularFileModifiedAt: (name) => contained.regularFileModifiedAt(name),
        entryLocks: { create: () => expect.unreachable("a read publishes nothing"), state: () => "held" },
      };
      expect(holdersOnOtherSystemsIn(directory, GATE)).toEqual({ count: 2, running: true, since: 1_000_000 });
    } finally {
      contained.close();
    }
  });

  test.skipIf(boot === undefined)("a pid of this namespace answers alone, and nothing said about a pid or a system takes a lock from a holder that runs", () => {
    const own = directoryWith(`${GATE}.shared.other`, { pid: process.pid, pidns: pidNamespace() }, () => "free");
    expect(sharedHoldersIn(own.directory, GATE)).toEqual({ pids: [process.pid], unreadable: 0 });
    expect(own.asked).toEqual([]);

    for (const { fields, where } of [{ fields: {}, where: "another pid namespace" }, { fields: { container: OTHER_CONTAINER }, where: "another container" }]) {
      const { directory } = directoryWith(GATE, fields, () => "held");
      const locked: LockDirectory = { ...directory, entryLocks: { create: (name, content) => { directory.createExclusive(name, content(undefined)); return undefined; }, state: () => "held" } };
      for (const options of [{}, { ownerProvenGone: () => true }, { otherSystems: "hold" }, { otherSystems: { endedUntil: Infinity } }] as const) {
        expect(() => acquireLockSyncIn(locked, GATE, 0, options)).toThrow(`is running in ${where}`);
      }
    }
  });

  test.skipIf(boot === undefined)("a gate that must drain waits for a holder in another namespace, and names it when it stays", async () => {
    const drainable = (heldFor: number): LockDirectory => {
      const { directory, asked } = directoryWith(`${GATE}.shared.other`, {}, () => asked.length > heldFor ? "free" : "held");
      return {
        ...directory,
        entryLocks: {
          state: directory.entryLocks?.state ?? expect.unreachable("the directory has locks"),
          create: (name, content) => { directory.createExclusive(name, content(undefined)); return undefined; },
        },
      };
    };
    await expect(acquireDrainedGateIn(drainable(Infinity), GATE, 0)).rejects.toThrow(`1 shared holders remain (pids ${DEAD_PID} in another container or pid namespace)`);
    const ending = drainable(3);
    const hold = await acquireDrainedGateIn(ending, GATE, 0);
    expect(ending.entryNames()).toEqual([GATE]);
    releaseLockIn(ending, hold);
  });

  test("every record is published with its lock, which lasts until the hold ends", () => {
    const directory = memoryLockDirectory([]);
    const events: string[] = [];
    const locking: LockDirectory = {
      ...directory,
      removeFile: (name) => {
        if (!name.includes(".owner.")) events.push(`remove ${name.includes(".reclaim.") ? "claim" : name.includes(".shared.") ? "shared" : name}`);
        directory.removeFile(name);
      },
      entryLocks: {
        create: (name, content) => {
          const text = content(DEVICE);
          expect(JSON.parse(text).flock).toBe(DEVICE);
          directory.createExclusive(name, text);
          return { release: () => { events.push("unlock"); } };
        },
        state: () => "held",
      },
    };
    const shared = registerSharedHolderIn(locking, GATE);
    const hold = tryAcquireLockSyncIn(locking, GATE) ?? expect.unreachable("the lock is free");
    expect(events).toEqual([]);
    // A publication that loses the name gives its own lock up at once.
    expect(tryAcquireLockSyncIn(locking, GATE)).toBeUndefined();
    expect(events).toEqual(["unlock"]);
    releaseLockIn(locking, hold);
    releaseSharedHolderIn(locking, shared);
    expect(events.slice(1)).toEqual([`remove ${GATE}`, "remove claim", "unlock", "unlock", "remove shared", "unlock"]);
  });

  test("a file system that refuses the lock leaves a record that claims none, and the hold works", () => {
    const directory = memoryLockDirectory([]);
    const refusing: LockDirectory = { ...directory, entryLocks: { create: (name, content) => { directory.createExclusive(name, content(undefined)); return undefined; }, state: () => expect.unreachable("no record claims a lock") } };
    const hold = tryAcquireLockSyncIn(refusing, GATE) ?? expect.unreachable("the lock is free");
    expect(JSON.parse(contentOf(directory, GATE) ?? "")).not.toHaveProperty("flock");
    expect(tryAcquireLockSyncIn(refusing, GATE)).toBeUndefined();
    releaseLockIn(refusing, hold);
    expect(directory.entryNames()).toEqual([]);
  });
});
