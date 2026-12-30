/** The one private copy Worker of a pool: started at the first job, replaced
 *  after it ends, and ended with the pool. Also how a pool deletes a copy. */

import { describe, expect, it, spyOn } from "bun:test";
import { serialize } from "bun:jsc";
import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import * as path from "node:path";

import { createBoundedWorkerSpawner } from "../../../../../../../src/infra/process/workers/bounded-worker-spawner.js";
import type { OwnedCommandRunner } from "../../../../../../../src/infra/owned-command.js";
import { detectCopyChanges, takePrivateProjectCopy } from "../../../../../../../src/orchestration/agent-runtime/tools/bash/private-copy/bash-private-copy.js";
import { createPrivateCopyPool } from "../../../../../../../src/orchestration/agent-runtime/tools/bash/private-copy/bash-private-copy-pool.js";
import { temporaryDirectories } from "../../../../../../helpers/directories.js";

const createDirectory = temporaryDirectories();
const notGit: OwnedCommandRunner = async () => ({ exitCode: 128, stdout: "", stdoutBytes: new Uint8Array(), stderr: "", timedOut: false });

describe("the private copy Worker of a pool", () => {
  /** A pool whose Workers come from the role's own bounded spawner, each kept
   *  with whether it closed, over a project of `files` files. `exchanged`
   *  answers the serialized bytes of every message to and from its Workers. */
  function countedPool(files = 1) {
    const bounded = createBoundedWorkerSpawner("bash-private-copy");
    const workers: { readonly worker: Worker; closed: boolean }[] = [];
    let received = 0;
    const sent: unknown[][][] = [];
    const pool = createPrivateCopyPool({
      spawn: (specifier, options) => {
        const worker = bounded(specifier, options);
        const spawned = { worker, closed: false };
        worker.addEventListener("close", () => { spawned.closed = true; }, { once: true });
        worker.addEventListener("message", (event: MessageEvent) => { received += serialize(event.data).byteLength; });
        sent.push(spyOn(worker, "postMessage").mock.calls);
        workers.push(spawned);
        return worker;
      },
    });
    const root = fs.realpathSync(createDirectory("bash-private-copy-pool-worker-"));
    fs.writeFileSync(path.join(root, "a.ts"), "source\n");
    for (let i = 1; i < files; i++) fs.writeFileSync(path.join(root, `file-${String(i).padStart(4, "0")}.ts`), "more\n");
    let homes = 0;
    const take = () => takePrivateProjectCopy({ projectRoot: root, executionCwd: root, home: path.join(root, ".flywheel", "edits", `h${++homes}`), runGit: notGit, guard: "none", jobs: pool.jobs, pool });
    const exchanged = () => received + sent.flat().reduce((bytes, [message]) => bytes + serialize(message).byteLength, 0);
    return { pool, workers, take, exchanged };
  }

  it("reuses one Worker for ten takes, closes it on disposal and refuses another take", async () => {
    const { pool, workers, take } = countedPool();
    for (let i = 0; i < 10; i++) expect(fs.readFileSync(path.join((await take()).copyRoot, "a.ts"), "utf8")).toBe("source\n");
    expect(workers).toHaveLength(1);
    await pool.close();
    expect(workers.map(spawned => spawned.closed)).toEqual([true]);
    await expect(take()).rejects.toThrow("the private copy Worker is closed");
    expect(workers).toHaveLength(1);
  });

  it("fails the job of a Worker that ends before it answered, and starts a new Worker for the next job", async () => {
    const { pool, workers, take } = countedPool();
    const read = pool.jobs.run({ kind: "read", home: createDirectory("bash-private-copy-ended-") });
    workers[0]!.worker.terminate();
    await expect(read).rejects.toThrow("the private copy Worker ended before it answered");
    expect(fs.readFileSync(path.join((await take()).copyRoot, "a.ts"), "utf8")).toBe("source\n");
    expect(workers.length).toBe(2);
    await pool.close();
  });

  it("lets a landing in flight finish its jobs on the Worker before disposal ends it, and lands a later landing on a Worker of its own", async () => {
    const { pool, workers, take } = countedPool();
    const { home } = await take();
    const resumed = Promise.withResolvers<void>();
    const inFlight = pool.landing(async landingJobs => {
      await resumed.promise;
      return (await landingJobs.run({ kind: "read", home })).kind;
    });
    let closed = false;
    const closing = pool.close().then(() => { closed = true; });
    await Bun.sleep(5);
    expect(closed).toBe(false);
    resumed.resolve();

    expect(await inFlight).toBe("recorded");
    await closing;
    expect(workers.map(spawned => spawned.closed)).toEqual([true]);
    expect(await pool.landing(async landingJobs => (await landingJobs.run({ kind: "read", home })).kind)).toBe("recorded");
    expect(workers.length).toBe(1);
  });

  it("exchanges no more with its Worker for a take and its landing's scan of 400 files than of 10", async () => {
    const measured = async (files: number) => {
      const { pool, take, exchanged } = countedPool(files);
      const copy = await take();
      await detectCopyChanges(copy, pool.jobs);
      await pool.close();
      return exchanged();
    };
    const few = await measured(10);
    expect(await measured(400) - few).toBeLessThan(256);
  });

  it("scans a copy that a new Worker holds nothing of with the entries of its record", async () => {
    const { pool, workers, take } = countedPool();
    const copy = await take();
    const ended = Promise.withResolvers<void>();
    workers[0]!.worker.addEventListener("close", () => ended.resolve(), { once: true });
    workers[0]!.worker.terminate();
    await ended.promise;
    fs.writeFileSync(path.join(copy.copyRoot, "a.ts"), "changed\n");

    const scanned = await detectCopyChanges(copy, pool.jobs);

    expect(workers.length).toBe(2);
    expect(scanned.changes.map(change => [change.path, change.expected.kind])).toEqual([["a.ts", "file"]]);
    await pool.close();
  });

  it("A pool that discards a copy and then closes has removed the copy's home before close() settles", async () => {
    const pool = createPrivateCopyPool();
    const home = path.join(fs.realpathSync(createDirectory("bash-private-copy-pool-discard-")), "mutations", "copy");
    fs.mkdirSync(path.join(home, "tree"), { recursive: true });
    for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(home, "tree", `file-${i}.ts`), "source\n");

    void pool.discard({ home });
    await pool.close();

    expect(fs.existsSync(home)).toBe(false);
  });
});

