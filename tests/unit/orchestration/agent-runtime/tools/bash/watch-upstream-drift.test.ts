import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { createBackgroundWorkRegistry } from "../../../../../../src/orchestration/session/control/background-work/background-work.js";
import { loadBashParser } from "../../../../../../src/orchestration/agent-runtime/tools/bash/policy/bash-parser.js";
import { createBashDefinition } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash.js";
import { bashToolSurface } from "../../../../../../src/orchestration/agent-runtime/tools/bash/bash-guidance.js";
import { WATCH_DEFAULT_DEADLINE_SEC, WATCH_LIMITS } from "../../../../../../src/orchestration/agent-runtime/tools/bash/execution/watch-stream.js";
import { asRecord } from "../../../../../../src/infra/guards/record.js";
import { backgroundLogPath } from "../../../../../helpers/background-log-path.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";
import { bashExecution, makeMockOps, makeMockOwnedProcess, ownedSpawnProbe, type OwnedExit } from "./_bash-fixtures.js";
import { capabilityAccessHolding, makeContext } from "../_fixtures.js";

interface Replacement {
  readonly from: string;
  readonly to: string;
  readonly reason: string;
  readonly all?: boolean;
}

interface Segment {
  readonly slice?: string;
  readonly literal?: string;
  readonly reason?: string;
  readonly edits?: readonly Replacement[];
}

interface Copy {
  readonly label: string;
  readonly target: string;
  readonly segments: readonly Segment[];
  readonly edits: readonly Replacement[];
}

interface Slice {
  readonly startMarker: string;
  readonly endMarker: string;
  readonly sha256: string;
  readonly text: string;
}

interface UpstreamLedger {
  readonly upstream: {
    readonly path: string;
    readonly version: string;
    readonly sha256: string;
    readonly binarySha256: string;
    readonly terms: string;
  };
  readonly slices: { readonly [id: string]: Slice };
  readonly copies: readonly Copy[];
  readonly omissions: readonly { readonly part: string; readonly reason: string }[];
}

const repositoryRoot = resolve(import.meta.dir, "../../../../../../");
const ledgerPath = resolve(repositoryRoot, "src/orchestration/agent-runtime/tools/bash/watch-upstream-ledger.json");
const defaultUpstreamFile = resolve(repositoryRoot, "inspiration/claude-code/claude-code-v2.1.322/pretty/module_468_unknown.js");
const overrideUpstreamFile = process.env.FLYWHEEL_WATCH_UPSTREAM_FILE;
const liveUpstreamFile = overrideUpstreamFile ?? defaultUpstreamFile;

// The ledger is repository-owned JSON, so its shape is trusted here.
const readLedger = (): Promise<UpstreamLedger> => Bun.file(ledgerPath).json();

const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

/** Decodes JavaScript string escapes in a template-literal slice that holds no `${...}` interpolation. */
function decodeEscapes(raw: string): string {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|[\s\S])/g, (_match, escape: string) => {
    if (escape.startsWith("u")) return String.fromCharCode(Number.parseInt(escape.slice(1), 16));
    if (escape.startsWith("x")) return String.fromCharCode(Number.parseInt(escape.slice(1), 16));
    if (escape === "n") return "\n";
    if (escape === "r") return "\r";
    if (escape === "t") return "\t";
    if (escape === "\n") return "";
    if (escape === "\\" || escape === "`" || escape === "'" || escape === '"' || escape === "$") return escape;
    throw new Error(`Unsupported escape in upstream slice: \\${escape}`);
  });
}

/** Extracts one raw source span from `module_468_unknown.js` and decodes its template-literal escapes. */
function extractUpstreamSlice(source: string, slice: Slice): string {
  const start = source.indexOf(slice.startMarker);
  expect(start, `start marker found: ${slice.startMarker}`).toBeGreaterThanOrEqual(0);
  if (start < 0) throw new Error("missing start marker");
  const end = source.indexOf(slice.endMarker, start);
  expect(end, `end marker found after start: ${slice.endMarker}`).toBeGreaterThanOrEqual(start);
  if (end < start) throw new Error("missing end marker");
  const rawSlice = source.slice(start, end + slice.endMarker.length);
  expect(rawSlice.includes("${"), `slice has no template interpolation: ${slice.startMarker}`).toBe(false);
  return decodeEscapes(rawSlice);
}

/** Literal single or all replacement; never uses regex replacement patterns such as `$&`. */
function applyEdits(text: string, edits: readonly Replacement[]): string {
  return edits.reduce((current, edit) => {
    expect(edit.from.length, `non-empty from in ${edit.reason}`).toBeGreaterThan(0);
    expect(edit.from, `edit changes its text: ${edit.from}`).not.toBe(edit.to);
    expect(edit.reason.length, `edit has a reason: ${edit.from}`).toBeGreaterThan(0);
    const count = current.split(edit.from).length - 1;
    if (edit.all === true) {
      expect(count, `global edit finds its text: ${edit.from}`).toBeGreaterThan(0);
      const next = current.split(edit.from).join(edit.to);
      expect(next.includes(edit.from), `global edit leaves none of: ${edit.from}`).toBe(false);
      return next;
    }
    expect(count, `edit applies exactly once: ${edit.from}`).toBe(1);
    return current.split(edit.from).join(edit.to);
  }, text);
}

