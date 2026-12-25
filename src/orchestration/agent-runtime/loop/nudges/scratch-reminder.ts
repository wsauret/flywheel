/**
 * The reminder for large scratch entries that the agent's turn wrote and that
 * still exist when its turn ends or it starts its handoff (ARCH-TOOLS-062,
 * PI-AGENT-157). The idle sweep frees such an entry only days later, so the
 * agent that made it deletes it or states why it stays. Each entry is named
 * once per runner, so an agent that keeps one and says why is not asked again.
 *
 * An entry counts as written in the turn when its own modification or change
 * time is at or after the end of the previous turn, or the runner's start. A
 * new clone, copy, or archive extraction sets both on the top-level entry, and
 * so does a dependency install into an entry, which adds a child to it. A
 * write deep inside an older entry does not count.
 *
 * A loop that hands off measures before each of its requests, and its turn is
 * the whole run, so each measurement advances the last one: it walks an entry
 * again only when the entry's top-level signature changed, by the same
 * top-level times that date a write.
 */
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Log } from "../../../../infra/diagnostics/log.js";
import { isRuntimeScratchEntry } from "../../../../infra/platform/files/paths.js";
import { SCRATCH_ENTRY_LIMIT_BYTES } from "../../../session/persistence/storage/session-artifacts.js";

const log = Log.create({ service: "agent-loop" });

// Windows and Linux can stamp a new entry with the previous system clock tick,
// behind Date.now(): up to 16 ms on Windows, and up to 10 ms on Linux. Include
// that tick at a turn boundary. Keep the original file times for detecting
// subsequent changes.
const fileClockLagMs = process.platform === "darwin" ? 0 : 16;

interface ScratchReminder {
  /** Measures each top-level entry of the scratch folder that the turn wrote,
   *  that the runtime does not manage, and that no reminder named, and keeps
   *  the ones over the limit for `take`. It walks only an entry that is new or
   *  whose signature changed since the last walk. Never rejects. */
  refresh(): Promise<void>;
  /** The reminder for the entries that the last `refresh` found, or
   *  undefined. Each entry named is never named again. */
  take(): string | undefined;
  /** Ends the turn: from now on only entries written at or after `at` count. */
  turnEnded(at: number): void;
}

/** Whether the tree at `root` holds more than `limit` bytes. */
type SizeCheck = (root: string, limit: number) => Promise<boolean>;

/** What the last walk of one entry found, and the top-level signature it found it at. */
interface WalkedEntry {
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly ino: number;
  readonly large: boolean;
}

/** `holdsMore` sizes one entry; a test counts the walks through it. */
export function createScratchReminder(scratchDir: string | undefined, providerSessionKey: string, holdsMore: SizeCheck = holdsMoreThan): ScratchReminder {
  let turnStartedAt = Date.now();
  const named = new Set<string>();
  const walked = new Map<string, WalkedEntry>();
  let large: readonly string[] = [];
  const isLargeAndWrittenSince = async (name: string, root: string, since: number): Promise<boolean> => {
    const stats = await lstat(root).catch(() => undefined);
    // A write is dated by the later of its modification and change times, as
    // the idle sweep dates it: `cp -p` and archive extraction set modification
    // times in the past, but no tool can set the change time back.
    if (!stats || Math.max(stats.mtimeMs, stats.ctimeMs) < since) return false;
    const memo = walked.get(name);
    if (memo && memo.mtimeMs === stats.mtimeMs && memo.ctimeMs === stats.ctimeMs && memo.ino === stats.ino) return memo.large;
    const result = await holdsMore(root, SCRATCH_ENTRY_LIMIT_BYTES);
    walked.set(name, { mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, ino: stats.ino, large: result });
    return result;
  };
  return {
    async refresh() {
      if (scratchDir === undefined) return;
      const since = turnStartedAt - fileClockLagMs;
      const names = await readdir(scratchDir).catch((): string[] => []);
      const candidates = names.filter((name) => !named.has(name) && !isRuntimeScratchEntry(name));
      // Rows of entries that are gone or that a reminder named are never read again.
      const present = new Set(candidates);
      for (const name of walked.keys()) if (!present.has(name)) walked.delete(name);
      const measured = await Promise.all(candidates.map(async (name) => await isLargeAndWrittenSince(name, join(scratchDir, name), since) ? name : undefined));
      large = measured.filter((name) => name !== undefined);
    },
    take() {
      const due = large.filter((name) => !named.has(name));
      large = [];
      if (scratchDir === undefined || due.length === 0) return undefined;
      for (const name of due) named.add(name);
      log.info("large scratch entries that this turn wrote still exist; reminding the agent", { entries: due, minBytes: SCRATCH_ENTRY_LIMIT_BYTES, providerSessionKey });
      const list = due.map((name) => `- ${join(scratchDir, name)}`).join("\n");
      return `[scratch reminder] These entries in your scratch folder hold more than ${SCRATCH_ENTRY_LIMIT_BYTES / (1024 * 1024)} MB:\n${list}\nDelete each one that you no longer need before you hand off or report, or say in your report why it stays.`;
    },
    turnEnded(at) {
      turnStartedAt = at;
    },
  };
}

/** Whether the tree at `root` holds more than `limit` bytes. It sizes each
 *  link as itself and never follows one, and it stops at the first entry that
 *  passes the limit. A path that vanishes during the walk counts nothing. */
async function holdsMoreThan(root: string, limit: number): Promise<boolean> {
  let bytes = 0;
  const pending = [root];
  for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
    const stats = await lstat(path).catch(() => undefined);
    if (!stats) continue;
    bytes += stats.size;
    if (bytes > limit) return true;
    if (stats.isDirectory()) for (const child of await readdir(path).catch((): string[] => [])) pending.push(join(path, child));
  }
  return false;
}
