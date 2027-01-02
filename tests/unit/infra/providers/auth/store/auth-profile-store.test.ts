import { describe, expect, spyOn, test } from "bun:test";
import { POSIX_FAILURE_STAGING } from "../../../../../helpers/posix-failure-staging.js";
import { EventEmitter } from "node:events";
import { existsSync, type FSWatcher, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { AuthProfileStore } from "../../../../../../src/infra/providers/auth/store/auth-profile-store.js";
import { ContainedPathError } from "../../../../../../src/infra/platform/files/descriptor-directory/descriptor-directory-contract.js";
import * as containedDirectories from "../../../../../../src/infra/platform/files/descriptor-directory.js";
import { authDir } from "../../../../../../src/infra/platform/files/paths.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { capturedIntervals, HOLDS_DIRECTORY_VALUES, synchronousFileCalls } from "../../../../../helpers/held-directory-values.js";
import { heldDirectoryPrototype } from "../../../../../helpers/contained-directory-spies.js";

const temporaryDirectory = temporaryDirectories();

/** A platform watch that reports nothing. The start and the end of a real one wait for the event service of macOS, which
 *  took more than ten seconds on a busy machine, and no case here is about that service. */
// oxlint-disable-next-line unicorn/prefer-event-target -- boundary: the listener API of node:fs FSWatcher is Node's EventEmitter
class SilentWatcher extends EventEmitter implements FSWatcher {
  close(): void {}
  ref(): this { return this; }
  unref(): this { return this; }
}

/** A watch of the auth file of a new profile, for which the case delivers the platform's events and runs the periods. */
async function watchedAuthFile(root: string, content: string) {
  const store = new AuthProfileStore(root);
  const access = await store.create("work", "Work");
  access.writeFile("auth.json", content);
  access.close();
  const directory = authDir(root, "work");
  let changes = 0;
  let emit: (name?: string) => void = () => { throw new Error("the watch did not arm"); };
  const intervals = capturedIntervals();
  const watcher = (() => {
    try {
      return store.watchAuthFile(directory, () => { changes += 1; }, { debounceMs: 1, watchDirectory: (_directory, onChanged) => { emit = onChanged; return { close: () => {} }; } });
    } finally { intervals.restore(); }
  })();
  return {
    directory,
    /** Delivers an event for `name`, runs one period, and gives the number of changes that the watch reported in all. */
    async changesAfterEvent(name: string): Promise<number> {
      emit(name);
      // The debounce timer is due before this sleep ends, and a period waits for an examination that runs. So both
      // examinations are over, however long a busy machine takes for their file calls.
      await Bun.sleep(5);
      await intervals.revalidate();
      return changes;
    },
    [Symbol.dispose]: () => { watcher.dispose(); },
  };
}

describe("AuthProfileStore", () => {
  test.each([
    "{broken",
    '{"version":2,"successors":{}}',
    '{"version":1,"successors":{"a":"b","b":"c"}}',
    '{"version":1,"successors":{"a":"a"}}',
    '{"version":1,"successors":{},"extra":true}',
  ])("preserves unreadable retirement bytes and refuses an empty-ledger fallback: %s", async (bytes) => {
    const root = temporaryDirectory("auth-profile-ledger-invalid-");
    const store = new AuthProfileStore(root);
    (await store.create("work")).close();
    const file = join(root, "auth", ".profile-retirements.json");
    writeFileSync(file, bytes);
    const separator = sep === "\\" ? "\\\\" : sep;
    const unreadableLedger = new RegExp(`^Cannot read auth profile transfers at .+${separator}auth${separator}\\.profile-retirements\\.json\\.`);
    expect(() => store.inspect()).toThrow(unreadableLedger);
    await expect(store.create("other")).rejects.toThrow(unreadableLedger);
    expect(readFileSync(file, "utf8")).toBe(bytes);
    expect(existsSync(authDir(root, "work"))).toBe(true);
  });

  test("commits one-hop retirements before removal and hides physical leftovers", async () => {
    const root = temporaryDirectory("auth-profile-ledger-");
    const store = new AuthProfileStore(root);
    expect(store.inspect().retirements).toEqual({});
    for (const id of ["a", "b", "c"]) (await store.create(id)).close();
    await store.withOperation((operation) => {
      operation.retire("a", "b");
      expect(existsSync(authDir(root, "a"))).toBe(true);
      expect(operation.open("a")).toBeUndefined();
      operation.retire("b", "c");
    });
    expect(store.inspect()).toMatchObject({ profiles: [{ id: "c" }], retirements: { a: "c", b: "c" } });
    await expect(store.create("a")).rejects.toThrow("retired");
    await store.delete("a");
    await store.delete("a");
    expect(existsSync(authDir(root, "c"))).toBe(true);
  });
  // The Claude engine names its macOS keychain item after the exact path of a profile's directory, so these read the
  // directory listing: a disk that ignores case would open a wrong spelling too.
  test("gives a directory that an earlier release named in mixed case a lowercase id and keeps its spelling in every path", async () => {
    const root = temporaryDirectory("auth-profile-mixed-case-");
    const profiles = join(root, "auth", "profiles");
    const store = new AuthProfileStore(root);
    (await store.create("personal", "Personal")).close();
    mkdirSync(join(profiles, "Work"), { mode: 0o700 });

    expect(await store.list()).toEqual([{ id: "personal", displayName: "Personal" }, { id: "work", displayName: "Work" }]);
    expect(authDir(root, "work")).toBe(join(profiles, "Work"));
    for (const id of ["work", "WORK"]) {
      const access = await store.open(id);
      expect(access?.authDirectory).toBe(join(profiles, "Work"));
      access?.close();
    }
    await expect(store.create("work")).rejects.toThrow("already exists");

    await store.rename("work", "Day job");
    expect(await store.list()).toContainEqual({ id: "work", displayName: "Day job" });
    await store.writeStickyProfile("Work");
    expect(store.inspect().stickyProfile).toBe("work");
    expect(readdirSync(profiles).filter((name) => name !== "profile-locks").sort()).toEqual(["Work", "personal"]);

    await store.withOperation((operation) => { operation.retire("work", "personal"); });
    expect(store.inspect()).toMatchObject({ profiles: [{ id: "personal" }], retirements: { work: "personal" } });
    await store.delete("work");
    expect(readdirSync(profiles)).not.toContain("Work");
  });

  test("reads a ledger that an earlier release wrote in mixed case, and keeps a profile that took over its other spelling", async () => {
    const root = temporaryDirectory("auth-profile-ledger-mixed-case-");
    const store = new AuthProfileStore(root);
    (await store.create("work")).close();
    writeFileSync(join(root, "auth", ".profile-retirements.json"), '{"version":1,"successors":{"Work":"work","Old":"work"}}');
    expect(store.inspect()).toMatchObject({ profiles: [{ id: "work" }], retirements: { old: "work" } });
    expect(store.inspect().retirements).not.toHaveProperty("work");
  });

  test("keeps profile ids and credentials stable across a display rename alongside legacy profiles", async () => {
    const root = temporaryDirectory("auth-profile-store-");
    const store = new AuthProfileStore(root);

    const profile = await store.create("work", "Work Account");
    profile.writeFile("openai.json", "secret");
    profile.close();
    writeFileSync(join(root, "auth", "profiles", ".DS_Store"), "finder metadata");
    mkdirSync(authDir(root, "legacy"), { recursive: true });
    mkdirSync(authDir(root, "default"), { recursive: true });
    writeFileSync(join(authDir(root, "legacy"), "profile.json"), JSON.stringify({ displayName: "bad\nname" }));

    expect(await store.list()).toEqual([
      { id: "default", displayName: "Default" },
      { id: "legacy", displayName: "legacy" },
      { id: "work", displayName: "Work Account" },
    ]);
    expect(JSON.parse(readFileSync(join(authDir(root, "work"), "profile.json"), "utf8"))).toEqual({ displayName: "Work Account" });

    await store.rename("work", "Personal Work");

    expect(await store.list()).toEqual([
      { id: "default", displayName: "Default" },
      { id: "legacy", displayName: "legacy" },
      { id: "work", displayName: "Personal Work" },
    ]);
    expect(readdirSync(authDir(root, "work")).sort()).toEqual(["openai.json", "profile.json"]);
    expect(readFileSync(join(authDir(root, "work"), "openai.json"), "utf8")).toBe("secret");
  });

  test("deletes the complete profile tree and rejects missing profiles", async () => {
    const root = temporaryDirectory("auth-profile-store-delete-");
    const store = new AuthProfileStore(root);
    const access = await store.create("work", "Work");
    access.writeFile("credentials.json", "secret");
    access.close();
    mkdirSync(join(authDir(root, "work"), "nested"));
    writeFileSync(join(authDir(root, "work"), "nested", "cache.json"), "cache");

    await store.delete("work");

    expect(existsSync(authDir(root, "work"))).toBe(false);
    await expect(store.delete("work")).rejects.toThrow("auth profile does not exist: work");
  });

  test("holds the profile writer lock across pre-remove settlement and removal", async () => {
    const root = temporaryDirectory("auth-profile-store-pre-remove-");
    const store = new AuthProfileStore(root);
    (await store.create("work", "Work")).close();
    let releaseSettlement: (() => void) | undefined;
    const settlement = new Promise<void>((resolve) => { releaseSettlement = resolve; });
    let entered = false;
    const deletion = store.delete("work", async () => {
      entered = true;
      expect(existsSync(authDir(root, "work"))).toBe(true);
      await settlement;
      return () => {};
    });
    await Bun.sleep(5);
    expect(entered).toBe(true);
    expect(existsSync(authDir(root, "work"))).toBe(true);
    releaseSettlement?.();
    await deletion;
    expect(existsSync(authDir(root, "work"))).toBe(false);
  });

  test("waits for a profile writer before deleting its tree", async () => {
    const root = temporaryDirectory("auth-profile-store-delete-lock-");
    const store = new AuthProfileStore(root);
    const access = await store.create("work", "Work");
    let releaseWriter: (() => void) | undefined;
    const writerReleased = new Promise<void>((resolve) => { releaseWriter = resolve; });
    let writerReady: (() => void) | undefined;
    const ready = new Promise<void>((resolve) => { writerReady = resolve; });
    const writer = access.withLock(async () => {
      writerReady?.();
      await writerReleased;
    });
    await ready;
    let deleted = false;
    const deletion = store.delete("work").then(() => { deleted = true; });
    await Bun.sleep(5);
    expect(deleted).toBe(false);

    releaseWriter?.();
    await writer;
    await deletion;
    access.close();
    expect(existsSync(authDir(root, "work"))).toBe(false);
  });

  test.skipIf(!POSIX_FAILURE_STAGING)("profile metadata writes surface post-commit directory sync failures", async () => {
    const fs = await import("node:fs");
    const root = temporaryDirectory("auth-profile-durability-");
    const store = new AuthProfileStore(root);
    (await store.create("work", "Work")).close();
    const metadataPath = join(authDir(root, "work"), "profile.json");
    const originalFsync = fs.fsyncSync;
    let failed = false;
    const sync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      const committed = existsSync(metadataPath) && JSON.parse(readFileSync(metadataPath, "utf8")).displayName === "Committed Name";
      if (!failed && committed && fs.fstatSync(fd).isDirectory()) {
        failed = true;
        throw new Error("profile directory sync boom");
      }
      return originalFsync(fd);
    });
    try {
      await expect(store.rename("work", "Committed Name")).rejects.toThrow("profile directory sync boom");
    } finally {
      sync.mockRestore();
    }
    expect(JSON.parse(readFileSync(metadataPath, "utf8"))).toEqual({ displayName: "Committed Name" });
  });

  test("watches catalog metadata but ignores internal profile-lock notifications", async () => {
    const fs = await import("node:fs");
    const root = temporaryDirectory("auth-profile-catalog-watcher-");
    const store = new AuthProfileStore(root);
    (await store.create("work", "Work")).close();
    let notify: unknown;
    const watching = spyOn(fs, "watch").mockImplementation((...args: unknown[]) => {
      notify = args.at(-1);
      return new SilentWatcher();
    });
    let changes = 0;
    const watcher = store.watchCatalog(() => { changes += 1; }, (error) => { throw error; });
    try {
      if (typeof notify !== "function") throw new TypeError("catalog watcher did not register its callback");
      for (const filename of [
        "profiles/profile-locks",
        "profiles\\profile-locks",
        "profiles/profile-locks/.profile.work.lock",
      ]) notify("change", filename);
      expect(changes).toBe(0);
      for (const filename of ["profiles", "profiles/work", "profiles/work/profile.json", ".profile-retirements.json"]) {
        notify("rename", filename);
      }
      expect(changes).toBe(4);
    } finally {
      watcher.dispose();
      watching.mockRestore();
    }
  });

  test("a confirmed catalog watch holds the inspection until a catalog entry changes", async () => {
    const fs = await import("node:fs");
    const root = temporaryDirectory("auth-profile-catalog-held-");
    const store = new AuthProfileStore(root);
    (await store.create("work", "Work")).close();
    let notify: (event: string, filename: string) => void = () => { throw new Error("catalog watcher did not register its callback"); };
    const watching = spyOn(fs, "watch").mockImplementation((...args: unknown[]) => {
      const callback = args.at(-1);
      if (typeof callback === "function") notify = (event, filename) => { callback(event, filename); };
      return new SilentWatcher();
    });
    const intervals = capturedIntervals();
    const watcher = (() => {
      try {
        return store.watchCatalog(() => {}, (error) => { throw error; });
      } finally { intervals.restore(); }
    })();
    // The first revalidation after the watch armed confirms its hold.
    await intervals.revalidate();
    const opens = spyOn(containedDirectories, "openExistingContainedDirectory");
    try {
      const held = store.inspect();
      opens.mockClear();
      const inspections = Array.from({ length: 20 }, () => store.inspect());
      for (const filename of ["profiles/profile-locks/.profile.work.lock", ".profiles.lock", "profiles/work/auth.json"]) notify("change", filename);
      inspections.push(store.inspect());
      if (HOLDS_DIRECTORY_VALUES) {
        for (const inspection of inspections) expect(inspection).toBe(held);
        expect(opens).not.toHaveBeenCalled();
      } else {
        for (const inspection of inspections) expect(inspection).toEqual(held);
        expect(opens).toHaveBeenCalledTimes(21);
      }

      // Another process renames the profile: the inspection after the watch event reads it.
      writeFileSync(join(root, "auth", "profiles", "work", "profile.json"), JSON.stringify({ displayName: "Renamed" }));
      notify("rename", "profiles/work/profile.json");
      expect(store.inspect().profiles).toEqual([{ id: "work", displayName: "Renamed" }]);

      // A selection this process writes is seen by the next inspection, before any watch event.
      await store.writeStickyProfile("work");
      expect(store.inspect().stickyProfile).toBe("work");

      // Each mutation of a longer operation is seen by the next inspection, before the operation ends.
      await store.withOperation((operation) => {
        operation.create("home", "Home").close();
        expect(store.inspect().profiles.map(({ id }) => id)).toEqual(["home", "work"]);
        operation.writeStickyProfile("home");
        expect(store.inspect().stickyProfile).toBe("home");
        operation.rename("home", "House");
        expect(store.inspect().profiles[0]?.displayName).toBe("House");
      });
    } finally {
      opens.mockRestore();
      watcher.dispose();
      watching.mockRestore();
    }
  });

  test("a catalog watch that hears nothing still sees an in-place edit and a replaced auth directory within its revalidation period", async () => {
    const fs = await import("node:fs");
    const root = temporaryDirectory("auth-profile-catalog-silent-");
    const store = new AuthProfileStore(root);
    (await store.create("work", "Work")).close();
    const watching = spyOn(fs, "watch").mockImplementation(() => new SilentWatcher());
    const watcher = store.watchCatalog(() => {}, (error) => { throw error; }, { revalidateMs: 5 });
    const opens = spyOn(containedDirectories, "openExistingContainedDirectory");
    // Only a watch that misses the change reaches the limit: a busy machine can take seconds for the file calls of one period.
    const until = async (predicate: () => boolean): Promise<void> => {
      for (const deadline = Date.now() + 15_000; !predicate() && Date.now() < deadline;) await Bun.sleep(5);
      expect(predicate()).toBe(true);
    };
    try {
      if (HOLDS_DIRECTORY_VALUES) {
        await until(() => {
          store.inspect();
          opens.mockClear();
          store.inspect();
          return opens.mock.calls.length === 0;
        });
      }
      // The profile's metadata, edited where it is: no directory entry changes.
      writeFileSync(join(root, "auth", "profiles", "work", "profile.json"), JSON.stringify({ displayName: "Edited" }));
      await until(() => store.inspect().profiles[0]?.displayName === "Edited");

      // Another auth directory takes the path: inspections read it, not the one the watch armed on.
      renameSync(join(root, "auth"), join(root, "auth-detached"));
      (await new AuthProfileStore(root).create("home", "Home")).close();
      await until(() => store.inspect().profiles.map(({ id }) => id).join(",") === "home");
    } finally {
      opens.mockRestore();
      watcher.dispose();
      watching.mockRestore();
    }
  });

  // Only a held inspection lists the profiles directory ahead of its computation.
  test.if(HOLDS_DIRECTORY_VALUES)("a profile created while the catalog is listed is tracked from the next revalidation", async () => {
    const fs = await import("node:fs");
    const root = temporaryDirectory("auth-profile-catalog-listing-");
    const store = new AuthProfileStore(root);
    (await store.create("work", "Work")).close();
    const profiles = join(root, "auth", "profiles");
    // Linux before 6.13 stamps a directory once per clock tick, so a creation in the tick of the last one would not change its time.
    utimesSync(profiles, 0, 0);
    const watching = spyOn(fs, "watch").mockImplementation(() => new SilentWatcher());
    const intervals = capturedIntervals();
    const watcher = (() => {
      try {
        return store.watchCatalog(() => {}, (error) => { throw error; });
      } finally { intervals.restore(); }
    })();
    const list = fs.readdirSync;
    let created = false;
    // Another process creates a profile right after the catalog lists the profiles directory.
    const listing = spyOn(fs, "readdirSync").mockImplementation(new Proxy(list, {
      apply(_target, _receiver, args: Parameters<typeof list>) {
        const entries = list(...args);
        if (!created && args[0] === profiles) {
          created = true;
          mkdirSync(join(profiles, "home"));
          writeFileSync(join(profiles, "home", "profile.json"), JSON.stringify({ displayName: "Home" }));
        }
        return entries;
      },
    }));
    try {
      // The first revalidation confirms the hold.
      await intervals.revalidate();
      expect(store.inspect().profiles.map(({ id }) => id)).toEqual(["home", "work"]);
      // The new profile's metadata, edited where it is: no watch event reports it.
      writeFileSync(join(profiles, "home", "profile.json"), JSON.stringify({ displayName: "Home Edited" }));
      await intervals.revalidate();
      expect(store.inspect().profiles[0]?.displayName).toBe("Home Edited");
    } finally {
      listing.mockRestore();
      watcher.dispose();
      watching.mockRestore();
    }
  });

  test("watches only the active-profile marker authority", () => {
    const root = temporaryDirectory("auth-profile-store-watcher-");
    const watched: string[] = [];
    const store = new AuthProfileStore(root);
    const watcher = store.watchActiveProfile(() => {}, {
      watchDirectory: (directory) => {
        watched.push(directory);
        return { close: () => {} };
      },
    });

    expect(watched).toEqual([join(root, "auth")]);
    watcher.dispose();
  });

  test("detects an external repair of the selected profile auth file", async () => {
    using watch = await watchedAuthFile(temporaryDirectory("auth-profile-auth-watcher-"), "{");
    writeFileSync(join(watch.directory, "auth.json"), "{}");
    expect(await watch.changesAfterEvent("auth.json")).toBe(1);
  });

  test("detects a same-size byte replacement through contained profile access", async () => {
    using watch = await watchedAuthFile(temporaryDirectory("auth-profile-auth-watcher-bytes-"), "{");
    writeFileSync(join(watch.directory, "replacement"), "}");
    renameSync(join(watch.directory, "replacement"), join(watch.directory, "auth.json"));
    expect(await watch.changesAfterEvent("auth.json")).toBe(1);
  });

  test("does not follow a replaced profile directory symlink while observing auth bytes", async () => {
    const target = temporaryDirectory("auth-profile-auth-watcher-target-");
    using watch = await watchedAuthFile(temporaryDirectory("auth-profile-auth-watcher-contained-"), "{}");
    renameSync(watch.directory, `${watch.directory}-detached`);
    symlinkSync(target, watch.directory);
    writeFileSync(join(target, "auth.json"), "[]");
    const changes = await watch.changesAfterEvent("auth.json");
    rmSync(watch.directory);
    expect(changes).toBe(0);
  });

  test("the periodic revalidations of the profile watches make no synchronous file call while nothing changes, and each still reports a change that no watch event reports", async () => {
    const fs = await import("node:fs");
    const root = temporaryDirectory("auth-profile-watch-sweep-");
    const store = new AuthProfileStore(root);
    const access = await store.create("work", "Work");
    access.writeFile("auth.json", "{}");
    access.close();
    (await store.create("personal", "Personal")).close();
    await store.writeStickyProfile("work");
    const directory = authDir(root, "work");
    const watching = spyOn(fs, "watch").mockImplementation(() => new SilentWatcher());
    const silent = { watchDirectory: () => ({ close: () => {} }) };
    const changes = { auth: 0, active: 0 };
    const intervals = capturedIntervals();
    const watchers = (() => {
      try {
        return [
          store.watchCatalog(() => {}, (error) => { throw error; }),
          store.watchAuthFile(directory, () => { changes.auth += 1; }, silent),
          store.watchActiveProfile(() => { changes.active += 1; }, silent),
        ];
      } finally { intervals.restore(); }
    })();
    // The first period confirms each hold, and the auth watch then reads the file once more to hold its revision.
    await intervals.revalidate();
    const held = store.inspect();
    const reads = spyOn(heldDirectoryPrototype(), "readFile");
    const calls = synchronousFileCalls(root);
    try {
      for (let period = 0; period < 3; period += 1) await intervals.revalidate();
      expect(calls.count()).toBe(0);
      // Where the platform holds nothing, the auth watch reads its file through its descriptor at each period, as before.
      expect(reads.mock.calls.length).toBe(HOLDS_DIRECTORY_VALUES ? 0 : 3);
      expect(changes).toEqual({ auth: 0, active: 0 });
      if (HOLDS_DIRECTORY_VALUES) expect(store.inspect()).toBe(held);

      // Edits in place: no directory entry is renamed, and the silent watches report nothing.
      writeFileSync(join(directory, "auth.json"), JSON.stringify({ edited: true }));
      writeFileSync(join(root, "auth", ".active-profile"), "personal");
      writeFileSync(join(directory, "profile.json"), JSON.stringify({ displayName: "Edited" }));
      await intervals.revalidate();
      expect(changes).toEqual({ auth: 1, active: 1 });
      expect(store.inspect()).toMatchObject({ stickyProfile: "personal", profiles: [{ id: "personal", displayName: "Personal" }, { id: "work", displayName: "Edited" }] });
      await intervals.revalidate();
      expect(changes).toEqual({ auth: 1, active: 1 });
    } finally {
      reads.mockRestore();
      calls.restore();
      for (const watcher of watchers) watcher.dispose();
      watching.mockRestore();
    }
  });

  test("refuses symlinks at auth, profile, marker, and manifest boundaries", async () => {
    const target = temporaryDirectory("auth-profile-target-");

    const authRoot = temporaryDirectory("auth-profile-store-");
    symlinkSync(target, join(authRoot, "auth"));
    await expect(new AuthProfileStore(authRoot).list()).rejects.toThrow(ContainedPathError);

    const profileRoot = temporaryDirectory("auth-profile-store-");
    mkdirSync(join(profileRoot, "auth", "profiles"), { recursive: true });
    symlinkSync(target, join(profileRoot, "auth", "profiles", "linked"));
    await expect(new AuthProfileStore(profileRoot).open("linked")).rejects.toThrow(ContainedPathError);

    const metadataRoot = temporaryDirectory("auth-profile-store-");
    const metadataStore = new AuthProfileStore(metadataRoot);
    const access = await metadataStore.create("work", "Work");
    access.close();
    symlinkSync(join(target, "marker"), join(metadataRoot, "auth", ".active-profile"));
    await expect(metadataStore.readStickyProfile()).rejects.toThrow(ContainedPathError);
    renameSync(join(metadataRoot, "auth", ".active-profile"), join(metadataRoot, "auth", "profiles", "work", "profile.json"));
    await expect(metadataStore.list()).rejects.toThrow(ContainedPathError);
  });
});