/** Assembles one target text from upstream slices and recorded Flywheel literals, then fills runtime parameters. */
function assembleCopy(
  copy: Copy,
  sliceText: (id: string) => string,
  parameters: ReadonlyMap<string, string>,
  usedSlices: Set<string>,
): string {
  const parts: string[] = [];
  for (const segment of copy.segments) {
    expect((segment.slice === undefined) !== (segment.literal === undefined), `segment of ${copy.label} is one slice or literal`).toBe(true);
    if (segment.slice !== undefined) {
      usedSlices.add(segment.slice);
      parts.push(applyEdits(sliceText(segment.slice), segment.edits ?? []));
    } else if (segment.literal !== undefined) {
      expect(segment.reason?.length ?? 0, `literal has a reason in ${copy.label}`).toBeGreaterThan(0);
      parts.push(segment.literal);
    }
  }
  const joined = applyEdits(parts.join(""), copy.edits);
  const filled = joined.replace(/\{\{([a-zA-Z0-9]+)\}\}/g, (_match, name: string) => {
    const value = parameters.get(name);
    if (value === undefined) throw new Error(`unknown ledger parameter {{${name}}} in ${copy.label}`);
    return value;
  });
  expect(filled.includes("{{") || filled.includes("}}"), `every parameter filled in ${copy.label}`).toBe(false);
  return filled;
}

const RUNTIME_PARAMETERS = new Map<string, string>([
  ["defaultSec", String(WATCH_DEFAULT_DEADLINE_SEC)],
  ["maxSec", "3600"],
  ["batchMs", String(WATCH_LIMITS.batchMs)],
  ["lineChars", String(WATCH_LIMITS.lineChars)],
  ["eventChars", WATCH_LIMITS.eventChars.toLocaleString("en-US")],
  ["burst", String(WATCH_LIMITS.burst)],
  ["refillSeconds", String(WATCH_LIMITS.refillMs / 1000)],
  ["stopAfterSeconds", String(WATCH_LIMITS.stopAfterMs / 1000)],
]);

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await Bun.sleep(10);
  }
}

interface LiveGuidance {
  readonly field: string;
  readonly running: string;
}

beforeAll(async () => {
  await loadBashParser();
});

const tempDir = temporaryDirectories();
let liveGuidancePromise: Promise<LiveGuidance> | undefined;

/** Reads the shipped `watch` field description and the `WATCH_RUNNING_RULES` line of a real watch launch result. */
function liveGuidance(): Promise<LiveGuidance> {
  liveGuidancePromise ??= (async () => {
    const watchProperty = asRecord(asRecord(bashToolSurface().inputSchema.properties)?.watch);
    if (typeof watchProperty?.description !== "string") throw new TypeError("watch field description missing");
    const timeoutProperty = asRecord(asRecord(bashToolSurface().inputSchema.properties)?.timeout);
    expect(timeoutProperty?.description).toContain("at most 3600");

    const directory = tempDir("watch-upstream-drift-");
    const delivered: Array<{ key: string | undefined }> = [];
    const registry = createBackgroundWorkRegistry({
      kind: "chat",
      enqueueNotification: (_text, key) => { delivered.push({ key }); },
      onCommandRecorded: () => {},
    });
    let logPath = "";
    let resolveExit: (value: OwnedExit) => void = () => {};
    const exited = new Promise<OwnedExit>((resolvePromise) => { resolveExit = resolvePromise; });
    const def = createBashDefinition({
      ...bashExecution(registry),
      tmpDir: directory,
      executionOutputThrottleMs: 10,
      postExitDrainGraceMs: 0,
      operations: makeMockOps({
        writeScript: async (_scriptPath, content) => {
          logPath = backgroundLogPath(content) ?? "";
          await Bun.write(logPath, "");
          return content.length;
        },
      }),
    });
    const spawn = ownedSpawnProbe(() => makeMockOwnedProcess({ pid: 4242, exited, terminate: async () => ({ code: null, signal: "SIGTERM", statusOf: "payload", ownership: "surrendered" }) }));
    try {
      const result = await def.execute(
        { summary: "Follow errors in deploy.log", command: "tail -f app.log | grep --line-buffered ERROR", watch: true },
        makeContext({ capabilityAccess: capabilityAccessHolding(["background-commands"]), executionCwd: directory, toolUseId: "toolu_watch_drift", spawnOwned: spawn.spawnOwned }),
      );
      expect(result.outcome).toBe("ok");
      if (typeof result.content !== "string") throw new TypeError("watch launch result content is not text");
      const lines = result.content.split("\n");
      expect(lines[0]).toMatch(/^Running in background as watch .+\. Each line it writes arrives as a watch_event notification/);
      const running = lines[1];
      if (running === undefined) throw new Error("watch launch result has no WATCH_RUNNING_RULES line");
      return { field: watchProperty.description, running };
    } finally {
      const processId = registry.processRecords()[0]?.id ?? "";
      resolveExit({ code: 0, signal: null, statusOf: "payload", ownership: "surrendered" });
      if (processId !== "") {
        await waitUntil(() => delivered.some(({ key }) => key === `watch:${processId}:end`));
      }
    }
  })();
  return liveGuidancePromise;
}

