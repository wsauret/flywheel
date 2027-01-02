import { describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { bandFileArguments, bandFileLimit, classifyBunTestArgs, createShardProgress, defaultHangGuardSeconds, defaultShardCount, failureOutput, fitsWindowsCommandLine, maxBandFilesWithoutMemory, maxHangGuardSeconds, maxShardCount, parseHangGuardSeconds, parseShardCount, planRequestedTests, planTestBands, runTestBands, waitForShardExits } from "../../../scripts/test-parallel.js";
import { sharedRunWorkers } from "../../../scripts/validation-lane.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporary = temporaryDirectories();

describe("classifyBunTestArgs", () => {
  it("keeps a lone dash and every token after -- positional", () => {
    expect(classifyBunTestArgs(["-", "--", "--timeout", "a.test.ts"])).toEqual([
      { arg: "-", kind: "positional" },
      { arg: "--", kind: "option" },
      { arg: "--timeout", kind: "positional" },
      { arg: "a.test.ts", kind: "positional" },
    ]);
  });

  it("does not swallow the next option when a value is missing", () => {
    expect(classifyBunTestArgs(["--timeout", "--timeout", "20000", "a.test.ts"])).toEqual([
      { arg: "--timeout", kind: "option" },
      { arg: "--timeout", kind: "option" },
      { arg: "20000", kind: "option" },
      { arg: "a.test.ts", kind: "positional" },
    ]);
  });
});

describe("planRequestedTests", () => {
  it("separates test paths from missing paths and preserves the order of flags, values and filters", () => {
    const root = temporary("flywheel-test-parallel-");
    mkdirSync(join(root, "nested"));
    writeFileSync(join(root, "present.test.ts"), "");
    writeFileSync(join(root, "other.test.tsx"), "");
    writeFileSync(join(root, "README.md"), "");

    expect(planRequestedTests([
      "--todo", "present.test.ts", "--test-name-pattern=x.test.ts", "other.test.tsx",
      "nested", "gone.test.ts", "tests/unit/no-such-directory",
      "README.md", "--coverage-dir", "tests/coverage", "-t", "gone.test.ts", "--", "filter",
    ], root)).toEqual({
      files: [join(root, "present.test.ts"), join(root, "other.test.tsx")],
      dirs: [join(root, "nested")],
      missing: ["gone.test.ts", "tests/unit/no-such-directory"],
      passThrough: ["--todo", "--test-name-pattern=x.test.ts", "README.md", "--coverage-dir", "tests/coverage", "-t", "gone.test.ts", "--", "filter"],
    });
  });

  it("takes --related for the runner itself, with origin/main as the default base", () => {
    expect(planRequestedTests(["--related", "--bail"], tmpdir())).toEqual({ files: [], dirs: [], passThrough: ["--bail"], missing: [], relatedBase: "origin/main" });
    expect(planRequestedTests(["--related=HEAD~2"], tmpdir()).relatedBase).toBe("HEAD~2");
  });

  it("takes --here for the runner itself, so Bun never sees it", () => {
    expect(planRequestedTests(["--here", "--bail"], tmpdir())).toEqual({ files: [], dirs: [], passThrough: ["--bail"], missing: [], here: true });
  });

  it("requests the default suite with no arguments", () => {
    expect(planRequestedTests([], tmpdir())).toEqual({ files: [], dirs: [], passThrough: [], missing: [] });
  });
});

describe("parseShardCount", () => {
  it("uses the default when TEST_SHARDS is unset or empty", () => {
    expect(parseShardCount(undefined, 6)).toBe(6);
    expect(parseShardCount("", 6)).toBe(6);
    expect(parseShardCount("  ", 6)).toBe(6);
  });

  it("rejects a digit run that overflows to infinity", () => {
    expect(parseShardCount("9".repeat(400), 6)).toBeNull();
  });

  it("accepts a positive integer override up to the maximum", () => {
    expect(parseShardCount("1", 6)).toBe(1);
    expect(parseShardCount(" 3 ", 6)).toBe(3);
    expect(parseShardCount(String(maxShardCount), 6)).toBe(maxShardCount);
  });

  it.each(["0", "-1", "2.5", "1e1", "4x", "+4", String(maxShardCount + 1)])(
    "rejects %s instead of clamping it",
    (override) => {
      expect(parseShardCount(override, 6)).toBeNull();
    },
  );
});

describe("sharedRunWorkers", () => {
  it.each([[4, 4], [8, 4], [11, 5], [22, 10], [64, 10]])("gives a shared run on %i cores %i workers", (cores, workers) => {
    expect(sharedRunWorkers(cores)).toBe(workers);
  });
});

describe("defaultShardCount", () => {
  it("runs up to 20 files on one worker and a larger run on the workers of a shared run", () => {
    expect(defaultShardCount(20, 11)).toBe(1);
    expect(defaultShardCount(21, 11)).toBe(5);
  });
});

describe("parseHangGuardSeconds", () => {
  it("keeps the development default when TEST_HANG_GUARD_SECONDS is unset or empty", () => {
    expect(parseHangGuardSeconds(undefined)).toBe(defaultHangGuardSeconds);
    expect(parseHangGuardSeconds(" ")).toBe(defaultHangGuardSeconds);
  });

  it("gives a slower machine the time it names, up to the maximum", () => {
    expect(parseHangGuardSeconds("900")).toBe(900);
    expect(parseHangGuardSeconds(String(maxHangGuardSeconds))).toBe(maxHangGuardSeconds);
  });

  it("rejects guards outside the allowed range instead of clamping them", () => {
    expect(parseHangGuardSeconds("0")).toBeNull();
    expect(parseHangGuardSeconds(String(maxHangGuardSeconds + 1))).toBeNull();
  });
});

describe("planTestBands", () => {
  const directory = (name: string, count: number) => Array.from({ length: count }, (_, index) => join(name, `${String(index).padStart(3, "0")}.test.ts`));

  it("spreads a large central directory across every worker", () => {
    const before = directory("before", 40);
    const heavy = directory("heavy", 80);
    const after = directory("later", 40);
    const shards = planTestBands([...before, ...heavy, ...after], 4);
    const heavyFiles = new Set(heavy);
    expect(shards.map((shard) => shard.filter((file) => heavyFiles.has(file)).length)).toEqual([20, 20, 20, 20]);
    const files = [...before, ...heavy, ...after];
    expect(shards.flat().toSorted()).toEqual(files);
    expect(shards).toHaveLength(4);
  });

  it("balances an uneven final chunk", () => {
    const files = directory("suite", 31);
    const bands = planTestBands(files, 3);
    expect(bands.flat().toSorted()).toEqual(files);
    expect(bands.map((band) => band.length).toSorted()).toEqual([10, 10, 11]);
  });

  it("omits empty bands and retains single-process execution when requested", () => {
    expect(planTestBands([], 3)).toEqual([]);
    expect(planTestBands(["one.test.ts"], 3)).toEqual([["one.test.ts"]]);
    const files = directory("focused", 7);
    expect(planTestBands(files, 1)).toEqual([files]);
  });

  it("uses file weights to split a heavy region into smaller contiguous bands", () => {
    const files = directory("suite", 12);
    const weights = new Map(files.map((file, index) => [file, index >= 4 && index < 8 ? 10 : 1]));
    const bands = planTestBands(files, 2, (file) => weights.get(file)!);
    expect(bands.flat().toSorted()).toEqual(files);
    expect(bands.map((band) => band.length)).toEqual([6, 6]);
    expect(bands.map((band) => band.reduce((total, file) => total + weights.get(file)!, 0))).toEqual([24, 24]);
  });

  it("adds a band for every worker until each band fits, so every worker runs the same number of bands", () => {
    const files = directory("suite", 12);
    const bands = planTestBands(files, 2, () => 1, (band) => band.length <= 4);
    expect(bands.flat().toSorted()).toEqual(files);
    expect(bands.map((band) => band.length)).toEqual([3, 3, 3, 3]);
  });

  it("splits a single worker's band into contiguous bands in their original order", () => {
    const files = directory("suite", 12);
    expect(planTestBands(files, 1, () => 1, (band) => band.length <= 5)).toEqual([files.slice(0, 4), files.slice(4, 8), files.slice(8)]);
  });
});

describe("bandFileLimit", () => {
  it("shortens the processes of a hosted macOS runner, and not those of a machine with memory for every worker", () => {
    const gib = 2 ** 30;
    expect(bandFileLimit(4, 7 * gib)).toBe(maxBandFilesWithoutMemory);
    expect(bandFileLimit(4, 16 * gib)).toBe(Number.POSITIVE_INFINITY);
    expect(bandFileLimit(1, 7 * gib)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("fitsWindowsCommandLine", () => {
  // About the length of this repository's test paths, relative and prefixed as `bandFileArguments` writes them.
  const band = (count: number) => ["bun", "--conditions=browser", "test", "--timeout", "20000", ...Array.from({ length: count }, (_, index) => `.\\tests\\unit\\orchestration\\modules\\remote\\${String(index).padStart(4, "0")}-relay-module.test.ts`)];

  it("refuses a band that passes the 32,767-character cap and accepts one under it", () => {
    expect(fitsWindowsCommandLine(band(550))).toBe(false);
    expect(fitsWindowsCommandLine(band(450))).toBe(true);
  });

  it("counts the quotes that an argument with a space needs", () => {
    const filler = "x".repeat(32_767 - "bun ".length - "a b".length - 1);
    expect(fitsWindowsCommandLine(["bun", filler, "ab"])).toBe(true);
    expect(fitsWindowsCommandLine(["bun", filler, "a b"])).toBe(false);
  });
});

describe("bandFileArguments", () => {
  it("names each file relative to the repository, so a band's command line does not grow with the checkout's path", () => {
    const repoRoot = join(tmpdir(), "a checkout whose path is long enough to matter on Windows");
    const files = [join(repoRoot, "tests", "unit", "one.test.ts"), join(repoRoot, "webview", "src", "two.test.tsx")];
    expect(bandFileArguments(files, repoRoot)).toEqual([`.${sep}${join("tests", "unit", "one.test.ts")}`, `.${sep}${join("webview", "src", "two.test.tsx")}`]);
  });
});

describe("runTestBands", () => {
  it("gives the next band to a free worker while retaining the concurrency limit and result order", async () => {
    const bands = Array.from({ length: 4 }, (_, index) => [`${index}.test.ts`]);
    const completions = bands.map(() => Promise.withResolvers<number>());
    const starts = bands.map(() => Promise.withResolvers<void>());
    const started: number[] = [];
    let active = 0;
    let peak = 0;
    const result = runTestBands(bands, 2, async (files, bandIndex, workerIndex) => {
      expect([...files]).toEqual(bands[bandIndex]!);
      expect(workerIndex).toBeLessThan(2);
      started.push(bandIndex);
      peak = Math.max(peak, ++active);
      starts[bandIndex]!.resolve();
      try {
        return await completions[bandIndex]!.promise;
      } finally {
        active--;
      }
    });
    expect(started).toEqual([0, 1]);
    completions[1]!.resolve(11);
    await starts[2]!.promise;
    expect(started).toEqual([0, 1, 2]);
    completions[2]!.resolve(22);
    await starts[3]!.promise;
    expect(started).toEqual([0, 1, 2, 3]);
    completions[3]!.resolve(33);
    completions[0]!.resolve(0);
    expect(await result).toEqual([0, 11, 22, 33]);
    expect(peak).toBe(2);
    expect(active).toBe(0);
  });

  it("does not start a worker for an empty suite", async () => {
    let calls = 0;
    expect(await runTestBands([], 4, async () => ++calls)).toEqual([]);
    expect(calls).toBe(0);
  });
});

describe("createShardProgress", () => {
  it("leaves the current file unfinished when a signal ends the run", () => {
    const progress = createShardProgress(() => 0);
    progress.append("tests/unit/first.test.ts:\n");
    progress.finish("");
    expect(progress.snapshot().at(-1)?.running).toBe(true);
  });

  it.each([0, 1])("tracks partial headings and freezes file times with %i failures", (failures) => {
    let now = 0;
    const progress = createShardProgress(() => now);
    progress.append("bun test v1.4.0\n\ntests/unit/first.test.");
    expect(progress.snapshot()).toEqual([]);
    progress.append("ts:\n(pass) first [1.00ms]\n");
    now = 120;
    progress.append("tests/unit/second.test.tsx:\n");
    now = 150;
    expect(progress.snapshot()).toEqual([
      { file: "tests/unit/first.test.ts", elapsedMs: 120, running: false },
      { file: "tests/unit/second.test.tsx", elapsedMs: 30, running: true },
    ]);
    progress.finish(` ${2 - failures} pass\n ${failures} fail\nRan 2 tests across 2 files. [150.00ms]\n`);
    now = 300;
    expect(progress.snapshot().at(-1)).toEqual({ file: "tests/unit/second.test.tsx", elapsedMs: 30, running: false });
  });
});

describe("waitForShardExits", () => {
  it("bounds the wait and identifies only processes that have not settled", async () => {
    const exited = { exited: Promise.resolve(137) };
    const stuck = { exited: new Promise<number>(() => {}) };
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        waitForShardExits([exited, stuck], 1),
        new Promise<string>((resolve) => { deadline = setTimeout(() => resolve("wait did not end"), 20); }),
      ]);
      expect(result).toEqual([stuck]);
    } finally {
      clearTimeout(deadline);
    }
  });
});

describe("failureOutput", () => {
  it("prints a band read for its headings as --only-failures would", () => {
    const output = [
      "bun test v1.4.0 (34cbb9a40)",
      "",
      "tests/unit/a.test.ts:",
      "(pass) grp > ok one",
      "error: expect(received).toBe(expected)",
      "(fail) grp > bad [0.23ms]",
      "(skip) grp > sk",
      "(todo) grp > td",
      "",
      "tests\\unit\\b.test.ts:\r",
      "(pass) fine",
      "",
      " 2 pass",
      " 1 fail",
    ].join("\n");
    expect(failureOutput(output)).toBe([
      "bun test v1.4.0 (34cbb9a40)",
      "",
      "tests/unit/a.test.ts:",
      "error: expect(received).toBe(expected)",
      "(fail) grp > bad [0.23ms]",
      "",
      " 2 pass",
      " 1 fail",
    ].join("\n"));
  });
});