describe("the deletion of a private copy", () => {
  /** A `mutations` directory with the homes `names`, and a directory outside it that no deletion may touch. */
  function planted(...names: string[]) {
    const mutations = path.join(fs.realpathSync(createDirectory("bash-private-copy-pool-delete-")), "mutations");
    const homes = names.map(name => path.join(mutations, name));
    for (const home of homes) {
      fs.mkdirSync(path.join(home, "tree"), { recursive: true });
      fs.writeFileSync(path.join(home, "tree", "a.ts"), "source\n");
      fs.writeFileSync(path.join(home, "copy.json"), "{}");
    }
    const outside = fs.realpathSync(createDirectory("bash-private-copy-pool-outside-"));
    fs.mkdirSync(path.join(outside, "one", "tree"), { recursive: true });
    fs.writeFileSync(path.join(outside, "one", "copy.json"), "kept");
    fs.writeFileSync(path.join(outside, "one", "tree", "kept.ts"), "kept");
    const entries = () => fs.readdirSync(outside, { recursive: true }).map(String).toSorted();
    const before = entries();
    return { mutations, homes, home: homes[0]!, ignored: path.join(mutations, ".ubd"), outside, expectOutsideUntouched: () => expect(entries()).toEqual(before) };
  }

  /** The directories that `run` deleted as whole trees. */
  async function deletedTrees(run: () => Promise<void>): Promise<string[]> {
    using removals = spyOn(fsPromises, "rm");
    await run();
    return removals.mock.calls.filter(([, options]) => options?.recursive).map(([target]) => String(target)).toSorted();
  }

  it("deletes every copy inside the ignored folder on macOS, also when two deletions overlap", async () => {
    const { homes, mutations, ignored } = planted("one", "two");
    const pool = createPrivateCopyPool({ platform: "darwin" });

    const trees = await deletedTrees(async () => { await Promise.all(homes.map(home => pool.discard({ home }))); });

    expect(trees).toEqual([path.join(ignored, "one"), path.join(ignored, "two")]);
    expect(fs.readdirSync(mutations)).toEqual([".ubd"]);
    expect(fs.readdirSync(ignored)).toEqual([]);
    await pool.close();
  });

  it.each(["linux", "win32"] as const)("deletes a copy in place on %s and creates no ignored folder", async platform => {
    const { home, mutations } = planted("one");
    const pool = createPrivateCopyPool({ platform });

    expect(await deletedTrees(() => pool.discard({ home }))).toEqual([home]);

    expect(fs.readdirSync(mutations)).toEqual([]);
    await pool.close();
  });

  it("deletes a copy in place when it cannot be renamed into the ignored folder", async () => {
    const { home, ignored } = planted("one");
    // A directory that is not empty refuses the rename onto it.
    const blocker = path.join(ignored, "one", "blocker.txt");
    fs.mkdirSync(path.dirname(blocker), { recursive: true });
    fs.writeFileSync(blocker, "");
    const pool = createPrivateCopyPool({ platform: "darwin" });
    using renames = spyOn(fs, "renameSync");

    expect(await deletedTrees(() => pool.discard({ home }))).toEqual([home]);

    expect(renames.mock.calls).toEqual([[home, path.join(ignored, "one")]]);
    expect(fs.existsSync(home)).toBe(false);
    expect(fs.existsSync(blocker)).toBe(true);
    await pool.close();
  });

  it.each(["a link", "a file"] as const)("deletes a copy in place when the ignored folder was replaced by %s", async form => {
    const { home, ignored, outside, expectOutsideUntouched } = planted("one");
    if (form === "a link") fs.symlinkSync(outside, ignored, "junction");
    else fs.writeFileSync(ignored, "a file");
    const pool = createPrivateCopyPool({ platform: "darwin" });
    using renames = spyOn(fs, "renameSync");

    expect(await deletedTrees(() => pool.discard({ home }))).toEqual([home]);

    expect(renames).not.toHaveBeenCalled();
    expect(fs.existsSync(home)).toBe(false);
    expectOutsideUntouched();
    await pool.close();
  });

  it.each(["home", "mutations"] as const)("removes only the link when a command replaces the %s after the record is gone", async replaced => {
    const planting = planted("one");
    const { home, outside, expectOutsideUntouched } = planting;
    const target = planting[replaced];
    const pool = createPrivateCopyPool({ platform: "darwin" });
    const remove = fsPromises.rm;
    using _removals = spyOn(fsPromises, "rm").mockImplementation(async (entry, options) => {
      await remove(entry, options);
      if (entry !== path.join(home, "copy.json")) return;
      fs.rmSync(target, { recursive: true });
      fs.symlinkSync(outside, target, "junction");
    });

    await pool.discard({ home });

    expect(fs.lstatSync(target, { throwIfNoEntry: false })).toBeUndefined();
    expectOutsideUntouched();
    await pool.close();
  });

  it("removes only the link when a command replaces the ignored folder after the rename", async () => {
    const { home, ignored, outside, expectOutsideUntouched } = planted("one");
    const pool = createPrivateCopyPool({ platform: "darwin" });
    const rename = fs.renameSync;
    using renames = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      rename(from, to);
      fs.rmSync(ignored, { recursive: true });
      fs.symlinkSync(outside, ignored, "junction");
    });

    await pool.discard({ home });

    expect(renames).toHaveBeenCalledTimes(1);
    expect(fs.lstatSync(ignored, { throwIfNoEntry: false })).toBeUndefined();
    expectOutsideUntouched();
    await pool.close();
  });
});