/** The ledger as repository-owned text: locates targets and checks structure offline. */
describe("watch upstream ledger", () => {
  test("pins slice hashes and non-empty adaptation records", async () => {
    const ledger = await readLedger();
    expect(ledger.upstream.version).toBe("2.1.322");
    expect(resolve(repositoryRoot, ledger.upstream.path)).toBe(defaultUpstreamFile);
    expect(ledger.upstream.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ledger.upstream.binarySha256).toBe("a9d237949db816a0b7afd88a9a8e1df36b3a597a30f5a41d1c0539eb180a3450");
    expect(ledger.copies.length).toBe(2);
    expect(Object.keys(ledger.slices).length).toBeGreaterThan(0);

    for (const [id, slice] of Object.entries(ledger.slices)) {
      expect(sha256(slice.text), `slice ${id} sha256`).toBe(slice.sha256);
    }

    for (const copy of ledger.copies) {
      expect(existsSync(resolve(repositoryRoot, copy.target)), `${copy.target} exists`).toBe(true);
      expect(copy.segments.some((segment) => segment.slice !== undefined), `${copy.label} copies upstream slices`).toBe(true);
    }

    expect(ledger.omissions.length).toBeGreaterThan(0);
    for (const omission of ledger.omissions) {
      expect(omission.part.length).toBeGreaterThan(0);
      expect(omission.reason.length).toBeGreaterThan(0);
    }
    expect(ledger.omissions.some((omission) => omission.part.includes("ws source"))).toBe(true);
  });

  test("live texts are the pinned upstream slices with exactly the ledger substitutions and no em-dashes", async () => {
    const ledger = await readLedger();
    const live = await liveGuidance();
    const usedSlices = new Set<string>();
    const reconstructed = ledger.copies.map((copy) => assembleCopy(
      copy,
      (id) => {
        const slice = ledger.slices[id];
        if (slice === undefined) throw new Error(`unknown slice id: ${id}`);
        return slice.text;
      },
      RUNTIME_PARAMETERS,
      usedSlices,
    ));
    expect([...usedSlices].sort()).toEqual(Object.keys(ledger.slices).sort());
    expect(reconstructed[0]).toBe(live.field);
    expect(reconstructed[1]).toBe(live.running);
    for (const text of [live.field, live.running]) {
      expect(text).not.toContain("—");
      expect(text).not.toMatch(/\bMonitor\b|TaskStop|run_in_background|timeout_ms/);
    }
  });

  // Skips cleanly where inspiration/ is not synced (CI, compute host). An explicit
  // FLYWHEEL_WATCH_UPSTREAM_FILE path must exist and never skips silently.
  test.skipIf(overrideUpstreamFile === undefined && !existsSync(defaultUpstreamFile))(
    "matches the upstream module_468_unknown.js file and its slices with only the ledger edits",
    async () => {
      const ledger = await readLedger();
      expect(existsSync(liveUpstreamFile), `upstream source file exists: ${liveUpstreamFile}`).toBe(true);
      const source = readFileSync(liveUpstreamFile, "utf8");
      expect(sha256(source), "whole upstream module_468_unknown.js sha256").toBe(ledger.upstream.sha256);

      const extracted = new Map<string, string>();
      for (const [id, slice] of Object.entries(ledger.slices)) {
        const text = extractUpstreamSlice(source, slice);
        expect(text, `${id} decodes to pinned upstream text`).toBe(slice.text);
        expect(sha256(text), `${id} extracted sha256`).toBe(slice.sha256);
        extracted.set(id, text);
      }

      const live = await liveGuidance();
      const usedSlices = new Set<string>();
      const reconstructed = ledger.copies.map((copy) => assembleCopy(
        copy,
        (id) => {
          const text = extracted.get(id);
          if (text === undefined) throw new Error(`unknown slice id: ${id}`);
          return text;
        },
        RUNTIME_PARAMETERS,
        usedSlices,
      ));
      expect(reconstructed[0]).toBe(live.field);
      expect(reconstructed[1]).toBe(live.running);
    },
  );
});
