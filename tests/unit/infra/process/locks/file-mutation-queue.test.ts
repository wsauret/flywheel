import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { temporaryDirectories } from "../../../../helpers/directories.js";
import { canonicalMutationPath, resolveCanonicalMutationPath, withMutationQueueKey, withMutationQueueKeys } from "../../../../../src/infra/process/locks/file-mutation-queue.js";

describe("withMutationQueueKey of a canonical mutation path", () => {
  const temporaryDirectory = temporaryDirectories();

  test("keeps the queue key across creation and serializes a symlink write while another file proceeds", async () => {
    const dir = temporaryDirectory("file-mutation-queue-");
    const path = join(dir, "a.txt");
    const key = canonicalMutationPath(path);
    writeFileSync(path, "");
    expect(canonicalMutationPath(path)).toBe(key);
    const link = join(dir, "link.txt");
    symlinkSync(path, link);
    const release = Promise.withResolvers<void>();
    const observed: string[] = [];
    const first = withMutationQueueKey(key, async () => {
      observed.push("first-start");
      await release.promise;
      observed.push("first-end");
      return "first";
    });
    const second = withMutationQueueKey(canonicalMutationPath(link), async () => {
      observed.push("second");
      return "second";
    });
    await withMutationQueueKey(canonicalMutationPath(join(dir, "b.txt")), async () => {
      observed.push("other");
      release.resolve();
    });

    expect(await Promise.all([first, second])).toEqual(["first", "second"]);
    expect(observed).toEqual(["first-start", "other", "first-end", "second"]);
  });

  test("canonicalizes missing destinations through linked parent directories", () => {
    const testDir = temporaryDirectory("file-mutation-queue-");
    const physical = join(testDir, "physical");
    const alias = join(testDir, "alias");
    mkdirSync(physical);
    symlinkSync(physical, alias, process.platform === "win32" ? "junction" : "dir");

    expect(canonicalMutationPath(join(alias, "nested", "new.txt"))).toBe(
      canonicalMutationPath(join(physical, "nested", "new.txt")),
    );
  });

  test("the asynchronous form names the same physical path as the synchronous one for a file, a link, and a missing destination, with no synchronous resolution", async () => {
    const testDir = realpathSync.native(temporaryDirectory("file-mutation-queue-"));
    const physical = join(testDir, "physical");
    const alias = join(testDir, "alias");
    mkdirSync(physical);
    symlinkSync(physical, alias, process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(physical, "a.txt"), "");
    symlinkSync(join(physical, "a.txt"), join(testDir, "link.txt"));
    const resolutions = spyOn(realpathSync, "native");
    try {
      expect(await resolveCanonicalMutationPath(join(alias, "a.txt"))).toBe(join(physical, "a.txt"));
      expect(await resolveCanonicalMutationPath(join(testDir, "link.txt"))).toBe(join(physical, "a.txt"));
      expect(await resolveCanonicalMutationPath(join(alias, "nested", "new.txt"))).toBe(join(physical, "nested", "new.txt"));
      expect(await resolveCanonicalMutationPath(join(testDir, "absent", "deeper", "new.txt"))).toBe(join(testDir, "absent", "deeper", "new.txt"));
      expect(resolutions).not.toHaveBeenCalled();
    } finally {
      resolutions.mockRestore();
    }
    // A path below a file is a missing destination on some platforms and an error on others; both forms agree on each.
    for (const path of [join(alias, "a.txt"), join(testDir, "link.txt"), join(alias, "nested", "new.txt"), join(alias, "a.txt", "below")]) {
      expect(await resolveCanonicalMutationPath(path)).toBe(canonicalMutationPath(path));
    }
  });
  test("deduplicates and sorts already-canonical queue keys", async () => {
    const order: string[] = [];
    await withMutationQueueKeys(["z", "a", "z"], async () => {
      order.push("inside");
    }, key => {
      order.push(key);
    });
    expect(order).toEqual(["a", "z", "inside"]);
  });

  test("releases the queue when the operation throws", async () => {
    await expect(
      withMutationQueueKey("failed-write", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");

    // A subsequent call must still run -- prior failure should not deadlock.
    const result = await withMutationQueueKey("failed-write", async () => "ok");
    expect(result).toBe("ok");
  });
});
